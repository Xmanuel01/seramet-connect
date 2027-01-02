import { kitchenPrintAutoEligible } from "@/lib/kitchen-print-recovery";
import { businessDateForTimestamp } from "@/lib/business-date";
import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { randomUUID } from "node:crypto";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ServerActor } from "@/lib/seramet-auth";
import type { KitchenPrintObligation, TransactionState } from "@/lib/transaction-engine";
import {
  billingRecordToPrintOrder,
  kitchenObligationToPrintOrder,
  receiptRecordToPrintOrder,
} from "@/lib/print-order-adapter";
import { SerametPrintService, type BranchHardwareProfile } from "@/lib/seramet-print-service";
import { printAgentActor } from "@/hybrid/print-agent";
import type { PrinterConfiguration } from "@/printing/printer-configuration";
import { createRawSpooler, encodeEscPos, sendTcp } from "@/local-runtime/bridge-modules";
import type { LocalCore } from "@/local-runtime/core";
import { LocalCommandError } from "@/local-runtime/transaction-service";
import { activeVatRatesBps } from "@/server/vat-rates";

/**
 * Local printing (docs/hybrid/phase-3/PRINTING.md).
 *
 * One durable queue (`local_print_jobs`) in the runtime database. Kitchen and bar tickets come
 * from the kitchen print obligations every order commit already writes atomically with the
 * order; the worker claims them through the shared obligation lifecycle. Bills and receipts are
 * asked for by the screen, by record only. Everything is rendered here from the branch's own
 * records and print settings with the layouts the cloud uses, and sent as ESC/POS bytes with the print
 * bridge's own transports (raw TCP, Windows spooler). A sale is complete when it commits; printing is a
 * separate outcome. A job that may have reached the printer is never resent automatically: it
 * is UNCERTAIN until a person reviews it, so a printer fault cannot duplicate a ticket.
 */
export type DeliveryOutcome = { stage: string; code: string };
export type PrintTransport = (
  bytes: Buffer,
  printer: PrinterConfiguration,
  jobId: string,
) => Promise<DeliveryOutcome>;

/** What a print job stores: the finished text and the kind of document it is. */
type PrintedText = { kind: string; content: string };
export type CustomerDocumentType = "BILL" | "INVOICE" | "RECEIPT";

type PrinterRow = { id: string; name: string; printing: PrinterConfiguration };

/**
 * A kitchen print job's key carries its claim token (`local:<obligation>[:<round>]`), so the
 * job can settle the claim it printed for. Jobs queued before rounds existed used
 * `obligation:<id>` with the token `local:<id>`, which this mapping keeps.
 */
const kitchenDedupeKey = (claimToken: string) => `obligation:${claimToken.slice("local:".length)}`;
const kitchenClaimToken = (dedupeKey: string) => `local:${dedupeKey.slice("obligation:".length)}`;

function defaultTransport(
  spoolDirectory: string,
  spooler: ReturnType<typeof createRawSpooler>,
): PrintTransport {
  return async (bytes, printer, jobId) => {
    if (printer.transport === "TCP")
      return sendTcp(bytes, { transport: "TCP", host: printer.host, port: printer.port ?? 9100 });
    const file = join(spoolDirectory, `${jobId}.bin`);
    await writeFile(file, bytes, { mode: 0o600 });
    try {
      return await spooler.send(file, {
        transport: "WINDOWS",
        osPrinterName: printer.osPrinterName,
      });
    } finally {
      await rm(file, { force: true });
    }
  };
}

export class LocalPrintService {
  private running = false;
  /** A job queued while a cycle is sending waits for that cycle, not for the slow timer. */
  private again = false;
  private timer: NodeJS.Timeout | undefined;
  readonly stats = { sent: 0, failed: 0, uncertain: 0 };
  private readonly transport: PrintTransport;
  /** Absent when a test brings its own transport. */
  private readonly spooler: ReturnType<typeof createRawSpooler> | undefined;

  constructor(
    private readonly core: LocalCore,
    options: { transport?: PrintTransport } = {},
  ) {
    if (options.transport) this.transport = options.transport;
    else {
      this.spooler = createRawSpooler();
      this.transport = defaultTransport(core.paths.spool, this.spooler);
    }
  }

  /** The device acting for the till when it claims kitchen tickets (audited as such). */
  private printAgent(): ServerActor {
    const installation = this.core.installation()!;
    return printAgentActor({
      tenantId: installation.tenant_id,
      branchId: installation.branch_id,
      syncDeviceId: installation.device_id,
      hardwareDeviceId: installation.device_id,
    });
  }

