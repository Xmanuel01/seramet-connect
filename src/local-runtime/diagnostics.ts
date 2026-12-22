import { statSync } from "node:fs";
import { CURRENT_SCHEMA_VERSION } from "@/server/database/schema-version";
import { LOCAL_API_VERSION, LOCAL_RUNTIME_VERSION } from "@/local-runtime/config";
import type { LocalCore } from "@/local-runtime/core";
import { freeDiskBytes } from "@/local-runtime/database";
import { LOCAL_SCHEMA_VERSION } from "@/local-runtime/local-schema";
import { latestMigrationVerification } from "@/local-runtime/migration";
import {
  readUpdateStatus,
  updateChecksConfigured,
  updatesDirectory,
} from "@/local-runtime/update-check";
import { compareVersions } from "@/local-runtime/updates";
import { hubAlerts } from "@/hybrid/operational-alerts";

/**
 * Local diagnostics (docs/hybrid/phase-3/DIAGNOSTICS.md). Read on request only; nothing is sent
 * to the cloud. No customer, payment instrument or credential data appears here.
 */
let lastCpu = process.cpuUsage();
let lastCpuAt = performance.now();

export function processUsage() {
  const now = performance.now();
  const cpu = process.cpuUsage(lastCpu);
  const elapsedMs = Math.max(1, now - lastCpuAt);
  lastCpu = process.cpuUsage();
  lastCpuAt = now;
  const memory = process.memoryUsage();
  return {
    cpuPercentSinceLastRead: Number(
      (((cpu.user + cpu.system) / 1000 / elapsedMs) * 100).toFixed(2),
    ),
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    uptimeSeconds: Math.round(process.uptime()),
  };
}

function fileSize(path: string) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * What the service's daily update check last found (update-check.ts). `available` holds only
 * while the offered version is still newer than this one, so it clears once the till is updated.
 */
function updateState(core: LocalCore) {
  if (!updateChecksConfigured(core.config)) return { configured: false as const };
  const status = readUpdateStatus(updatesDirectory(core.paths));
  return {
    configured: true as const,
    available: Boolean(
      status?.available &&
      status.version &&
      compareVersions(status.version, LOCAL_RUNTIME_VERSION) > 0,
    ),
    version: status?.version ?? null,
    publishedAt: status?.publishedAt ?? null,
    checkedAt: status?.checkedAt ?? null,
    lastSuccessAt: status?.lastSuccessAt ?? null,
    error: status?.error ?? null,
  };
}

export function diagnostics(core: LocalCore, extra: Record<string, unknown> = {}) {
  const installation = core.installation();
  const sync = core.database.get<Record<string, unknown>>(
    `SELECT inbound_checkpoint, cloud_head, configuration_revision, consecutive_failures, last_success_at,
            last_attempt_at, last_error_code, next_poll_at, upload_checkpoint, upload_failures,
            last_upload_at, last_upload_error, next_upload_at FROM local_sync_state WHERE id=1`,
  );
  const uploads = core.database.all<{
    upload_status: string;
    cloud_outcome: string | null;
    n: number;
  }>(
    "SELECT upload_status, cloud_outcome, COUNT(*) AS n FROM local_outbound_commands GROUP BY upload_status, cloud_outcome",
  );
  const reconciliation = core.database.get<{
    business_date: string;
    status: string;
    created_at: string;
  }>(
    "SELECT business_date, status, created_at FROM local_reconciliation_runs ORDER BY created_at DESC LIMIT 1",
  );
  const outbound = core.database.get<{ held: number; oldest: string | null; high: number }>(
    "SELECT COUNT(*) AS held, MIN(committed_at) AS oldest, COALESCE(MAX(local_sequence),0) AS high FROM local_outbound_commands WHERE upload_status='HELD'",
  );
  const print = core.database.all<{ status: string; n: number }>(
    "SELECT status, COUNT(*) AS n FROM local_print_jobs GROUP BY status",
  );
  const lastBackup = core.database.get<{ created_at: string; size_bytes: number }>(
    "SELECT created_at, size_bytes FROM local_backups ORDER BY created_at DESC LIMIT 1",
  );
  const unverified = core.database.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM local_payment_references WHERE status='MANUALLY_RECORDED_UNVERIFIED'",
  );
  const authority = (({ fencingToken: _token, ...state }) => state)(core.authority.current());
  const freeDisk = freeDiskBytes(core.paths.database);
  const verification = latestMigrationVerification(core.database);
  const printing = Object.fromEntries(print.map((row) => [row.status, row.n]));
  return {
    // Phase 6 (docs/hybrid/phase-6/MONITORING.md): derived on request from the figures below.
    alerts: hubAlerts({
      installationState: installation?.state ?? "NOT_ENROLLED",
      authorityMode: authority.mode,
      sync: sync ?? null,
      outbound: { held: outbound?.held ?? 0, oldestCommittedAt: outbound?.oldest ?? null },
      reconciliation: reconciliation ?? null,
      printing,
      backup: lastBackup ?? null,
      freeDiskBytes: typeof freeDisk === "number" ? freeDisk : null,
      integrityOk: core.integrity.ok,
      migrationVerified: verification ? verification.ok === 1 : null,
      unverifiedPaymentReferences: unverified?.n ?? 0,
    }),
    runtime: {
      version: LOCAL_RUNTIME_VERSION,
      apiVersion: LOCAL_API_VERSION,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      environment: core.config.environment,
      ...processUsage(),
    },
    installation: installation
      ? {
          state: installation.state,
          tenantId: installation.tenant_id,
          branchId: installation.branch_id,
          deviceId: installation.device_id,
          recordNamespace: installation.record_namespace,
        }
      : { state: "NOT_ENROLLED" },
    authority,
    database: {
      cloudSchemaVersion: CURRENT_SCHEMA_VERSION,
      localSchemaVersion: LOCAL_SCHEMA_VERSION,
      sizeBytes: fileSize(core.paths.database),
      walBytes: fileSize(`${core.paths.database}-wal`),
      freeDiskBytes: freeDisk,
      writeQueueDepth: core.queue.depth,
      writeQueueMaxWaitMs: Math.round(core.queue.maxWaitMs),
    },
    sync: sync ?? null,
    outbound: {
      held: outbound?.held ?? 0,
      oldestCommittedAt: outbound?.oldest ?? null,
      highWater: outbound?.high ?? 0,
      uploadEnabled: core.config.sync.enabled,
      byOutcome: uploads.map((row) => ({
        status: row.upload_status,
        cloudOutcome: row.cloud_outcome,
        count: Number(row.n),
      })),
    },
    reconciliation: reconciliation ?? null,
    printing,
    migration: verification ?? null,
    backup: lastBackup ?? null,
    unverifiedPaymentReferences: unverified?.n ?? 0,
    update: updateState(core),
    ...extra,
  };
}
