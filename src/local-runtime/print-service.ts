import { randomUUID } from "node:crypto";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ServerActor } from "@/lib/seramet-auth";
import type {
  BillingRecord,
  KitchenPrintObligation,
  ReceiptRecord,
  TransactionState,
} from "@/lib/transaction-engine";
import { permissions } from "@/platform/permissions";
import {
  renderProductionTicket,
  renderSalesReceipt,
  type PrintedDocument,
} from "@/printing/documents";
import type { PrinterConfiguration } from "@/printing/printer-configuration";
import { encodeEscPos, sendTcp, sendWindowsRaw } from "@/local-runtime/bridge-modules";
import type { LocalCore } from "@/local-runtime/core";

/**
 * Local printing (docs/hybrid/phase-3/PRINTING.md).
 *
 * One durable queue (`local_print_jobs`) in the runtime database. Kitchen and bar tickets come
 * from the kitchen print obligations every order commit already writes atomically with the
 * order; the worker claims them through the shared obligation lifecycle, renders them with the
 * shared Seramet KOT/BOT templates and sends ESC/POS bytes with the print bridge's own
 * transports (raw TCP, Windows spooler). A sale is complete when it commits; printing is a
 * separate outcome. A job that may have reached the printer is never resent automatically: it
 * is UNCERTAIN until a person reviews it, so a printer fault cannot duplicate a ticket.
 */
export type DeliveryOutcome = { stage: string; code: string };
export type PrintTransport = (
  bytes: Buffer,
  printer: PrinterConfiguration,
  jobId: string,
) => Promise<DeliveryOutcome>;

type PrinterRow = { id: string; name: string; printing: PrinterConfiguration };

const stationRole = (station: string) => (station.toUpperCase() === "BAR" ? "BAR" : "KITCHEN");