  /** The printers the cloud would print to: a new one works before anyone marks it active. */
  printers(): PrinterRow[] {
    const installation = this.core.installation();
    if (!installation) return [];
    return this.core.database
      .all<{ id: string; name: string; payload_json: string }>(
        `SELECT id, name, payload_json FROM hardware_devices
         WHERE tenant_id=? AND branch_id=? AND trust_status<>'REVOKED' AND lifecycle_state<>'RETIRED'`,
        installation.tenant_id,
        installation.branch_id,
      )
      .flatMap((row) => {
        try {
          const printing = (JSON.parse(row.payload_json) as { printing?: PrinterConfiguration })
            .printing;
          return printing && printing.enabled !== false
            ? [{ id: row.id, name: row.name, printing }]
            : [];
        } catch {
          return [];
        }
      });
  }

  /** The branch's print settings, sized for whichever printer gets the document. */
  private profileFor(paperWidth?: PrinterConfiguration["paperWidth"]): BranchHardwareProfile {
    const { tenant_id, branch_id } = this.core.installation()!;
    const profile = SerametPrintService.getBranchHardwareProfile(branch_id, tenant_id);
    if (paperWidth) {
      for (const template of Object.values(profile.templateSettings)) template.width = paperWidth;
      for (const route of Object.values(profile.documentRoutes)) route.template = paperWidth;
    }
    return profile;
  }

  private enqueue(input: {
    kind: string;
    sourceId: string;
    dedupeKey: string;
    printerId: string | null;
    document: PrintedText;
    createdBy: string;
    reprintOf?: string;
  }) {
    const stamp = new Date().toISOString();
    const result = this.core.database.run(
      `INSERT INTO local_print_jobs (id,dedupe_key,kind,source_id,printer_id,document_json,status,attempts,next_attempt_at,reprint_of,created_by,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,0,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`,
      randomUUID(),
      input.dedupeKey,
      input.kind,
      input.sourceId,
      input.printerId,
      JSON.stringify(input.document),
      input.printerId ? "PENDING" : "FAILED",
      stamp,
      input.reprintOf ?? null,
      input.createdBy,
      stamp,
      stamp,
    );
    return Number(result.changes) > 0;
  }

  /** Claims new kitchen and bar tickets of locally owned orders and queues them for printing. */
  async queueKitchenTickets() {
    const installation = this.core.installation();
    if (installation?.state !== "READY" || this.core.authority.current().mode !== "LOCAL_AUTHORITY")
      return 0;
    const state = await this.core.transactions.repository.loadState(installation.tenant_id);
    const owned = new Set(
      this.core.database
        .all<{ entity_id: string }>(
          "SELECT entity_id FROM local_owned_records WHERE entity_type='state:kitchenPrintObligations'",
        )
        .map((row) => row.entity_id),
    );
    const agent = this.printAgent();
    const ownClaim = (item: KitchenPrintObligation) =>
      item.status === "CLAIMED" &&
      item.claimedBy === agent.id &&
      (item.claimToken === `local:${item.id}` ||
        Boolean(item.claimToken?.startsWith(`local:${item.id}:`)));
    // PENDING tickets, and tickets this till claimed but whose print job was never queued
    // because the process stopped between the claim and the enqueue (nothing was printed).
    await this.core.transactions.loadConfiguration();
    const pending = (state.kitchenPrintObligations ?? []).filter(
      (item) =>
        (item.status === "PENDING" || ownClaim(item)) &&
        item.branchId === installation.branch_id &&
        owned.has(item.id),
    );
    let queued = 0;
    for (const obligation of pending) {
      if (ownClaim(obligation)) {
        const saved = this.core.database.get<{
          id: string;
          kind: string;
          source_id: string;
          dedupe_key: string;
          status: string;
          last_error: string | null;
        }>(
          "SELECT id,kind,source_id,dedupe_key,status,last_error FROM local_print_jobs WHERE dedupe_key=?",
          kitchenDedupeKey(obligation.claimToken!),
        );
        if (saved) {
          // A restart between recording the transport outcome and committing the order
          // must repeat only the idempotent settlement, never the physical write.
          if (saved.status === "SENT") await this.settleKitchen(saved, "BRIDGE_ACCEPTED");
          if (saved.status === "FAILED" || saved.status === "UNCERTAIN")
            await this.settleKitchen(saved, "UNCERTAIN", saved.status + ": " + saved.last_error);
          continue;
        }
      }
      if (
        !this.currentDay(obligation.createdAt) ||
        (obligation.kind !== "REPRINT" &&
          !obligation.reviewReason &&
          !kitchenPrintAutoEligible(
            obligation,
            state.orders.find((o) => o.id === obligation.orderId),
          ))
      )
        continue;
      const ticket = this.kitchenTicket(obligation, state);
      // No printer for this station (a kitchen screen, or not set up): the screen handles it.
      if (!ticket) continue;
      let claimToken: string;
      if (obligation.status === "PENDING") {
        // A manager's RETRY review puts a ticket back to PENDING with a new updatedAt, so each
        // round gets its own claim and print job instead of replaying the first one.
        const round = obligation.updatedAt.replace(/[^0-9]/g, "");
        claimToken = `local:${obligation.id}:${round}`;
        await this.core.transactions.execute({
          actor: agent,
          action: "claimKitchenPrintObligations",
          payload: { obligationIds: [obligation.id], claimToken },
          idempotencyKey: `print-claim:${obligation.id}:${round}`,
        });
      } else {
        claimToken = obligation.claimToken!;
      }
      if (
        this.enqueue({
          kind: ticket.kind,
          sourceId: obligation.id,
          dedupeKey: kitchenDedupeKey(claimToken),
          printerId: ticket.printerId,
          document: ticket.document,
          createdBy: agent.id,
        })
      )
        queued += 1;
    }
    return queued;
  }

