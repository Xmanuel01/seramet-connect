import {
  MIGRATION_VERIFICATION_MAX_RECORDS,
  MIGRATION_VERIFICATION_VERSION,
  tableKeyDigest,
  workingSetVerification,
  type MigrationVerification,
  type TableVerification,
  type WorkingSetRow,
} from "@/hybrid/migration-verification";
import { unpublishedEntityTypes } from "@/hybrid/domain-events";
import { scopePredicate, snapshotTables } from "@/hybrid/snapshot-contract";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import type { D1Database } from "@/server/database/d1";
import { CURRENT_SCHEMA_VERSION } from "@/server/database/schema-version";

/**
 * Collects migration verification evidence (src/hybrid/migration-verification.ts) from a
 * database. The cloud runs it on its database for an enrolled installation's scope; the branch
 * hub runs the same code on its SQLite copy, so both sides use one definition of "the scope" and
 * of the working set. Read-only.
 */
export class MigrationVerificationError extends Error {
  constructor(
    readonly code: "WORKING_SET_TOO_LARGE",
    message: string,
  ) {
    super(message);
  }
}

const PAGE = 500;
const unpublished = new Set(unpublishedEntityTypes);

export async function collectMigrationVerification(
  db: D1Database,
  scope: { tenantId: string; branchId: string; head: number },
  asOf: Date,
): Promise<MigrationVerification> {
  const tables: TableVerification[] = [];
  for (const table of snapshotTables) {
    const predicate = scopePredicate(table, scope.tenantId, scope.branchId);
    const result = await db
      .prepare(`SELECT ${table.key.join(", ")} FROM ${table.name} WHERE ${predicate.sql}`)
      .bind(...predicate.values)
      .all<Record<string, unknown>>();
    const rows = result.results ?? [];
    tables.push({
      name: table.name,
      rowCount: rows.length,
      keyDigest: await tableKeyDigest(rows.map((row) => table.key.map((column) => row[column]))),
    });
  }
  const repository = new D1AuthoritativeTransactionRepository(db);
  const rows: WorkingSetRow[] = [];
  let after: { entityType: string; entityId: string } | null = null;
  for (;;) {
    const page = await repository.loadWorkingSetRowsPage({
      tenantId: scope.tenantId,
      branchId: scope.branchId,
      after,
      limit: PAGE,
      now: asOf,
    });
    for (const row of page) {
      // Audit records are append-only on each side and deliberately not replicated
      // (unpublishedEntityTypes); they are outside the evidence, like the root marker.
      if (unpublished.has(row.entity_type)) continue;
      rows.push({
        entity_type: row.entity_type,
        entity_id: row.entity_id,
        version: row.version,
        payload_json: row.payload_json,
      });
    }
    if (rows.length > MIGRATION_VERIFICATION_MAX_RECORDS)
      throw new MigrationVerificationError(
        "WORKING_SET_TOO_LARGE",
        "The branch's working set is larger than one verification may read",
      );
    if (page.length < PAGE) break;
    const last = page.at(-1)!;
    after = { entityType: last.entity_type, entityId: last.entity_id };
  }
  return {
    verificationVersion: MIGRATION_VERIFICATION_VERSION,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    tenantId: scope.tenantId,
    branchId: scope.branchId,
    head: scope.head,
    asOf: asOf.toISOString(),
    tables,
    workingSet: await workingSetVerification(rows),
  };
}

/** Commands of this installation the cloud has ingested. A migration must add none. */
export async function ingestedCommandCount(db: D1Database, tenantId: string, deviceId: string) {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM hybrid_ingested_commands WHERE tenant_id = ? AND device_id = ?",
    )
    .bind(tenantId, deviceId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}
