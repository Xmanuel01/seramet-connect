import { randomUUID } from "node:crypto";
import { SYNC_PROTOCOL_VERSION, retryDelayMs } from "@/hybrid/sync-protocol";
import { commandHashInput, ingestionLimits, type CommandResult } from "@/hybrid/ingestion-contract";
import { summariseBranchDay } from "@/hybrid/reconciliation";
import { sha256Hex } from "@/hybrid/domain-events";
import { isRemoteCommandKind } from "@/hybrid/remote-commands";
import { runRemoteCommand, type RemoteCommandHooks } from "@/local-runtime/remote-commands";
import { CloudRequestError, type CloudClient } from "@/local-runtime/cloud-client";
import type { LocalCore } from "@/local-runtime/core";
import type { CommandDelegator } from "@/local-runtime/transaction-service";

/**
 * Outbound synchronisation and cloud coordination (docs/hybrid/phase-4/BIDIRECTIONAL_REPLICATION.md).
 *
 * - Authority: stores the epoch the cloud issued for this installation, confirms it, starts
 *   selling only once that confirmation handed the branch over (the cloud sells until then), and
 *   stops new sales when the cloud asks for the branch back.
 * - Upload: numbers held commands 1, 2, 3... in commit order (durably, before sending), uploads
 *   them in bounded batches in that order, and records the cloud's outcome for each. A command
 *   is marked uploaded only after the cloud answered that it committed it (or already had it).
 *   Lost responses are harmless: the next attempt is answered from the cloud's ingestion record.
 * - Payment references recorded offline are uploaded for verification.
 * - Inbox: cloud messages (authority, verified references, resolved conflicts) are applied in
 *   one local transaction each, recorded, and only then acknowledged.
 * - Handover: once everything is uploaded, a requested handover is completed.
 *
 * Nothing here blocks a sale: commands are committed locally first, and this runs beside them.
 */
export type UploadOutcome =
  | { kind: "idle" | "uploaded"; uploaded: number; held: number; pending: number }
  | { kind: "offline" | "unavailable" | "refused"; code: string; retryInMs: number };

type OutboundRow = {
  local_sequence: number;
  command_id: string;
  idempotency_key: string;
  authority_epoch: number;
  fencing_token: string;
  action: string;
  actor_id: string;
  payload_json: string;
  payload_hash: string;
  committed_at: string;
  clock_at: string | null;
  changes_json: string | null;
  upload_sequence: number | null;
  namespace_epoch: number | null;
};

export class UploadClient {
  readonly stats = {
    batches: 0,
    commandsUploaded: 0,
    commandsHeld: 0,
    inboxApplied: 0,
    references: 0,
    renumbered: 0,
  };
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;
  private running: Promise<UploadOutcome> | undefined;
  private rerun = false;

  /** Phase 5: what remote management commands can reach on this hub (set by the runtime). */
  remoteHooks: RemoteCommandHooks = {};

  constructor(
    private readonly core: LocalCore,
    private readonly client: CloudClient,
    private readonly options: { batchSize?: number } = {},
  ) {}

  private get db() {
    return this.core.database;
  }

  /** Local writes go through the runtime's serial queue, like every other write on the till. */
  private locked<T>(operation: () => T): Promise<T> {
    return this.core.queue.run(async () => this.db.write(operation));
  }

  private state() {
    return this.db.get<{
      upload_checkpoint: number;
      upload_failures: number;
    }>("SELECT upload_checkpoint, upload_failures FROM local_sync_state WHERE id=1");
  }

  /** Counts for diagnostics and the remote freshness report. */
  pending() {
    const row = this.db.get<{ held: number; rejected: number; unverified: number }>(
      `SELECT (SELECT COUNT(*) FROM local_outbound_commands WHERE upload_status='HELD') AS held,
              (SELECT COUNT(*) FROM local_outbound_commands WHERE upload_status='REJECTED') AS rejected,
              (SELECT COUNT(*) FROM local_payment_references WHERE status='MANUALLY_RECORDED_UNVERIFIED') AS unverified`,
    );
    return {
      held: Number(row?.held ?? 0),
      rejected: Number(row?.rejected ?? 0),
      unverified: Number(row?.unverified ?? 0),
    };
  }