  private kitchenTicket(obligation: KitchenPrintObligation, state: TransactionState) {
    const order = state.orders.find((row) => row.id === obligation.orderId);
    if (!order) return null;
    const agent = this.printAgent();
    const plan = (paperWidth?: PrinterConfiguration["paperWidth"]) =>
      SerametPrintService.createProductionTicketJobs(
        this.profileFor(paperWidth),
        kitchenObligationToPrintOrder(obligation, order, agent.name, agent.deviceId ?? agent.id),
        [],
        obligation.kind === "REPRINT"
          ? "REPRINT"
          : obligation.kind === "ORIGINAL"
            ? "NEW"
            : "ADDITION",
      ).jobs.find((job) => job.kitchenDelivery !== "KDS_DISPLAY");
    try {
      const printer = this.printers().find((row) => row.id === plan()?.printerId);
      const job = printer && plan(printer.printing.paperWidth);
      if (!printer || !job) return null;
      return {
        printerId: printer.id,
        kind: job.documentType === "BAR_TICKET" ? "BOT" : "KOT",
        document: { kind: job.documentType as string, content: job.content },
      };
    } catch (error) {
      // Two printers set to one station, say. The ticket stays pending and visible.
      this.core.logger.warn("print.kitchen_route_failed", { message: (error as Error).message });
      return null;
    }
  }

