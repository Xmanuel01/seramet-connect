import {
  catalogueEntry,
  domainEventCatalogue,
  domainEventSchema,
  sha256Hex,
  type DomainEvent,
} from "@/hybrid/domain-events";
import {
  snapshotLimits,
  snapshotTables,
  scopePredicate,
  type SnapshotRecord,
} from "@/hybrid/snapshot-contract";
import { retryDelayMs } from "@/hybrid/sync-protocol";
import { upsertRecord } from "@/local-runtime/bootstrap";
import { CloudRequestError, type CloudClient } from "@/local-runtime/cloud-client";
import type { LocalCore } from "@/local-runtime/core";

/**
 * Inbound synchronisation (docs/hybrid/phase-3/SYNC_CLIENT.md).
 *
 * Pulls the branch's events from the Phase 2 stream, fetches the records they name, and applies
 * a whole page in one local transaction together with the de-duplication rows and the new
 * checkpoint. Only then is the page acknowledged to the cloud, so an event is never
 * acknowledged before it is durably processed, and a crash between the two only repeats an
 * acknowledgement. Records only move forward by version; records this installation created are
 * never overwritten from the cloud (there are none in the cloud until Phase 4 uploads them).
 *
 * Outbound: local commits are durably queued (`local_outbound_commands` + `domain_events`) and
 * uploaded by the Phase 4 upload client (upload-client.ts).
 */
const aggregateToEntity = new Map(
  Object.entries(domainEventCatalogue).map(([entityType, entry]) => [
    entry.aggregateType,
    entityType,
  ]),
);

export type SyncOutcome =
  | {
      kind: "applied";
      events: number;
      applied: number;
      checkpoint: number;
      hasMore: boolean;
      pollAfterMs: number;
    }
  | { kind: "offline" | "unavailable" | "refused"; code: string; retryInMs: number }
  | { kind: "resync-required"; code: string };

export class SyncClient {
  readonly stats = { pulls: 0, eventsApplied: 0, recordsFetched: 0, configurationRefreshes: 0 };
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;

  constructor(
    private readonly core: LocalCore,
    private readonly client: CloudClient,
  ) {}

  private syncState() {
    return this.core.database.get<{
      inbound_checkpoint: number;
      cloud_head: number;
      configuration_revision: number | null;
      idle_polls: number;
      consecutive_failures: number;
    }>(
      "SELECT inbound_checkpoint, cloud_head, configuration_revision, idle_polls, consecutive_failures FROM local_sync_state WHERE id=1",
    );
  }

  private recordFailure(code: string) {
    const stamp = new Date().toISOString();
    this.core.database.run(
      `UPDATE local_sync_state SET consecutive_failures=consecutive_failures+1, last_attempt_at=?,
         last_error_code=?, updated_at=? WHERE id=1`,
      stamp,
      code,
      stamp,
    );
    const failures = this.syncState()?.consecutive_failures ?? 1;
    return Math.min(
      this.core.config.sync.maximumPollMs,
      Math.max(
        this.core.config.sync.minimumPollMs,
        retryDelayMs(failures, { baseMs: this.core.config.sync.minimumPollMs }),
      ),
    );
  }

