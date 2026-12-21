import { randomUUID } from "node:crypto";
import {
  compareMigrationVerifications,
  type MigrationVerification,
  type VerificationMismatch,
} from "@/hybrid/migration-verification";
import {
  CloudRequestError,
  type CloudClient,
  type CloudResponse,
} from "@/local-runtime/cloud-client";
import type { LocalSqliteDatabase } from "@/local-runtime/database";
import type { RuntimeLogger } from "@/local-runtime/logger";
import { collectMigrationVerification } from "@/server/hybrid-migration-verification";

/**
 * Migration of an existing cloud restaurant onto a branch hub (docs/hybrid/phase-6/MIGRATION.md).
 *
 * The data moves with the Phase 3 bootstrap (resumable, page by page, counted). This module adds
 * what makes the move certifiable:
 *
 * - `readOnlyCloud` wraps the cloud client so every request the migration makes is a GET. A
 *   migration therefore cannot post a transaction, a stock movement or any change to the cloud's
 *   history; the guard is enforced in code, not left to convention.
 * - `verifyMigration` asks the cloud for its evidence at an instant the hub picks, brings the hub
 *   up to the cloud's stream head first (the restaurant keeps trading in the cloud while it
 *   migrates), computes the same evidence locally with the same code and compares them. The
 *   result is stored as the migration's audit record. Readiness for transaction authority needs
 *   a passing record (src/local-runtime/readiness.ts), so a financial or count mismatch blocks
 *   activation.
 */
export type CloudReader = Pick<CloudClient, "request">;

export class MigrationGuardError extends Error {
  readonly code = "MIGRATION_READ_ONLY";
  constructor(path: string) {
    super(`The migration may only read from the cloud (refused ${path})`);
  }
}

export function readOnlyCloud(client: CloudReader): CloudReader {
  return {
    request(method, path, body, query) {
      if (method !== "GET") return Promise.reject(new MigrationGuardError(path));
      return client.request(method, path, body, query);
    },
  };
}

/**
 * Waits out the cloud's rate limit (429) and short unavailability (503) instead of failing the
 * migration: a large restaurant's download is many pages, and the cloud allows each installation
 * a bounded number of requests a minute. Other failures surface at once; the download itself is
 * resumable, so even an exhausted wait loses no progress.
 */
export function patientCloud(
  client: CloudReader,
  options: { maxWaits?: number; sleep?: (ms: number) => Promise<void>; maxWaitMs?: number } = {},
): CloudReader {
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const maxWaits = options.maxWaits ?? 6;
  const maxWaitMs = options.maxWaitMs ?? 65_000;
  return {
    async request(method, path, body, query) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await client.request(method, path, body, query);
        } catch (error) {
          const waitable =
            error instanceof CloudRequestError && (error.status === 429 || error.status === 503);
          if (!waitable || attempt >= maxWaits) throw error;
          const details = (error.body?.["details"] ?? error.body) as
            Record<string, unknown> | undefined;
          const hinted = Number(details?.["retryAfterMs"]);
          await sleep(
            Math.min(
              maxWaitMs,
              Number.isFinite(hinted) && hinted > 0 ? hinted : 5_000 * (attempt + 1),
            ),
          );
        }
      }
    },
  };
}

export type MigrationVerificationResult = {
  id: string;
  ok: boolean;
  asOf: string;
  cloudHead: number;
  localCheckpoint: number;
  rounds: number;
  mismatches: VerificationMismatch[];
  /** Commands this installation has had the cloud ingest; a migration must have none. */
  ingestedCommands: number;
  /** Commands recorded on this hub; a migration must have none (nothing is sold yet). */
  localCommands: number;
  cloud: Pick<MigrationVerification, "tables" | "workingSet">;
};

function checkpoint(database: LocalSqliteDatabase) {
  return Number(
    database.get<{ inbound_checkpoint: number }>(
      "SELECT inbound_checkpoint FROM local_sync_state WHERE id=1",
    )?.inbound_checkpoint ?? 0,
  );
}