  /**
   * Prints a bill, invoice or receipt of this branch. The caller names a record, never its text.
   * Asking again for one that failed sends it again; a further copy is marked, and a further
   * receipt also needs a reason, which is recorded on the receipt.
   */
  async printCustomerDocument(input: {
    documentType: CustomerDocumentType;
    recordId: string;
    actor: ServerActor;
    reprintReason?: string;
  }): Promise<{ jobIds: string[]; queued: boolean }> {
    const { documentType, recordId, actor } = input;
    const installation = this.core.installation()!;
    await this.core.transactions.loadConfiguration();
    const state = await this.core.transactions.repository.loadState(installation.tenant_id);
    const mine = (row: { id: string; branchId?: string }) =>
      row.id === recordId && row.branchId === installation.branch_id;
    const receipt = documentType === "RECEIPT" ? state.receipts.find(mine) : undefined;
    const bill = documentType === "RECEIPT" ? undefined : state.bills.find(mine);
    const order = receipt
      ? receiptRecordToPrintOrder(receipt, state)
      : bill
        ? billingRecordToPrintOrder(bill, state.payments, state.orders)
        : null;
    if (!order)
      throw receipt || documentType !== "RECEIPT"
        ? new LocalCommandError(404, "DOCUMENT_NOT_FOUND", "This bill isn't on the branch's PC")
        : new LocalCommandError(404, "RECEIPT_NOT_FOUND", "Receipt not found");
    order.taxRatesBps = await activeVatRatesBps(
      this.core.database,
      installation.tenant_id,
      installation.branch_id,
    );
    const route = SerametPrintService.resolvePrinter(this.profileFor(), documentType);
    const printer = this.printers().find((row) => row.id === route.printer?.id);
    if (!printer)
      throw new LocalCommandError(
        409,
        "PRINTER_NOT_CONFIGURED",
        `No printer is set up for ${documentType.toLowerCase()}s. Open Printers and choose one.`,
      );

    const reason = input.reprintReason?.trim();
    const jobs = this.core.database.all<{ id: string; status: string }>(
      "SELECT id, status FROM local_print_jobs WHERE source_id=? AND kind=? AND COALESCE(last_error,'') NOT IN ('PREVIOUS_BUSINESS_DAY','DOCUMENT_SUPERSEDED') ORDER BY created_at",
      recordId,
      documentType,
    );
    if (jobs.length && !reason) {
      const failed = jobs.filter((job) => job.status === "FAILED").map((job) => job.id);
      if (failed.length) {
        for (const id of failed) this.requeue(id);
        return { jobIds: failed, queued: true };
      }
      const waiting = jobs.filter((job) => ["PENDING", "PRINTING"].includes(job.status));
      if (waiting.length) return { jobIds: waiting.map((job) => job.id), queued: false };
      if (documentType === "RECEIPT")
        throw new LocalCommandError(
          400,
          "REPRINT_REASON_REQUIRED",
          "This receipt was already sent to the printer. Print a copy from Receipts, with a reason",
        );
    }
    const copy = jobs.length > 0 || Boolean(reason);
    const round = randomUUID();
    if (receipt && reason)
      await this.core.transactions.execute({
        actor,
        action: "recordReceiptReprint",
        payload: { receiptId: receipt.id, reason },
        idempotencyKey: `PRINT-REPRINT:${round}`,
      });

    const profile = this.profileFor(printer.printing.paperWidth);
    // Locally recorded documents are not fiscalised; never print a validation that did not happen.
    if (receipt)
      profile.printIdentity = {
        ...profile.printIdentity,
        footerMessage: [
          profile.printIdentity.footerMessage,
          "Recorded on the local till. Tax validation pending.",
        ]
          .filter(Boolean)
          .join(" "),
      };
    const rendered = SerametPrintService.createDocumentJob(profile, order, documentType);
    const content = copy
      ? SerametPrintService.formatDuplicateCopy(
          rendered.content,
          printer.printing.paperWidth,
          actor.name,
        )
      : rendered.content;
    const base = `${documentType.toLowerCase()}:${recordId}${copy ? `:copy:${round}` : ""}`;
    const jobIds: string[] = [];
    for (let index = 0; index < Math.max(1, printer.printing.copies); index += 1) {
      const dedupeKey = index ? `${base}#${index + 1}` : base;
      this.enqueue({
        kind: documentType,
        sourceId: recordId,
        dedupeKey,
        printerId: printer.id,
        document: { kind: documentType, content },
        createdBy: actor.id,
        ...(copy ? { reprintOf: `${documentType.toLowerCase()}:${recordId}` } : {}),
      });
      jobIds.push(
        this.core.database.get<{ id: string }>(
          "SELECT id FROM local_print_jobs WHERE dedupe_key=?",
          dedupeKey,
        )!.id,
      );
    }
    return { jobIds, queued: true };
  }

  private currentDay(created: string) {
    const installation = this.core.installation()!;
    const config = getConfigurationRepository();
    const branch = config.resolveBranch(installation.tenant_id, installation.branch_id);
    const day = (at: string | Date) =>
      businessDateForTimestamp(
        at,
        branch.timezone ?? config.getTenant(installation.tenant_id).timezone,
        branchCutoffMinutes(branch),
      );
    return day(created) === day(new Date());
  }