  /** One pull, apply and acknowledge. Never throws for cloud failures; reports them. */
  async syncOnce(): Promise<SyncOutcome> {
    const installation = this.core.installation();
    if (installation?.state !== "READY")
      return {
        kind: "refused",
        code: "INSTALLATION_NOT_READY",
        retryInMs: this.core.config.sync.maximumPollMs,
      };
    const state = this.syncState();
    if (!state)
      return {
        kind: "refused",
        code: "SYNC_STATE_MISSING",
        retryInMs: this.core.config.sync.maximumPollMs,
      };
    this.stats.pulls += 1;
    const begun = new Date().toISOString();
    try {
      const status = await this.client.request("GET", "status");
      await this.confirmAccess(status);
      const page = await this.client.request("GET", "events", undefined, {
        after: state.inbound_checkpoint,
        limit: this.core.config.sync.pageSize,
        idle: state.idle_polls,
      });
      const events = ((page["events"] as unknown[]) ?? []).map((event) =>
        domainEventSchema.parse(event),
      );
      const nextCursor = Number(page["nextCursor"]);
      const head = Number(page["head"]);
      const failures: Array<{ sequence: number; code: string }> = [];
      const verified: DomainEvent[] = [];
      for (const event of events) {
        if ((await sha256Hex(JSON.stringify(event.payload))) !== event.payloadHash)
          failures.push({ sequence: event.sequence, code: "EVENT_HASH_MISMATCH" });
        else verified.push(event);
      }
      // A page with a corrupt event stops before it: everything after it waits for a retry.
      const stopAt = failures.length
        ? Math.min(...failures.map((failure) => failure.sequence)) - 1
        : nextCursor;
      const usable = verified.filter((event) => event.sequence <= stopAt);
      const records = await this.fetchRecords(usable);
      const applied = await this.core.queue.run(async () =>
        this.applyPage(usable, records, stopAt, head),
      );
      await this.client.request("POST", "ack", { checkpoint: stopAt, failures, resolved: [] });
      // A corrupt event at the very front of the page means this round moved nothing: wait with
      // the usual backoff instead of polling again at once, or the loop never rests.
      const stalled = failures.length > 0 && stopAt <= state.inbound_checkpoint;
      const stalledRetryMs = stalled ? this.recordFailure("EVENT_HASH_MISMATCH") : 0;
      const stamp = new Date().toISOString();
      const caughtUp = page["hasMore"] !== true && stopAt >= nextCursor;
      if (!stalled)
        this.core.database.run(
          `UPDATE local_sync_state SET consecutive_failures=0, last_success_at=?, last_attempt_at=?,
           last_error_code=NULL, idle_polls=?, updated_at=?,
           inbound_caught_up_at=CASE WHEN ? THEN ? ELSE inbound_caught_up_at END WHERE id=1`,
          stamp,
          stamp,
          events.length ? 0 : state.idle_polls + 1,
          stamp,
          caughtUp ? 1 : 0,
          stamp,
        );
      // Whatever the cloud did for this hub before the pass began is here now.
      if (!stalled && caughtUp)
        this.core.database.run("DELETE FROM local_delegated_records WHERE clear_after < ?", begun);
      this.stats.eventsApplied += applied;
      const hasMore = page["hasMore"] === true || stopAt < nextCursor;
      const suggested = Number(page["pollAfterMs"] ?? this.core.config.sync.minimumPollMs);
      const pollAfterMs = stalled
        ? stalledRetryMs
        : hasMore
          ? 0
          : Math.min(
              this.core.config.sync.maximumPollMs,
              Math.max(this.core.config.sync.minimumPollMs, suggested),
            );
      return {
        kind: "applied",
        events: events.length,
        applied,
        checkpoint: stopAt,
        hasMore,
        pollAfterMs,
      };
    } catch (error) {
      if (error instanceof CloudRequestError) {
        if (error.kind === "CURSOR") {
          this.recordFailure(error.code);
          this.core.logger.error("sync.resync_required", { code: error.code });
          return { kind: "resync-required", code: error.code };
        }
        const retryInMs = this.recordFailure(error.code);
        this.core.logger.warn("sync.failed", { kind: error.kind, code: error.code });
        return {
          kind:
            error.kind === "NETWORK"
              ? "offline"
              : error.kind === "UNAVAILABLE"
                ? "unavailable"
                : "refused",
          code: error.code,
          retryInMs,
        };
      }
      const retryInMs = this.recordFailure("LOCAL_APPLY_FAILED");
      this.core.logger.error("sync.apply_failed", { message: (error as Error).message });
      return { kind: "refused", code: "LOCAL_APPLY_FAILED", retryInMs };
    }
  }

  private async fetchRecords(events: DomainEvent[]) {
    const refs = new Map<string, { entityType: string; entityId: string }>();
    for (const event of events) {
      if (event.payload.change === "removed") continue;
      const entityType = aggregateToEntity.get(event.aggregateType);
      if (!entityType) continue;
      refs.set(`${entityType}|${event.aggregateId}`, { entityType, entityId: event.aggregateId });
    }
    const records = new Map<string, SnapshotRecord>();
    const list = [...refs.values()];
    for (let index = 0; index < list.length; index += snapshotLimits.maxRecordRefs) {
      const page = await this.client.request("POST", "snapshot/records/by-key", {
        refs: list.slice(index, index + snapshotLimits.maxRecordRefs),
      });
      for (const record of (page["records"] as SnapshotRecord[]) ?? [])
        records.set(`${record.entityType}|${record.entityId}`, record);
    }
    this.stats.recordsFetched += records.size;
    return records;
  }