function defaultTransport(spoolDirectory: string): PrintTransport {
  return async (bytes, printer, jobId) => {
    if (printer.transport === "TCP")
      return sendTcp(bytes, { transport: "TCP", host: printer.host, port: printer.port ?? 9100 });
    const file = join(spoolDirectory, `${jobId}.bin`);
    await writeFile(file, bytes, { mode: 0o600 });
    try {
      return await sendWindowsRaw(file, {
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
  private timer: NodeJS.Timeout | undefined;
  readonly stats = { sent: 0, failed: 0, uncertain: 0 };
  private readonly transport: PrintTransport;

  constructor(
    private readonly core: LocalCore,
    options: { transport?: PrintTransport } = {},
  ) {
    this.transport = options.transport ?? defaultTransport(core.paths.spool);
  }

  /** The device acting for the till when it claims kitchen tickets (audited as such). */
  private printAgent(): ServerActor {
    const installation = this.core.installation()!;
    return {
      id: `print-agent:${installation.device_id}`,
      name: "Till printer",
      tenantId: installation.tenant_id,
      deviceId: installation.device_id,
      roleIds: [],
      permissions: [permissions.ordersUpdate],
      assignedBranchIds: [installation.branch_id],
      assignedBranches: [
        { id: installation.branch_id, name: installation.branch_id, isPrimary: true },
      ],
      primaryBranchId: installation.branch_id,
      branchScope: { type: "BRANCH", branchId: installation.branch_id },
      branchId: installation.branch_id,
      branch: installation.branch_id,
      role: "Device",
      authLevel: "POS_PIN",
      salesTerminal: true,
    };
  }

  printers(): PrinterRow[] {
    const installation = this.core.installation();
    if (!installation) return [];
    return this.core.database
      .all<{ id: string; name: string; payload_json: string }>(
        `SELECT id, name, payload_json FROM hardware_devices
         WHERE tenant_id=? AND branch_id=? AND lifecycle_state='ACTIVE' AND revoked_at IS NULL`,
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

  private printerFor(role: string, station?: string) {
    const candidates = this.printers().filter((printer) =>
      printer.printing.roles.includes(role as never),
    );
    return (
      candidates.find((printer) => station && printer.printing.stations?.includes(station)) ??
      candidates.find((printer) => !printer.printing.stations?.length) ??
      candidates[0]
    );
  }

  private enqueue(input: {
    kind: string;
    sourceId: string;
    dedupeKey: string;
    printerId: string | null;
    document: PrintedDocument;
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
    const pending = (state.kitchenPrintObligations ?? []).filter(
      (item) =>
        item.status === "PENDING" && item.branchId === installation.branch_id && owned.has(item.id),
    );
    const agent = this.printAgent();
    let queued = 0;
    for (const obligation of pending) {
      const role = stationRole(obligation.station);
      const printer = this.printerFor(role, obligation.station);
      // No local printer for this station: leave the ticket for the existing browser path.
      if (!printer) continue;
      const claimToken = `local:${obligation.id}`;
      await this.core.transactions.execute({
        actor: agent,
        action: "claimKitchenPrintObligations",
        payload: { obligationIds: [obligation.id], claimToken },
        idempotencyKey: `print-claim:${obligation.id}`,
      });
      if (
        this.enqueue({
          kind: role === "BAR" ? "BOT" : "KOT",
          sourceId: obligation.id,
          dedupeKey: `obligation:${obligation.id}`,
          printerId: printer.id,
          document: this.kitchenDocument(obligation, state, printer.printing),
          createdBy: agent.id,
        })
      )
        queued += 1;
    }
    return queued;
  }

  private kitchenDocument(
    obligation: KitchenPrintObligation,
    state: TransactionState,
    printer: PrinterConfiguration,
  ) {
    const order = state.orders.find((row) => row.id === obligation.orderId);
    const station = stationRole(obligation.station) === "BAR" ? "BAR" : "KITCHEN";
    return renderProductionTicket(
      {
        station,
        ticketNumber: obligation.id.split("-").at(-1) ?? obligation.id,
        orderNumber: obligation.orderId,
        orderType: order?.channel ?? "",
        ...(order?.table ? { table: order.table } : {}),
        ...(obligation.kind === "ADDITION" ? { round: 2 } : {}),
        stationName: obligation.station,
        branch: obligation.branch,
        printedAt: new Date().toISOString().slice(11, 16),
        lines: obligation.lines.map((line) => ({
          name: line.name,
          quantity: line.quantity,
          ...(line.itemNote ? { note: line.itemNote } : {}),
        })),
        ...(order?.kitchenNote ? { note: order.kitchenNote } : {}),
      },
      { paper: printer.paperWidth },
    );
  }

  /** Queues a paid receipt. The first print is deduplicated; reprints are explicit and marked. */
  queueReceipt(input: { receiptId: string; actor: ServerActor; reprintReason?: string }) {
    const installation = this.core.installation()!;
    const row = this.core.database.get<{ payload_json: string }>(
      "SELECT payload_json FROM authoritative_records WHERE tenant_id=? AND entity_type='state:receipts' AND entity_id=?",
      installation.tenant_id,
      input.receiptId,
    );
    if (!row) throw new Error("RECEIPT_NOT_FOUND");
    const receipt = JSON.parse(row.payload_json) as ReceiptRecord;
    const printer = this.printerFor("RECEIPT") ?? this.printerFor("FRONT");
    const identity = this.core.database.get<{ trading_name: string }>(
      "SELECT trading_name FROM tenants WHERE id=?",
      installation.tenant_id,
    );
    // The bill carries the items and the totals the engine computed; the receipt repeats them.
    const billRow = this.core.database.get<{ payload_json: string }>(
      "SELECT payload_json FROM authoritative_records WHERE tenant_id=? AND entity_type='state:bills' AND entity_id=?",
      installation.tenant_id,
      receipt.invoiceId,
    );
    const bill = billRow ? (JSON.parse(billRow.payload_json) as BillingRecord) : undefined;
    const components = bill?.financialComponents;
    const major = (minor: number | undefined) => (minor ?? 0) / 100;
    const previous = this.core.database.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM local_print_jobs WHERE source_id=? AND kind='RECEIPT'",
      input.receiptId,
    );
    const copy = Number(previous?.n ?? 0);
    if (copy > 0 && !input.reprintReason?.trim()) throw new Error("REPRINT_REASON_REQUIRED");
    const document = renderSalesReceipt(
      {
        business: { name: identity?.trading_name ?? "", branch: receipt.branch },
        tax: { vatRegistered: (bill?.tax ?? 0) !== 0, pricesIncludeVat: false },
        receiptNumber: receipt.id,
        billNumber: receipt.invoiceId,
        orderNumber: receipt.orderId,
        cashier: receipt.cashier,
        issuedAt: receipt.issuedAt.slice(0, 16).replace("T", " "),
        lines: (bill?.lines ?? []).map((line) => ({
          name: line.name,
          quantity: line.quantity,
          unitPrice: line.unitPrice,
          ...(line.itemNote ? { note: line.itemNote } : {}),
        })),
        totals: {
          subtotal: bill?.subtotal ?? receipt.total,
          deliveryCharge: major(components?.deliveryChargeMinor),
          serviceCharge: major(components?.serviceChargeMinor),
          discount: major(components?.discountsMinor),
          ...((bill?.tax ?? 0) !== 0 ? { vat: bill!.tax } : {}),
          levies: [],
          total: bill?.total ?? receipt.total,
        },
        payments: receipt.paymentBreakdown.map((payment) => ({
          method: String(payment.method),
          amount: payment.amount,
          ...(payment.reference ? { reference: payment.reference } : {}),
        })),
        // Locally recorded documents are not fiscalised; never print a validation that did not happen.
        footerMessage: "Recorded on the local till. Tax validation pending.",
      },
      {
        paper: printer?.printing.paperWidth ?? "80mm",
        ...(copy > 0
          ? {
              copy: {
                number: copy,
                at: new Date().toISOString().slice(0, 16).replace("T", " "),
                by: input.actor.name,
              },
            }
          : {}),
      },
    );
    return this.enqueue({
      kind: "RECEIPT",
      sourceId: receipt.id,
      dedupeKey: copy > 0 ? `receipt:${receipt.id}:copy:${copy}` : `receipt:${receipt.id}`,
      printerId: printer?.id ?? null,
      document,
      createdBy: input.actor.id,
      ...(copy > 0 ? { reprintOf: `receipt:${receipt.id}` } : {}),
    });
  }

  /** Sends due jobs one at a time. */
  async processDue(now = new Date()) {
    if (this.running) return 0;
    this.running = true;
    let processed = 0;
    try {
      const due = this.core.database.all<{
        id: string;
        kind: string;
        source_id: string;
        printer_id: string;
        document_json: string;
        attempts: number;
      }>(
        "SELECT id, kind, source_id, printer_id, document_json, attempts FROM local_print_jobs WHERE status='PENDING' AND next_attempt_at<=? ORDER BY created_at LIMIT 20",
        now.toISOString(),
      );
      for (const job of due) {
        const printer = this.printers().find((row) => row.id === job.printer_id);
        const stamp = () => new Date().toISOString();
        if (!printer) {
          this.finish(job, "FAILED", "PRINTER_NOT_CONFIGURED");
          continue;
        }
        this.core.database.run(
          "UPDATE local_print_jobs SET status='PRINTING', attempts=attempts+1, updated_at=? WHERE id=? AND status='PENDING'",
          stamp(),
          job.id,
        );
        let outcome: DeliveryOutcome;
        try {
          const document = JSON.parse(job.document_json) as PrintedDocument;
          const bytes = encodeEscPos(document.content, {
            paperWidth: printer.printing.paperWidth,
            encoding: "ascii",
            cutter: printer.printing.cutter,
            emphasis: printer.printing.emphasis,
            ...(printer.printing.ruleStyle ? { ruleStyle: printer.printing.ruleStyle } : {}),
          });
          outcome = await this.transport(bytes, printer.printing, job.id);
        } catch {
          outcome = { stage: "UNCERTAIN", code: "TRANSPORT_UNCONFIRMED" };
        }
        processed += 1;
        if (outcome.stage === "BYTES_SUBMITTED" || outcome.stage === "SPOOL_ACCEPTED") {
          this.finish(job, "SENT", outcome.code);
          this.stats.sent += 1;
          await this.settleKitchen(job, "BRIDGE_ACCEPTED");
        } else if (
          outcome.stage === "NOT_SENT" &&
          job.attempts + 1 < this.core.config.printing.maxAttempts
        ) {
          // Nothing reached the printer: safe to retry later with backoff.
          const delay = Math.min(300_000, 5_000 * 2 ** job.attempts);
          this.core.database.run(
            "UPDATE local_print_jobs SET status='PENDING', last_error=?, next_attempt_at=?, updated_at=? WHERE id=?",
            outcome.code,
            new Date(Date.now() + delay).toISOString(),
            stamp(),
            job.id,
          );
        } else {
          const status = outcome.stage === "NOT_SENT" ? "FAILED" : "UNCERTAIN";
          this.finish(job, status, outcome.code);
          if (status === "FAILED") this.stats.failed += 1;
          else this.stats.uncertain += 1;
          await this.settleKitchen(job, "UNCERTAIN", `${status}: ${outcome.code}`);
        }
      }
    } finally {
      this.running = false;
    }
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
    job: { kind: string; source_id: string },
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
          claimToken: `local:${job.source_id}`,
          outcome,
          ...(reason ? { failureReason: reason } : {}),
        },
        idempotencyKey: `print-settle:${job.source_id}`,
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

  /** A person confirms the printer and asks for an uncertain or failed job to be sent again. */
  retry(jobId: string, actorId: string) {
    const result = this.core.database.run(
      "UPDATE local_print_jobs SET status='PENDING', next_attempt_at=?, last_error=NULL, updated_at=? WHERE id=? AND status IN ('UNCERTAIN','FAILED')",
      new Date().toISOString(),
      new Date().toISOString(),
      jobId,
    );
    this.core.logger.info("print.retry", { jobId, actorId, changed: Number(result.changes) });
    return Number(result.changes) > 0;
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
    this.kick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}