  /** Sends due jobs one at a time. */
  async processDue(now?: Date): Promise<number> {
    if (this.running) {
      this.again = true;
      return 0;
    }
    this.running = true;
    this.again = false;
    let processed = 0;
    try {
      const installation = this.core.installation();
      if (
        installation?.state !== "READY" ||
        this.core.authority.current().mode !== "LOCAL_AUTHORITY"
      )
        return 0;
      const due = this.core.database.all<{
        id: string;
        kind: string;
        source_id: string;
        dedupe_key: string;
        printer_id: string;
        document_json: string;
        attempts: number;
        created_at: string;
      }>(
        "SELECT id, kind, source_id, dedupe_key, printer_id, document_json, attempts, created_at FROM local_print_jobs WHERE status='PENDING' AND next_attempt_at<=? ORDER BY created_at LIMIT 20",
        (now ?? new Date()).toISOString(),
      );
      for (const job of due) {
        if (!this.currentDay(job.created_at)) {
          this.finish(job, "FAILED", "PREVIOUS_BUSINESS_DAY");
          continue;
        }
        if (job.attempts && (job.kind === "BILL" || job.kind === "INVOICE")) {
          const state = await this.core.transactions.repository.loadState(installation.tenant_id);
          const bill = state.bills.find(
            (b) => b.id === job.source_id && b.branchId === installation.branch_id,
          );
          if (!bill || ["VOID", "MERGED", "SPLIT"].includes(bill.status)) {
            this.finish(job, "FAILED", "DOCUMENT_SUPERSEDED");
            continue;
          }
        }
        if (job.kind === "KOT" || job.kind === "BOT") {
          const state = await this.core.transactions.repository.loadState(installation.tenant_id);
          const item = state.kitchenPrintObligations?.find(
            (t) => t.id === job.source_id && t.branchId === installation.branch_id,
          );
          if (
            !item ||
            item.status !== "CLAIMED" ||
            item.claimedBy !== this.printAgent().id ||
            item.claimToken !== kitchenClaimToken(job.dedupe_key) ||
            !this.currentDay(item.createdAt) ||
            (item.kind !== "REPRINT" &&
              !item.reviewReason &&
              !kitchenPrintAutoEligible(
                item,
                state.orders.find((o) => o.id === item.orderId),
              ))
          ) {
            this.finish(job, "FAILED", "TICKET_CHANGED");
            continue;
          }
        }
        if (this.core.authority.current().mode !== "LOCAL_AUTHORITY") break;
        const printer = this.printers().find((row) => row.id === job.printer_id);
        const stamp = () => new Date().toISOString();
        if (!printer) {
          this.finish(job, "FAILED", "PRINTER_NOT_CONFIGURED");
          await this.settleKitchen(job, "UNCERTAIN", "FAILED: PRINTER_NOT_CONFIGURED");
          continue;
        }
        const won = this.core.database.run(
          "UPDATE local_print_jobs SET status='PRINTING', attempts=attempts+1, updated_at=? WHERE id=? AND status='PENDING'",
          stamp(),
          job.id,
        );
        if (Number(won.changes) !== 1) continue;
        let outcome: DeliveryOutcome;
        try {
          const document = JSON.parse(job.document_json) as PrintedText;
          const bytes = encodeEscPos(
            document.content,
            {
              paperWidth: printer.printing.paperWidth,
              encoding: "ascii",
              cutter: printer.printing.cutter,
              emphasis: printer.printing.emphasis,
              ...(printer.printing.ruleStyle ? { ruleStyle: printer.printing.ruleStyle } : {}),
            },
            document.kind,
          );
          outcome = await this.transport(bytes, printer.printing, job.id);
        } catch {
          outcome = { stage: "UNCERTAIN", code: "TRANSPORT_UNCONFIRMED" };
        }
        processed += 1;
        if (outcome.stage === "BYTES_SUBMITTED" || outcome.stage === "SPOOL_ACCEPTED") {
          this.finish(job, "SENT", outcome.code);
          this.stats.sent += 1;
          await this.settleKitchen(job, "BRIDGE_ACCEPTED");
        } else if (outcome.stage === "NOT_SENT") {
          // Nothing reached the printer: safe to retry later with backoff.
          // After the fast retry budget, probe once per minute until business close.
          const delay =
            job.attempts + 1 >= this.core.config.printing.maxAttempts
              ? 60000
              : Math.min(60000, 5000 * 2 ** job.attempts);
          this.core.database.run(
            "UPDATE local_print_jobs SET status='PENDING', last_error=?, next_attempt_at=?, updated_at=? WHERE id=?",
            outcome.code,
            new Date(Date.now() + delay).toISOString(),
            stamp(),
            job.id,
          );
        } else {
          this.finish(job, "UNCERTAIN", outcome.code);
          this.stats.uncertain += 1;
          await this.settleKitchen(job, "UNCERTAIN", `UNCERTAIN: ${outcome.code}`);
        }
      }
    } finally {
      this.running = false;
    }
    // Something was queued while this cycle was sending (a bill during a kitchen ticket, say).
    if (this.again) processed += await this.processDue();
    return processed;
  }

