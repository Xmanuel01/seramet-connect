import { createBackup } from "@/local-runtime/backup";
import type { LocalCore } from "@/local-runtime/core";
import { checkDatabaseIntegrity } from "@/local-runtime/database";
import { assessReadiness } from "@/local-runtime/readiness";
import type { RemoteCommandKind } from "@/hybrid/remote-commands";

/**
 * Runs a remote management command on the hub (docs/hybrid/phase-5/REMOTE_MANAGEMENT.md).
 *
 * Each command is bounded and idempotent: running it twice (after a crash between running and
 * acknowledging) does no harm, and the outcome is stored in `local_remote_commands` so a
 * re-delivered command is acknowledged with the same result instead of running again. A command
 * that reaches the hub after its expiry is refused rather than run late.
 */
export type RemoteCommandHooks = {
  /** Pull from the cloud now (inbound), when synchronisation is set up. */
  syncNow?: () => Promise<void>;
  /** Remove a branch device, when the hub's network listener is on. */
  revokeTerminal?: (input: { terminalId: string; actorId: string; reason: string }) => {
    revoked: boolean;
  };
  terminalSummary?: () => { active: number; revoked: number };
};

export type RemoteCommandOutcome = {
  result: "APPLIED" | "FAILED";
  code: string;
  detail: Record<string, string | number | boolean | null>;
};

export async function runRemoteCommand(
  core: LocalCore,
  item: {
    id: string;
    kind: RemoteCommandKind;
    payload: Record<string, unknown>;
    expiresAt?: string;
  },
  hooks: RemoteCommandHooks,
  now = new Date(),
): Promise<RemoteCommandOutcome> {
  const db = core.database;
  const previous = db.get<{
    outcome: string | null;
    result_json: string | null;
    completed_at: string | null;
  }>("SELECT outcome, result_json, completed_at FROM local_remote_commands WHERE id=?", item.id);
  if (previous?.completed_at && previous.result_json)
    return JSON.parse(previous.result_json) as RemoteCommandOutcome;
  const requestedBy = String(item.payload["requestedBy"] ?? "cloud").slice(0, 100);
  const reason = String(item.payload["reason"] ?? "").slice(0, 300);
  db.run(
    `INSERT INTO local_remote_commands (id, kind, received_at, started_at) VALUES (?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET started_at=excluded.started_at`,
    item.id,
    item.kind,
    now.toISOString(),
    now.toISOString(),
  );
  let outcome: RemoteCommandOutcome;
  if (item.expiresAt && Date.parse(item.expiresAt) <= now.getTime()) {
    outcome = { result: "FAILED", code: "COMMAND_EXPIRED", detail: { expiresAt: item.expiresAt } };
  } else {
    try {
      outcome = await execute(core, item, hooks, { requestedBy, reason });
    } catch (error) {
      outcome = {
        result: "FAILED",
        code: "COMMAND_FAILED",
        detail: { message: (error as Error).message.slice(0, 200) },
      };
    }
  }
  db.run(
    "UPDATE local_remote_commands SET completed_at=?, outcome=?, result_json=? WHERE id=?",
    new Date().toISOString(),
    outcome.code,
    JSON.stringify(outcome),
    item.id,
  );
  db.run(
    "INSERT INTO local_audit_log (id,recorded_at,actor_id,action,outcome,detail_json) VALUES (?,?,?,?,?,?)",
    crypto.randomUUID(),
    new Date().toISOString(),
    `remote:${requestedBy}`,
    `REMOTE_${item.kind.replace(/^REMOTE_/, "")}`,
    outcome.code,
    JSON.stringify({ commandId: item.id, reason }),
  );
  return outcome;
}