  private async applyPage(
    events: DomainEvent[],
    records: Map<string, SnapshotRecord>,
    checkpoint: number,
    head: number,
  ) {
    const installation = this.core.installation()!;
    const db = this.core.database;
    // A replay of this till's own command that the till no longer holds (it was restored from an
    // older backup) is applied like any cloud change: it is how the till gets its lost sales back.
    const ownPrefix = `hybrid:${installation.device_id}:`;
    let applied = 0;
    db.write(() => {
      for (const event of events) {
        const seen = db.get(
          "SELECT 1 FROM local_inbound_events WHERE sequence=? OR event_id=?",
          event.sequence,
          event.id,
        );
        if (seen) continue;
        const entityType = aggregateToEntity.get(event.aggregateType);
        let outcome: string;
        if (!entityType || !catalogueEntry(entityType)) outcome = "UNKNOWN_TYPE";
        else if (
          event.causationId.startsWith(ownPrefix) &&
          db.get(
            "SELECT 1 FROM local_outbound_commands WHERE idempotency_key=?",
            event.causationId.slice(ownPrefix.length),
          )
        )
          // Phase 4: the cloud's replay of this till's own command. The till still holds that
          // change (it made it first), so there is nothing to apply and nothing to review.
          outcome = "ALREADY_CURRENT";
        else if (
          !event.causationId.startsWith(ownPrefix) &&
          db.get(
            "SELECT 1 FROM local_owned_records WHERE entity_type=? AND entity_id=?",
            entityType,
            event.aggregateId,
          )
        )
          // Another writer changed a record this installation owns (it cannot while the till holds
          // the branch; it can after a forced revocation). Keep the event for review instead of
          // letting it overwrite the local record.
          outcome = "DEFERRED_LOCAL_AUTHORITY";
        else if (event.payload.change === "removed") {
          db.run(
            "DELETE FROM authoritative_records WHERE tenant_id=? AND entity_type=? AND entity_id=? AND version<=?",
            installation.tenant_id,
            entityType,
            event.aggregateId,
            event.aggregateVersion,
          );
          outcome = "APPLIED";
          applied += 1;
        } else {
          const record = records.get(`${entityType}|${event.aggregateId}`);
          if (!record) outcome = "NOT_VISIBLE";
          else {
            const local = db.get<{ version: number }>(
              "SELECT version FROM authoritative_records WHERE tenant_id=? AND entity_type=? AND entity_id=?",
              installation.tenant_id,
              entityType,
              event.aggregateId,
            );
            if (local && Number(local.version) >= record.version) outcome = "ALREADY_CURRENT";
            else {
              upsertRecord(db, installation.tenant_id, record);
              outcome = "APPLIED";
              applied += 1;
            }
          }
        }
        db.run(
          `INSERT INTO local_inbound_events (sequence,event_id,event_type,aggregate_type,aggregate_id,aggregate_version,branch_id,payload_hash,outcome,received_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          event.sequence,
          event.id,
          event.type,
          event.aggregateType,
          event.aggregateId,
          event.aggregateVersion,
          event.branchId,
          event.payloadHash,
          outcome,
          new Date().toISOString(),
        );
      }
      // Cloud changes move the local revision on, so a till holding an older copy refreshes.
      if (applied)
        db.run(
          "UPDATE tenant_state_read_models SET revision=revision+1 WHERE tenant_id=?",
          installation.tenant_id,
        );
      db.run(
        "UPDATE local_sync_state SET inbound_checkpoint=MAX(inbound_checkpoint, ?), cloud_head=?, updated_at=? WHERE id=1",
        checkpoint,
        head,
        new Date().toISOString(),
      );
    });
    return applied;
  }

  /**
   * A successful authenticated status proves the installation is still enrolled. When the
   * configuration revision is unchanged, the cached staff list is still current, so their offline
   * authorisation is renewed; when it changed, configuration and staff are downloaded again first.
   */
  private async confirmAccess(status: Record<string, unknown>) {
    const revision = Number(status["configurationRevision"] ?? 0);
    const state = this.syncState();
    if (state?.configuration_revision !== revision) await this.refreshConfiguration(revision);
    const stamp = new Date().toISOString();
    this.core.database.run(
      "UPDATE local_staff_authorisation SET verified_at=?, source='CONFIGURATION_REFRESH'",
      stamp,
    );
  }

  /** Downloads every snapshot table again and replaces the branch's copy in one transaction. */
  async refreshConfiguration(revision: number) {
    const installation = this.core.installation()!;
    const downloaded = new Map<string, Array<Record<string, unknown>>>();
    for (const table of snapshotTables) {
      const rows: Array<Record<string, unknown>> = [];
      let cursor: string | null = null;
      let complete = false;
      for (let page = 0; page < 200; page += 1) {
        const response = await this.client.request("GET", "snapshot/table", undefined, {
          name: table.name,
          cursor,
          limit: snapshotLimits.maxTablePage,
        });
        rows.push(...((response["rows"] as Array<Record<string, unknown>>) ?? []));
        if (response["hasMore"] !== true) {
          complete = true;
          break;
        }
        cursor = response["nextCursor"] as string;
      }
      // Replacing the table with a partial copy would drop the rest of it: keep the old copy.
      if (!complete) {
        this.core.logger.error("sync.configuration_refresh_incomplete", {
          table: table.name,
          rows: rows.length,
        });
        throw new Error(`Configuration table ${table.name} has more pages than the refresh allows`);
      }
      downloaded.set(table.name, rows);
    }
    const previousUsers = new Set(
      this.core.database
        .all<{ id: string }>("SELECT id FROM users WHERE tenant_id=?", installation.tenant_id)
        .map((row) => row.id),
    );
    await this.core.queue.run(async () => {
      const db = this.core.database;
      db.sqlite.exec("PRAGMA foreign_keys = OFF");
      try {
        db.write(() => {
          // Staff tables are scoped through user_branches, which is itself deleted below, so
          // capture this branch's staff first: otherwise their roles and sign-in rows survive
          // the refresh and a removed role keeps granting its permissions on the till.
          const branchUserIds = JSON.stringify(
            db
              .all<{ user_id: string }>(
                "SELECT DISTINCT user_id FROM user_branches WHERE tenant_id=? AND branch_id=?",
                installation.tenant_id,
                installation.branch_id,
              )
              .map((row) => row.user_id),
          );
          for (const table of [...snapshotTables].reverse()) {
            const predicate =
              table.scope === "branch-users"
                ? {
                    sql: `tenant_id = ? AND ${table.userColumn} IN (SELECT value FROM json_each(?))`,
                    values: [installation.tenant_id, branchUserIds],
                  }
                : scopePredicate(table, installation.tenant_id, installation.branch_id);
            // Delete the scoped rows of dependants first (reverse order), then insert in order.
            db.run(`DELETE FROM ${table.name} WHERE ${predicate.sql}`, ...predicate.values);
          }
          for (const table of snapshotTables) {
            const columns = new Set(
              db
                .all<{ name: string }>(`PRAGMA table_info(${table.name})`)
                .map((column) => column.name),
            );
            for (const downloadedRow of downloaded.get(table.name) ?? []) {
              // Staff PIN verifiers are written sealed (src/local-runtime/pin-vault.ts).
              const row = this.core.pinVault.sealRow(table.name, downloadedRow);
              const names = Object.keys(row).filter((name) => columns.has(name));
              db.run(
                `INSERT OR REPLACE INTO ${table.name} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
                ...names.map((name) => {
                  const value = row[name];
                  if (value === null || value === undefined) return null;
                  if (typeof value === "boolean") return value ? 1 : 0;
                  return typeof value === "object"
                    ? JSON.stringify(value)
                    : (value as string | number);
                }),
              );
            }
          }
          db.run(
            `INSERT INTO local_staff_authorisation (user_id, verified_at, source)
             SELECT id, ?, 'CONFIGURATION_REFRESH' FROM users WHERE tenant_id=?
             ON CONFLICT(user_id) DO UPDATE SET verified_at=excluded.verified_at, source=excluded.source`,
            new Date().toISOString(),
            installation.tenant_id,
          );
          db.run(
            "DELETE FROM local_staff_authorisation WHERE user_id NOT IN (SELECT id FROM users WHERE tenant_id=? AND active=1)",
            installation.tenant_id,
          );
          db.run(
            "UPDATE local_sync_state SET configuration_revision=?, updated_at=? WHERE id=1",
            revision,
            new Date().toISOString(),
          );
        });
      } finally {
        db.sqlite.exec("PRAGMA foreign_keys = ON");
      }
      const remaining = new Set(
        db
          .all<{ id: string }>(
            "SELECT id FROM users WHERE tenant_id=? AND active=1",
            installation.tenant_id,
          )
          .map((row) => row.id),
      );
      const removed = [...previousUsers].filter((id) => !remaining.has(id));
      if (removed.length) this.core.auth.revokeSessions(removed);
      await this.core.transactions.loadConfiguration(true);
    });
    this.stats.configurationRefreshes += 1;
    this.core.logger.info("sync.configuration_refreshed", { revision });
  }

  /** Adaptive loop: immediate while pages remain, the server's hint when caught up, backoff on failure. */
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    const tick = async () => {
      if (this.stopped) return;
      const outcome = await this.syncOnce();
      if (this.stopped) return;
      const delay =
        outcome.kind === "applied"
          ? outcome.pollAfterMs
          : outcome.kind === "resync-required"
            ? this.core.config.sync.maximumPollMs
            : outcome.retryInMs;
      this.core.database.run(
        "UPDATE local_sync_state SET next_poll_at=? WHERE id=1",
        new Date(Date.now() + delay).toISOString(),
      );
      this.timer = setTimeout(() => void tick(), delay);
      this.timer.unref?.();
    };
    this.timer = setTimeout(() => void tick(), 0);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}