export async function verifyMigration(input: {
  database: LocalSqliteDatabase;
  cloud: CloudReader;
  /** Applies the cloud's newer events (one sync pass). */
  catchUp: () => Promise<unknown>;
  logger: RuntimeLogger;
  now?: () => Date;
  maxRounds?: number;
}): Promise<MigrationVerificationResult> {
  const { database } = input;
  const installation = database.get<{ tenant_id: string; branch_id: string; state: string }>(
    "SELECT tenant_id, branch_id, state FROM local_installation WHERE id=1",
  );
  if (installation?.state !== "READY")
    throw new Error("The branch's data has not finished downloading; run the bootstrap first");
  const cloud = readOnlyCloud(input.cloud);
  const clock = input.now ?? (() => new Date());
  const maxRounds = input.maxRounds ?? 5;
  let rounds = 0;
  let settled: { response: CloudResponse; local: MigrationVerification } | undefined;
  // The restaurant keeps trading in the cloud while it migrates, and the hub's own sync loop may
  // be running. Evidence is compared only when the hub has applied exactly the cloud's stream
  // head (before and after the local read); otherwise catch up and take fresh evidence. A branch
  // that never settles within the rounds fails visibly instead of comparing mismatched points.
  for (let round = 1; round <= maxRounds; round += 1) {
    rounds = round;
    const response = await cloud.request("GET", "snapshot/verification", undefined, {
      asOf: clock().toISOString(),
    });
    const remote = response["verification"] as MigrationVerification;
    const head = Number(remote.head);
    const before = checkpoint(database);
    if (before < head) {
      await input.catchUp();
      continue;
    }
    if (before > head) continue;
    const local = await collectMigrationVerification(
      database,
      { tenantId: installation.tenant_id, branchId: installation.branch_id, head: before },
      new Date(remote.asOf),
    );
    if (checkpoint(database) !== head) continue;
    settled = { response, local };
    break;
  }
  if (!settled)
    throw new CloudRequestError("UNAVAILABLE", null, "MIGRATION_VERIFICATION_NOT_SETTLED");
  const { response, local } = settled;
  const remote = response["verification"] as MigrationVerification;
  const localCheckpoint = local.head;
  const mismatches = compareMigrationVerifications(remote, local);
  const ingestedCommands = Number(response["ingestedCommands"] ?? 0);
  const localCommands = Number(
    database.get<{ n: number }>("SELECT COUNT(*) AS n FROM local_outbound_commands")?.n ?? 0,
  );
  // The first verification proves the downloaded copy before the hub trades, so it also needs
  // no commands on either side. Once a hub has passed that and then traded, its commands stay in
  // local_outbound_commands for good; a later run (every onboarding, or verify-migration) checks
  // only that the copies still agree, or it would store a failure and lock the hub out of
  // authority for having sold.
  const passedBefore = Boolean(
    database.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM local_migration_verifications WHERE ok=1",
    )?.n,
  );
  const ok =
    mismatches.length === 0 &&
    (passedBefore || (ingestedCommands === 0 && localCommands === 0));
  const result: MigrationVerificationResult = {
    id: randomUUID(),
    ok,
    asOf: remote.asOf,
    cloudHead: Number(remote.head),
    localCheckpoint,
    rounds,
    mismatches,
    ingestedCommands,
    localCommands,
    cloud: { tables: remote.tables, workingSet: remote.workingSet },
  };
  database.write(() => {
    database.run(
      `INSERT INTO local_migration_verifications
         (id, verified_at, as_of, cloud_head, local_checkpoint, ok, mismatches, report_json)
       VALUES (?,?,?,?,?,?,?,?)`,
      result.id,
      clock().toISOString(),
      result.asOf,
      result.cloudHead,
      result.localCheckpoint,
      ok ? 1 : 0,
      mismatches.length,
      JSON.stringify(result),
    );
  });
  input.logger.info("migration.verified", {
    ok,
    mismatches: mismatches.length,
    workingSet: remote.workingSet.count,
    tables: remote.tables.length,
    rounds: result.rounds,
  });
  return result;
}

/** The latest verification, for readiness and diagnostics. */
export function latestMigrationVerification(database: LocalSqliteDatabase) {
  return database.get<{
    id: string;
    verified_at: string;
    ok: number;
    mismatches: number;
    cloud_head: number;
  }>(
    `SELECT id, verified_at, ok, mismatches, cloud_head FROM local_migration_verifications
     ORDER BY verified_at DESC, rowid DESC LIMIT 1`,
  );
}