async function execute(
  core: LocalCore,
  item: { kind: RemoteCommandKind; payload: Record<string, unknown> },
  hooks: RemoteCommandHooks,
  context: { requestedBy: string; reason: string },
): Promise<RemoteCommandOutcome> {
  switch (item.kind) {
    case "REMOTE_SYNC_NOW": {
      if (!hooks.syncNow) return { result: "FAILED", code: "SYNC_NOT_CONFIGURED", detail: {} };
      await hooks.syncNow();
      const sync = core.database.get<{ inbound_checkpoint: number; upload_checkpoint: number }>(
        "SELECT inbound_checkpoint, upload_checkpoint FROM local_sync_state WHERE id=1",
      );
      const pending = core.database.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM local_outbound_commands WHERE upload_status='HELD'",
      );
      return {
        result: "APPLIED",
        code: "SYNCHRONISED",
        detail: {
          inboundCheckpoint: Number(sync?.inbound_checkpoint ?? 0),
          pendingUpload: Number(pending?.n ?? 0),
        },
      };
    }
    case "REMOTE_BACKUP_NOW": {
      const backup = await createBackup(core, `remote:${context.requestedBy}`);
      return {
        result: "APPLIED",
        code: "BACKUP_CREATED",
        detail: { fileName: backup.fileName, sizeBytes: backup.sizeBytes, sha256: backup.sha256 },
      };
    }
    case "REMOTE_INTEGRITY_CHECK": {
      const report = await core.queue.run(async () => checkDatabaseIntegrity(core.database, true));
      return {
        result: "APPLIED",
        code: report.ok ? "INTEGRITY_OK" : "INTEGRITY_FAILED",
        detail: {
          firstMessage: (report.messages[0] ?? "").slice(0, 200),
          messages: report.messages.length,
          foreignKeyViolations: report.foreignKeyViolations,
        },
      };
    }
    case "REMOTE_SUSPEND_LOCAL_SELLING": {
      // Through the serial queue, like every other write: never between a sale's steps.
      const state = await core.queue.run(async () =>
        core.authority.suspend({
          actorId: `remote:${context.requestedBy}`,
          reason: context.reason || "Suspended by a manager remotely",
        }),
      );
      return {
        result: "APPLIED",
        code: "LOCAL_SELLING_SUSPENDED",
        detail: { mode: state.mode, epoch: state.epoch },
      };
    }
    case "REMOTE_REPORT_STATUS": {
      const readiness = assessReadiness(core.database);
      const authority = core.authority.current();
      const sync = core.database.get<{
        last_success_at: string | null;
        last_upload_at: string | null;
      }>("SELECT last_success_at, last_upload_at FROM local_sync_state WHERE id=1");
      const pending = core.database.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM local_outbound_commands WHERE upload_status='HELD'",
      );
      const backup = core.database.get<{ created_at: string }>(
        "SELECT created_at FROM local_backups ORDER BY created_at DESC LIMIT 1",
      );
      const terminals = hooks.terminalSummary?.() ?? null;
      return {
        result: "APPLIED",
        code: "STATUS_REPORTED",
        detail: {
          authority: authority.mode,
          epoch: authority.epoch,
          ready: readiness.ready,
          lastInboundSyncAt: sync?.last_success_at ?? null,
          lastUploadAt: sync?.last_upload_at ?? null,
          pendingUpload: Number(pending?.n ?? 0),
          lastBackupAt: backup?.created_at ?? null,
          activeTerminals: terminals?.active ?? null,
          revokedTerminals: terminals?.revoked ?? null,
        },
      };
    }
    case "REMOTE_REVOKE_TERMINAL": {
      if (!hooks.revokeTerminal) return { result: "FAILED", code: "LAN_DISABLED", detail: {} };
      const terminalId = String(item.payload["terminalId"] ?? "");
      const outcome = hooks.revokeTerminal({
        terminalId,
        actorId: `remote:${context.requestedBy}`,
        reason: context.reason || "Removed by a manager remotely",
      });
      return {
        result: "APPLIED",
        code: outcome.revoked ? "TERMINAL_REVOKED" : "TERMINAL_ALREADY_REVOKED",
        detail: { terminalId },
      };
    }
  }
}