  private finish(job: { id: string }, status: string, code: string) {
    this.core.database.run(
      "UPDATE local_print_jobs SET status=?, last_error=?, updated_at=? WHERE id=?",
      status,
      status === "SENT" ? null : code,
      new Date().toISOString(),
      job.id,
    );
  }

  private async settleKitchen(
    job: { id: string; kind: string; source_id: string; dedupe_key: string },
    outcome: "BRIDGE_ACCEPTED" | "UNCERTAIN",
    reason?: string,
  ) {
    if (job.kind !== "KOT" && job.kind !== "BOT") return;
    try {
      await this.core.transactions.execute({
        actor: this.printAgent(),
        action: "settleKitchenPrintObligation",
        payload: {
          obligationId: job.source_id,
          claimToken: kitchenClaimToken(job.dedupe_key),
          outcome,
          ...(reason ? { failureReason: reason } : {}),
        },
        // One key per job and outcome: a retried job or a reviewed ticket's new job settles
        // with its own key instead of replaying an earlier, different settlement.
        idempotencyKey: `print-settle:${job.id}:${outcome}`,
      });
    } catch (error) {
      this.core.logger.warn("print.settle_failed", {
        obligationId: job.source_id,
        code: (error as { code?: string }).code,
      });
    }
  }

  /** At start-up: a job that was mid-send when the process stopped may have printed. */
  recoverInterrupted() {
    const result = this.core.database.run(
      "UPDATE local_print_jobs SET status='UNCERTAIN', last_error='INTERRUPTED_DURING_SEND', updated_at=? WHERE status='PRINTING'",
      new Date().toISOString(),
    );
    return Number(result.changes);
  }

  /**
   * A person confirms the printer and asks for an uncertain or failed job to be sent again. A
   * kitchen ticket whose delivery was already recorded as uncertain can't be settled again by
   * its old job: it is retried by reviewing the ticket, which queues a new job.
   */
  async retry(jobId: string, actorId: string) {
    const job = this.core.database.get<{ kind: string; source_id: string; dedupe_key: string }>(
      "SELECT kind, source_id, dedupe_key FROM local_print_jobs WHERE id=? AND status IN ('UNCERTAIN','FAILED')",
      jobId,
    );
    if (job && (job.kind === "KOT" || job.kind === "BOT")) {
      const installation = this.core.installation()!;
      const state = await this.core.transactions.repository.loadState(installation.tenant_id);
      const obligation = state.kitchenPrintObligations?.find((row) => row.id === job.source_id);
      if (
        obligation?.status !== "CLAIMED" ||
        obligation.claimToken !== kitchenClaimToken(job.dedupe_key)
      )
        throw new LocalCommandError(
          409,
          "KITCHEN_REVIEW_REQUIRED",
          "Review this kitchen ticket to print it again",
        );
    }
    const changed = this.requeue(jobId);
    this.core.logger.info("print.retry", { jobId, actorId, changed });
    return changed;
  }

  private requeue(jobId: string) {
    const stamp = new Date().toISOString();
    return (
      Number(
        this.core.database.run(
          "UPDATE local_print_jobs SET status='PENDING', attempts=0, next_attempt_at=?, last_error=NULL, updated_at=? WHERE id=? AND status IN ('UNCERTAIN','FAILED')",
          stamp,
          stamp,
          jobId,
        ).changes,
      ) > 0
    );
  }

  list(limit = 50) {
    return this.core.database.all(
      "SELECT id, kind, source_id, printer_id, status, attempts, last_error, reprint_of, created_at, updated_at FROM local_print_jobs ORDER BY created_at DESC LIMIT ?",
      Math.min(Math.max(limit, 1), 200),
    );
  }

  /** Event-driven: called after each commit; a slow timer only covers retries. */
  kick() {
    void (async () => {
      try {
        await this.queueKitchenTickets();
        await this.processDue();
      } catch (error) {
        this.core.logger.warn("print.cycle_failed", { message: (error as Error).message });
      }
    })();
  }

  start(intervalMs = 15_000) {
    if (!this.core.config.printing.enabled) return;
    this.recoverInterrupted();
    this.timer = setInterval(() => this.kick(), intervalMs);
    this.timer.unref?.();
    // Ready before the first slip, and only on a PC that prints through Windows.
    if (this.core.installation() && this.printers().some((row) => row.printing.transport !== "TCP"))
      this.spooler?.warm();
    this.kick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.spooler?.close();
  }
}
