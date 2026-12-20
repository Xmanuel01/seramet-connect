import { checkDatabaseIntegrity, type LocalSqliteDatabase } from "@/local-runtime/database";
import { CURRENT_SCHEMA_VERSION } from "@/server/database/schema-version";
import { latestMigrationVerification } from "@/local-runtime/migration";

/**
 * Readiness to take transaction authority (docs/hybrid/phase-5/ONBOARDING_EXISTING_RESTAURANTS.md).
 *
 * A till may record sales on its own only once its copy of the restaurant has been proven whole:
 * the bootstrap finished and matched the cloud's counts (Phase 3 checks this as it finishes),
 * every download step completed, the database passes SQLite's integrity check, its schema is
 * the one this runtime was built for, and the inbound stream has not fallen behind the point the
 * snapshot was taken at. Each check is reported by name so a manager sees what is missing.
 */
export type ReadinessCheck = { id: string; ok: boolean; detail: string };

export function assessReadiness(database: LocalSqliteDatabase): {
  ready: boolean;
  checks: ReadinessCheck[];
} {
  const checks: ReadinessCheck[] = [];
  const installation = database.get<{
    state: string;
    bootstrap_head: number | null;
    bootstrap_completed_at: string | null;
    cloud_schema_version: number;
  }>(
    "SELECT state, bootstrap_head, bootstrap_completed_at, cloud_schema_version FROM local_installation WHERE id=1",
  );
  checks.push({
    id: "BOOTSTRAP_COMPLETE",
    ok: installation?.state === "READY" && Boolean(installation.bootstrap_completed_at),
    detail: installation?.bootstrap_completed_at
      ? `Initialised ${installation.bootstrap_completed_at}`
      : "The branch's data has not finished downloading",
  });
  const unfinished = database.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM local_bootstrap_progress WHERE completed=0",
  );
  checks.push({
    id: "DOWNLOAD_STEPS_COMPLETE",
    ok: Number(unfinished?.n ?? 0) === 0,
    detail: `${Number(unfinished?.n ?? 0)} download step(s) unfinished`,
  });
  const schema = database.get<{ version: number }>(
    "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
  );
  checks.push({
    id: "SCHEMA_CURRENT",
    ok: Number(schema?.version ?? 0) === CURRENT_SCHEMA_VERSION,
    detail: `Local schema ${Number(schema?.version ?? 0)}, runtime expects ${CURRENT_SCHEMA_VERSION}`,
  });
  const integrity = checkDatabaseIntegrity(database);
  checks.push({
    id: "DATABASE_INTEGRITY",
    ok: integrity.ok,
    detail: integrity.ok ? "SQLite quick check passed" : integrity.messages.slice(0, 3).join("; "),
  });
  const sync = database.get<{ inbound_checkpoint: number }>(
    "SELECT inbound_checkpoint FROM local_sync_state WHERE id=1",
  );
  const head = Number(installation?.bootstrap_head ?? 0);
  checks.push({
    id: "SYNC_CHECKPOINT",
    ok: sync !== undefined && Number(sync.inbound_checkpoint) >= head,
    detail: sync
      ? `Inbound checkpoint ${sync.inbound_checkpoint}, snapshot taken at ${head}`
      : "No synchronisation checkpoint recorded",
  });
  // Phase 6: the hub's copy must have been compared with the cloud's (counts, keys, records and
  // money totals) and found identical since it was downloaded (src/local-runtime/migration.ts).
  // A financial or count mismatch therefore blocks transaction authority.
  const verification = latestMigrationVerification(database);
  checks.push({
    id: "MIGRATION_VERIFIED",
    ok: Boolean(verification?.ok) && Number(verification?.cloud_head ?? -1) >= head,
    detail: !verification
      ? "The downloaded data has not been compared with the cloud yet"
      : verification.ok
        ? `Matched the cloud at ${verification.verified_at}`
        : `The last comparison with the cloud found ${verification.mismatches} difference(s)`,
  });
  return { ready: checks.every((check) => check.ok), checks };
}