  /** One full pass. Concurrent calls share the pass in progress and run once more after it. */
  runOnce(): Promise<UploadOutcome> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        let outcome = await this.pass();
        while (this.rerun && outcome.kind !== "offline") {
          this.rerun = false;
          outcome = await this.pass();
        }
        return outcome;
      } finally {
        this.running = undefined;
        this.rerun = false;
      }
    })();
    return this.running;
  }

  private async pass(): Promise<UploadOutcome> {
    if (this.core.installation()?.state !== "READY")
      return {
        kind: "refused",
        code: "INSTALLATION_NOT_READY",
        retryInMs: this.core.config.sync.maximumPollMs,
      };
    try {
      await this.syncAuthority();
      await this.processInbox();
      const { uploaded, held } = await this.uploadCommands();
      await this.uploadReferences();
      await this.completeHandoverIfDone();
      // A second inbox read picks up anything the upload caused (resolved references, for example).
      if (uploaded || held) await this.processInbox();
      const stamp = new Date().toISOString();
      this.db.run(
        `UPDATE local_sync_state SET upload_failures=0, last_upload_error=NULL,
           last_upload_at=CASE WHEN ? > 0 THEN ? ELSE last_upload_at END, updated_at=? WHERE id=1`,
        uploaded + held,
        stamp,
        stamp,
      );
      return {
        kind: uploaded || held ? "uploaded" : "idle",
        uploaded,
        held,
        pending: this.pending().held,
      };
    } catch (error) {
      if (error instanceof CloudRequestError) {
        const retryInMs = this.recordFailure(error.code);
        if (error.kind === "NETWORK") return { kind: "offline", code: error.code, retryInMs };
        if (error.kind === "UNAVAILABLE")
          return { kind: "unavailable", code: error.code, retryInMs };
        this.core.logger.warn("upload.refused", { kind: error.kind, code: error.code });
        return { kind: "refused", code: error.code, retryInMs };
      }
      const retryInMs = this.recordFailure("LOCAL_UPLOAD_FAILED");
      this.core.logger.error("upload.failed", { message: (error as Error).message });
      return { kind: "refused", code: "LOCAL_UPLOAD_FAILED", retryInMs };
    }
  }

  private recordFailure(code: string) {
    const stamp = new Date().toISOString();
    this.db.run(
      `UPDATE local_sync_state SET upload_failures=upload_failures+1, last_upload_error=?, updated_at=? WHERE id=1`,
      code,
      stamp,
    );
    const failures = this.state()?.upload_failures ?? 1;
    return Math.min(
      this.core.config.sync.maximumPollMs,
      Math.max(
        this.core.config.sync.minimumPollMs,
        retryDelayMs(failures, { baseMs: this.core.config.sync.minimumPollMs }),
      ),
    );
  }

  // ------------------------------------------------------------ authority

  async syncAuthority() {
    const view = await this.client.request("GET", "authority");
    const epoch = view["epoch"] as {
      epoch: number;
      status: string;
      grantedAt: string;
      fencingToken?: string;
    } | null;
    const ingestSequence = Number(view["ingestSequence"] ?? 0);
    await this.noteCloudCheckpoint(ingestSequence);
    if (!epoch) return;
    const local = this.core.authority.current();
    if (epoch.status === "ACTIVE") {
      // The cloud hands the branch over only when the confirmation succeeds; until then it keeps
      // selling there, so this till must not. Its view says LOCAL once the hand-over happened
      // (also for an epoch granted before grants waited for confirmation).
      const handedOver =
        view["branchMode"] === "LOCAL" && Number(view["branchEpoch"]) === epoch.epoch;
      if (local.source === "CLOUD" && local.epoch === epoch.epoch) {
        let confirmed = handedOver;
        if (!local.cloudConfirmed && local.fencingToken)
          confirmed = (await this.confirm(epoch.epoch, local.fencingToken)) || confirmed;
        if (confirmed) await this.activate(epoch.epoch);
        return;
      }
      if (!epoch.fencingToken) return; // Confirmed earlier by a database this till no longer has.
      // After a restore from backup the till may lack sales the cloud already holds (its own,
      // uploaded after the backup). It sells again only once an inbound pass has caught up since.
      const restored = this.db.get<{ restored_at: string; caught_up: string | null }>(
        `SELECT f.restored_at, s.inbound_caught_up_at AS caught_up
         FROM local_restore_fence f, local_sync_state s WHERE f.id=1 AND s.id=1`,
      );
      if (restored && (!restored.caught_up || restored.caught_up <= restored.restored_at)) {
        this.core.logger.warn("authority.waiting_for_inbound_sync", { epoch: epoch.epoch });
        return;
      }
      // The token is stored here before the cloud is told, because confirming erases the cloud's
      // copy: a till that crashed in between would otherwise hold a branch it cannot sell for.
      try {
        const token = epoch.fencingToken;
        await this.core.queue.run(async () =>
          this.core.authority.receiveCloudEpoch({
            epoch: epoch.epoch,
            fencingToken: token,
            grantedAt: epoch.grantedAt,
          }),
        );
      } catch (error) {
        this.core.logger.warn("authority.adopt_refused", {
          code: (error as { code?: string }).code,
        });
        return;
      }
      this.core.logger.info("authority.received", { epoch: epoch.epoch });
      if ((await this.confirm(epoch.epoch, epoch.fencingToken)) || handedOver)
        await this.activate(epoch.epoch);
      return;
    }
    // The epoch ended in the cloud (released or force-revoked): stop new sales here.
    if (local.source === "CLOUD" && local.epoch === epoch.epoch && local.mode === "LOCAL_AUTHORITY")
      await this.core.queue.run(async () =>
        this.core.authority.stopForHandover({
          epoch: epoch.epoch,
          forced: epoch.status === "REVOKED",
        }),
      );
  }

  /** True when the cloud accepted the confirmation and now holds the branch for this till. */
  private async confirm(epoch: number, fencingToken: string) {
    try {
      const confirmed = await this.client.request("POST", "authority/confirm", {
        epoch,
        fencingToken,
      });
      await this.core.queue.run(async () => this.core.authority.markCloudConfirmed(epoch));
      // A cloud from before grants waited for confirmation answers without a mode; it switched
      // the branch at the grant already.
      return confirmed["mode"] === undefined || confirmed["mode"] === "LOCAL";
    } catch (error) {
      if (!(error instanceof CloudRequestError) || error.kind === "NETWORK") throw error;
      // Refused (the grant lapsed or was cancelled, or ingestion is off): the branch stays with
      // the cloud, so this till does not start selling. The next pass looks again.
      this.core.logger.warn("authority.confirm_refused", { code: error.code });
      return false;
    }
  }

  private async activate(epoch: number) {
    const before = this.core.authority.current();
    const after = await this.core.queue.run(async () =>
      this.core.authority.activateCloudEpoch(epoch),
    );
    if (before.mode !== "LOCAL_AUTHORITY" && after.mode === "LOCAL_AUTHORITY")
      this.core.logger.info("authority.adopted", { epoch });
  }

  private noteCloudCheckpoint(ingestSequence: number) {
    // The cloud is the reference for what it has processed. A till restored from an older backup
    // learns here that numbers up to ingestSequence are taken.
    return this.locked(() =>
      this.db.run(
        "UPDATE local_sync_state SET upload_checkpoint=MAX(upload_checkpoint, ?) WHERE id=1",
        ingestSequence,
      ),
    );
  }

  // ------------------------------------------------------------ upload

  /** Gives held commands without a number the next numbers, in commit order, durably. */
  private assignNumbers(limit: number) {
    return this.locked(() => {
      const state = this.state();
      const highest = this.db.get<{ n: number | null }>(
        "SELECT MAX(upload_sequence) AS n FROM local_outbound_commands",
      );
      let next = Math.max(Number(state?.upload_checkpoint ?? 0), Number(highest?.n ?? 0)) + 1;
      const rows = this.db.all<{ local_sequence: number }>(
        `SELECT local_sequence FROM local_outbound_commands
         WHERE upload_status='HELD' AND upload_sequence IS NULL ORDER BY local_sequence LIMIT ?`,
        limit,
      );
      for (const row of rows) {
        this.db.run(
          "UPDATE local_outbound_commands SET upload_sequence=? WHERE local_sequence=?",
          next,
          row.local_sequence,
        );
        next += 1;
      }
    });
  }

  /** Clears the numbers of everything not yet acknowledged, to number again above `floor`. */
  private async renumberFrom(floor: number) {
    await this.locked(() => {
      this.db.run(
        "UPDATE local_outbound_commands SET upload_sequence=NULL WHERE upload_status='HELD'",
      );
      this.db.run("UPDATE local_sync_state SET upload_checkpoint=? WHERE id=1", floor);
    });
    this.stats.renumbered += 1;
    this.core.logger.warn("upload.renumbered", { floor });
  }

  async uploadCommands() {
    const batchSize = Math.min(
      this.options.batchSize ?? ingestionLimits.maxCommandsPerBatch,
      ingestionLimits.maxCommandsPerBatch,
    );
    let uploaded = 0;
    let held = 0;
    for (let round = 0; round < 1_000; round += 1) {
      await this.assignNumbers(batchSize);
      const rows = this.db.all<OutboundRow>(
        `SELECT local_sequence, command_id, idempotency_key, authority_epoch, fencing_token, action,
                actor_id, payload_json, payload_hash, committed_at, clock_at, changes_json, upload_sequence,
                namespace_epoch
         FROM local_outbound_commands WHERE upload_status='HELD' AND upload_sequence IS NOT NULL
         ORDER BY upload_sequence LIMIT ?`,
        batchSize,
      );
      if (!rows.length) break;
      // A batch must be consecutive; stop at the first gap (sent next round).
      const batch = [rows[0]!];
      for (const row of rows.slice(1)) {
        if (Number(row.upload_sequence) !== Number(batch.at(-1)!.upload_sequence) + 1) break;
        batch.push(row);
      }
      const commands = batch.map((row) => ({
        commandId: row.command_id,
        uploadSequence: Number(row.upload_sequence),
        idempotencyKey: row.idempotency_key,
        authorityEpoch: Number(row.authority_epoch),
        fencingToken: row.fencing_token,
        action: row.action,
        actorId: row.actor_id,
        payload: JSON.parse(row.payload_json) as unknown,
        payloadHash: row.payload_hash,
        // Phase 3 commands (before migration 2) have no replay clock: their commit time is it.
        clockAt: row.clock_at ?? row.committed_at,
        committedAt: row.committed_at,
        changes: row.changes_json ? (JSON.parse(row.changes_json) as unknown[]) : [],
        namespaceEpoch: Number(row.namespace_epoch ?? 0),
      }));
      // The cloud refuses a body over ingestionLimits.maxBodyBytes, and the same batch would be
      // rebuilt every round, so one large batch would hold back every later sale. Keep the
      // batch's leading commands that fit; the rest go in the next round. A single command is
      // always sent so that a command too large on its own surfaces as an error, not a silent stall.
      const sendable = fitWithinBodyLimit(commands);
      const remaining = this.pending().held - sendable.length;
      const response = await this.client.request("POST", "commands", {
        protocolVersion: SYNC_PROTOCOL_VERSION,
        pendingAfterBatch: Math.max(0, remaining),
        commands: sendable,
      });
      this.stats.batches += 1;
      const results = (response["results"] as CommandResult[]) ?? [];
      const stamp = new Date().toISOString();
      await this.locked(() => {
        for (const result of results) {
          const accepted = result.outcome === "ACCEPTED" || result.outcome === "DUPLICATE";
          this.db.run(
            `UPDATE local_outbound_commands SET upload_status=?, cloud_outcome=?, cloud_revision=?,
               conflict_id=?, uploaded_at=?, upload_attempts=upload_attempts+1
             WHERE upload_sequence=? AND command_id=? AND upload_status='HELD'`,
            accepted ? "UPLOADED" : "REJECTED",
            result.outcome,
            result.cloudRevision ?? null,
            result.conflictId ?? null,
            stamp,
            result.uploadSequence,
            result.commandId,
          );
          if (accepted) uploaded += 1;
          else held += 1;
        }
        this.db.run(
          "UPDATE local_sync_state SET upload_checkpoint=MAX(upload_checkpoint, ?), updated_at=? WHERE id=1",
          Number(response["ingestSequence"] ?? 0),
          stamp,
        );
      });
      this.stats.commandsUploaded += results.filter(
        (r) => r.outcome === "ACCEPTED" || r.outcome === "DUPLICATE",
      ).length;
      this.stats.commandsHeld += results.filter(
        (r) => r.outcome === "QUARANTINED" || r.outcome === "BLOCKED",
      ).length;
      const stop = response["stop"] as
        { code: string; expectedSequence?: number; retryAfterMs?: number } | undefined;
      if (stop) {
        if (
          (stop.code === "SEQUENCE_REUSED" || stop.code === "OUT_OF_ORDER") &&
          stop.expectedSequence
        ) {
          await this.renumberFrom(stop.expectedSequence - 1);
          continue;
        }
        throw new CloudRequestError("UNAVAILABLE", 409, stop.code);
      }
      if (!results.length) break;
    }
    return { uploaded, held };
  }

  async uploadReferences() {
    const rows = this.db.all<{
      id: string;
      invoice_id: string;
      payment_method_id: string;
      payment_category: string;
      reference_normalized: string;
      amount_minor: number;
      currency: string;
      recorded_by: string;
      recorded_at: string;
      authority_epoch: number;
    }>(
      `SELECT id, invoice_id, payment_method_id, payment_category, reference_normalized, amount_minor,
              currency, recorded_by, recorded_at, authority_epoch
       FROM local_payment_references WHERE uploaded_at IS NULL ORDER BY recorded_at LIMIT ?`,
      ingestionLimits.maxPaymentReferencesPerBatch,
    );
    if (!rows.length) return 0;
    await this.client.request("POST", "payment-references", {
      protocolVersion: SYNC_PROTOCOL_VERSION,
      references: rows.map((row) => ({
        id: row.id,
        invoiceId: row.invoice_id,
        paymentMethodId: row.payment_method_id,
        category: row.payment_category,
        reference: row.reference_normalized,
        amountMinor: Number(row.amount_minor),
        currency: row.currency,
        recordedBy: row.recorded_by,
        recordedAt: row.recorded_at,
        authorityEpoch: Number(row.authority_epoch),
      })),
    });
    const stamp = new Date().toISOString();
    await this.locked(() => {
      for (const row of rows)
        this.db.run("UPDATE local_payment_references SET uploaded_at=? WHERE id=?", stamp, row.id);
    });
    this.stats.references += rows.length;
    return rows.length;
  }

  // ------------------------------------------------------------ inbox

  async processInbox() {
    const page = await this.client.request("GET", "inbox", undefined, { limit: 100 });
    const items =
      (page["items"] as Array<{
        id: string;
        sequence: number;
        kind: string;
        payload: Record<string, unknown>;
        expiresAt?: string;
      }>) ?? [];
    if (!items.length) return 0;
    const acks: Array<{
      id: string;
      result: "APPLIED" | "FAILED";
      code?: string;
      detail?: Record<string, unknown>;
    }> = [];
    for (const item of items) {
      if (isRemoteCommandKind(item.kind)) {
        // Phase 5: remote management. Outcome (and its re-sent acknowledgement) is kept locally.
        const outcome = await runRemoteCommand(
          this.core,
          {
            id: item.id,
            kind: item.kind,
            payload: item.payload,
            ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}),
          },
          this.remoteHooks,
        );
        await this.locked(() =>
          this.db.run(
            "INSERT OR IGNORE INTO local_inbox_applied (id, sequence, kind, result, applied_at) VALUES (?,?,?,?,?)",
            item.id,
            item.sequence,
            item.kind,
            outcome.result,
            new Date().toISOString(),
          ),
        );
        acks.push({
          id: item.id,
          result: outcome.result,
          code: outcome.code,
          detail: outcome.detail,
        });
        continue;
      }
      const seen = this.db.get<{ result: string }>(
        "SELECT result FROM local_inbox_applied WHERE id=?",
        item.id,
      );
      if (seen) {
        acks.push({ id: item.id, result: seen.result === "APPLIED" ? "APPLIED" : "FAILED" });
        continue;
      }
      let result: "APPLIED" | "FAILED" = "APPLIED";
      let code: string | undefined;
      try {
        if (item.kind === "AUTHORITY_GRANTED") await this.syncAuthority();
        await this.locked(() => {
          this.applyInboxItem(item);
          this.db.run(
            "INSERT INTO local_inbox_applied (id, sequence, kind, result, applied_at) VALUES (?,?,?,?,?)",
            item.id,
            item.sequence,
            item.kind,
            "APPLIED",
            new Date().toISOString(),
          );
        });
      } catch (error) {
        if (error instanceof CloudRequestError) throw error;
        result = "FAILED";
        code = "LOCAL_APPLY_FAILED";
        this.core.logger.error("inbox.apply_failed", {
          kind: item.kind,
          message: (error as Error).message,
        });
        await this.locked(() =>
          this.db.run(
            "INSERT OR IGNORE INTO local_inbox_applied (id, sequence, kind, result, applied_at) VALUES (?,?,?,?,?)",
            item.id,
            item.sequence,
            item.kind,
            "FAILED",
            new Date().toISOString(),
          ),
        );
      }
      acks.push({ id: item.id, result, ...(code ? { code } : {}) });
    }
    await this.client.request("POST", "inbox/ack", { items: acks });
    this.stats.inboxApplied += acks.length;
    return acks.length;
  }

  private applyInboxItem(item: { kind: string; payload: Record<string, unknown> }) {
    const payload = item.payload;
    const stamp = new Date().toISOString();
    switch (item.kind) {
      case "AUTHORITY_GRANTED":
        return; // Applied by syncAuthority before the record is written.
      case "AUTHORITY_REVOKED":
        this.core.authority.stopForHandover({
          epoch: Number(payload["epoch"]),
          forced: payload["forced"] === true,
        });
        return;
      case "PAYMENT_REFERENCE_VERIFIED":
      case "PAYMENT_REFERENCE_REJECTED":
        this.db.run(
          `UPDATE local_payment_references SET status=?, decided_at=?
           WHERE id=? AND status='MANUALLY_RECORDED_UNVERIFIED'`,
          item.kind === "PAYMENT_REFERENCE_VERIFIED" ? "EXTERNALLY_VERIFIED" : "REJECTED",
          stamp,
          String(payload["referenceId"] ?? ""),
        );
        return;
      case "CONFLICT_RESOLVED": {
        const accepted = payload["result"] === "ACCEPTED";
        this.db.run(
          `UPDATE local_outbound_commands SET cloud_outcome=?, upload_status=CASE WHEN ? THEN 'UPLOADED' ELSE upload_status END,
             cloud_revision=COALESCE(?, cloud_revision)
           WHERE conflict_id=?`,
          String(payload["result"] ?? "RESOLVED"),
          accepted ? 1 : 0,
          payload["cloudRevision"] === undefined ? null : Number(payload["cloudRevision"]),
          String(payload["conflictId"] ?? ""),
        );
        return;
      }
      default:
        throw new Error(`Unknown inbox item ${item.kind}`);
    }
  }

  // ------------------------------------------------------------ handover

  async completeHandoverIfDone() {
    const authority = this.core.authority.current();
    if (!authority.handoverRequested || authority.source !== "CLOUD" || authority.mode === "SHADOW")
      return false;
    if (this.pending().held > 0) return false;
    const token =
      this.db.get<{ fencing_token: string }>(
        "SELECT fencing_token FROM local_outbound_commands WHERE authority_epoch=? ORDER BY local_sequence DESC LIMIT 1",
        authority.epoch,
      )?.fencing_token ?? authority.fencingToken;
    if (!token) return false;
    const final = this.db.get<{ n: number | null }>(
      "SELECT MAX(upload_sequence) AS n FROM local_outbound_commands WHERE authority_epoch=?",
      authority.epoch,
    );
    try {
      await this.client.request("POST", "authority/release", {
        epoch: authority.epoch,
        fencingToken: token,
        finalUploadSequence: Number(final?.n ?? 0),
        reason: "Handover requested by the cloud",
      });
    } catch (error) {
      // Only a forced revocation (the cloud already ended this epoch) means there is nothing
      // left to release. Any other failure (no network, 5xx, 429, upload still pending, a token
      // mismatch) leaves the epoch active in the cloud, so the till keeps its authority and
      // tries again on the next pass rather than leaving the branch with nobody able to sell.
      if (!(error instanceof CloudRequestError) || error.code !== "AUTHORITY_CHANGED") {
        if (error instanceof CloudRequestError)
          this.core.logger.warn("authority.release_failed", { code: error.code, kind: error.kind });
        throw error;
      }
      this.core.logger.warn("authority.release_refused", { code: error.code });
    }
    await this.core.queue.run(async () => this.core.authority.completeHandover(authority.epoch));
    this.core.logger.info("authority.handed_back", { epoch: authority.epoch });
    return true;
  }

  // ------------------------------------------------------------ reconciliation

  /** Compares this till's day with the cloud's and records the result here too. */
  async reconcile(businessDate: string) {
    const installation = this.core.installation()!;
    const state = await this.core.transactions.repository.loadState(installation.tenant_id);
    const summary = summariseBranchDay(state, { branchId: installation.branch_id, businessDate });
    const pending = this.pending();
    const unverified = this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM local_payment_references
       WHERE status='MANUALLY_RECORDED_UNVERIFIED' AND invoice_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(summary.ids.invoices),
    );
    const response = await this.client.request("POST", "reconciliation", {
      businessDate,
      summary,
      pendingCommands: pending.held,
      unverifiedReferences: Number(unverified?.n ?? 0),
    });
    const id = String(response["id"] ?? randomUUID());
    this.db.run(
      `INSERT OR REPLACE INTO local_reconciliation_runs (id, business_date, status, discrepancies_json, summary_json, created_at)
       VALUES (?,?,?,?,?,?)`,
      id,
      businessDate,
      String(response["status"]),
      JSON.stringify(response["discrepancies"] ?? []),
      JSON.stringify(summary),
      new Date().toISOString(),
    );
    return {
      id,
      status: String(response["status"]) as "BALANCED" | "DISCREPANCIES" | "INCOMPLETE",
      discrepancies: (response["discrepancies"] as unknown[]) ?? [],
      summaryHash: await sha256Hex(JSON.stringify(summary)),
    };
  }

  // ------------------------------------------------------------ scheduling

  /** Event-driven after a local commit, with backoff on failure and a slow idle heartbeat. */
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }

  kick() {
    if (this.stopped) return;
    this.schedule(this.core.config.sync.uploadDebounceMs);
  }

  private schedule(delay: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref?.();
  }

  private async tick() {
    if (this.stopped) return;
    const outcome = await this.runOnce();
    if (this.stopped) return;
    const delay =
      outcome.kind === "idle" || outcome.kind === "uploaded"
        ? outcome.pending > 0
          ? this.core.config.sync.minimumPollMs
          : this.core.config.sync.maximumPollMs
        : "retryInMs" in outcome
          ? outcome.retryInMs
          : this.core.config.sync.maximumPollMs;
    this.db.run(
      "UPDATE local_sync_state SET next_upload_at=? WHERE id=1",
      new Date(Date.now() + delay).toISOString(),
    );
    this.schedule(delay);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

/**
 * Forwards a command on a record the cloud owns (a marketplace order, for example) to the cloud,
 * under this till's epoch, while it is online. Offline the request fails and the till refuses
 * the change with CLOUD_RECORD_NEEDS_CONNECTION.
 */
export function commandDelegator(
  client: CloudClient,
  afterDelegation?: () => void,
): CommandDelegator {
  return async (command) => {
    const response = await client.request("POST", "commands/delegate", {
      protocolVersion: SYNC_PROTOCOL_VERSION,
      commandId: randomUUID(),
      idempotencyKey: command.idempotencyKey,
      authorityEpoch: command.epoch,
      fencingToken: command.fencingToken,
      action: command.action,
      actorId: command.actorId,
      payload: command.payload,
      payloadHash: await sha256Hex(commandHashInput(command.action, command.payload)),
    });
    afterDelegation?.();
    return {
      revision: Number(response["revision"]),
      duplicate: response["duplicate"] === true,
      ...(typeof response["orderId"] === "string" ? { orderId: response["orderId"] } : {}),
    };
  };
}

/** Room left in the body for the envelope around the commands. */
const BODY_ENVELOPE_BYTES = 4 * 1024;

/** The leading commands whose request body stays within the cloud's limit (at least one). */
export function fitWithinBodyLimit<T>(commands: T[]): T[] {
  const budget = ingestionLimits.maxBodyBytes - BODY_ENVELOPE_BYTES;
  let used = 0;
  let count = 0;
  for (const command of commands) {
    const size = Buffer.byteLength(JSON.stringify(command), "utf8") + 1;
    if (count > 0 && used + size > budget) break;
    used += size;
    count += 1;
  }
  return commands.slice(0, count);
}
