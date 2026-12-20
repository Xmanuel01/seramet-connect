import {
  decodeRecordCursor,
  decodeTableCursor,
  encodeRecordCursor,
  keysetPredicate,
  scopePredicate,
  SNAPSHOT_PROTOCOL_VERSION,
  snapshotLimits,
  snapshotTable,
  snapshotTables,
  type SnapshotRecord,
} from "@/hybrid/snapshot-contract";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import type { D1Database } from "@/server/database/d1";
import { CURRENT_SCHEMA_VERSION } from "@/server/database/schema-version";
import { SyncProtocolError, type SyncDeviceContext } from "@/server/hybrid-sync-store";
import {
  collectMigrationVerification,
  ingestedCommandCount,
  MigrationVerificationError,
} from "@/server/hybrid-migration-verification";

/**
 * Hybrid Phase 3 bootstrap snapshot reads (docs/hybrid/phase-3/SYNC_CLIENT.md). Read-only: the
 * snapshot serves an enrolled installation the configuration and working set its branch needs,
 * scoped by the installation's own enrollment. Every response carries the stream head read
 * with it, so an installation that applies the snapshot and then replays events from the
 * smallest head it saw misses nothing.
 */

type Row = Record<string, unknown>;

/** Runs related reads on one database transaction where the driver supports it. */
async function consistentRead<T>(db: D1Database, read: (db: D1Database) => Promise<T>) {
  return db.transaction ? db.transaction(read) : read(db);
}

async function streamHead(db: D1Database, tenantId: string) {
  const row = await db
    .prepare("SELECT event_sequence FROM tenant_state_read_models WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ event_sequence: number | null }>();
  return Number(row?.event_sequence ?? 0);
}

export async function snapshotManifest(db: D1Database, device: SyncDeviceContext) {
  return consistentRead(db, async (scoped) => {
    const head = await streamHead(scoped, device.tenantId);
    const tables: Array<{ name: string; rowCount: number }> = [];
    for (const table of snapshotTables) {
      const predicate = scopePredicate(table, device.tenantId, device.branchId);
      const row = await scoped
        .prepare(`SELECT COUNT(*) AS n FROM ${table.name} WHERE ${predicate.sql}`)
        .bind(...predicate.values)
        .first<{ n: number }>();
      tables.push({ name: table.name, rowCount: Number(row?.n ?? 0) });
    }
    return {
      snapshotProtocolVersion: SNAPSHOT_PROTOCOL_VERSION,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      tenantId: device.tenantId,
      branchId: device.branchId,
      deviceId: device.deviceId,
      head,
      configurationRevision: device.configurationRevision,
      tables,
    };
  });
}

function redactRow(row: Row, redact: readonly string[] | undefined) {
  if (!redact?.length) return row;
  const copy = { ...row };
  for (const column of redact) if (column in copy) copy[column] = null;
  return copy;
}

export async function readSnapshotTable(
  db: D1Database,
  device: SyncDeviceContext,
  input: { name: string; cursor: string | null; limit: number },
) {
  const table = snapshotTable(input.name);
  if (!table) throw new SyncProtocolError(404, "SNAPSHOT_TABLE_UNKNOWN", "Unknown snapshot table");
  const after = decodeTableCursor(input.cursor, table);
  if (input.cursor && !after)
    throw new SyncProtocolError(400, "INVALID_REQUEST", "Invalid snapshot cursor");
  const limit = Math.min(Math.max(1, input.limit), snapshotLimits.maxTablePage);
  return consistentRead(db, async (scoped) => {
    const head = await streamHead(scoped, device.tenantId);
    const predicate = scopePredicate(table, device.tenantId, device.branchId);
    const keyset = after ? keysetPredicate(table.key, after) : null;
    const result = await scoped
      .prepare(
        `SELECT * FROM ${table.name} WHERE ${predicate.sql}${keyset ? ` AND ${keyset.sql}` : ""}
         ORDER BY ${table.key.join(", ")} LIMIT ?`,
      )
      .bind(...predicate.values, ...(keyset?.values ?? []), limit + 1)
      .all<Row>();
    const rows: Row[] = [];
    let bytes = 0;
    for (const row of (result.results ?? []).slice(0, limit)) {
      const safe = redactRow(row, table.redact);
      bytes += JSON.stringify(safe).length;
      rows.push(safe);
      if (bytes >= snapshotLimits.maxPageBytes) break;
    }
    const hasMore = rows.length < (result.results ?? []).length;
    const last = rows.at(-1);
    return {
      table: table.name,
      head,
      rows,
      hasMore,
      nextCursor: hasMore && last ? JSON.stringify(table.key.map((column) => last[column])) : null,
    };
  });
}

function toSnapshotRecord(row: {
  entity_type: string;
  entity_id: string;
  branch_id: string | null;
  business_date: string | null;
  status: string | null;
  payload_json: string;
  version: number;
  created_at: string;
  updated_at: string;
}): SnapshotRecord {
  return {
    entityType: row.entity_type,
    entityId: row.entity_id,
    branchId: row.branch_id ?? null,
    businessDate: row.business_date ?? null,
    status: row.status ?? null,
    payloadJson: row.payload_json,
    version: Number(row.version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function readSnapshotRecords(
  db: D1Database,
  device: SyncDeviceContext,
  input: { cursor: string | null; limit: number; now?: Date },
) {
  const after = decodeRecordCursor(input.cursor);
  if (input.cursor && !after)
    throw new SyncProtocolError(400, "INVALID_REQUEST", "Invalid snapshot cursor");
  const limit = Math.min(Math.max(1, input.limit), snapshotLimits.maxRecordPage);
  return consistentRead(db, async (scoped) => {
    const head = await streamHead(scoped, device.tenantId);
    const repository = new D1AuthoritativeTransactionRepository(scoped);
    const rows = await repository.loadWorkingSetRowsPage({
      tenantId: device.tenantId,
      branchId: device.branchId,
      after,
      limit: limit + 1,
      ...(input.now ? { now: input.now } : {}),
    });
    const records: SnapshotRecord[] = [];
    let bytes = 0;
    for (const row of rows.slice(0, limit)) {
      const record = toSnapshotRecord(row);
      bytes += record.payloadJson.length;
      records.push(record);
      if (bytes >= snapshotLimits.maxPageBytes) break;
    }
    const hasMore = records.length < rows.length;
    const last = records.at(-1);
    return {
      head,
      records,
      hasMore,
      nextCursor: hasMore && last ? encodeRecordCursor(last) : null,
    };
  });
}

export async function readSnapshotRecordsByKey(
  db: D1Database,
  device: SyncDeviceContext,
  refs: Array<{ entityType: string; entityId: string }>,
) {
  return consistentRead(db, async (scoped) => {
    const head = await streamHead(scoped, device.tenantId);
    const repository = new D1AuthoritativeTransactionRepository(scoped);
    const rows = await repository.loadBranchRowsByKey(device.tenantId, device.branchId, refs);
    return { head, records: rows.map(toSnapshotRecord) };
  });
}

/**
 * Hybrid Phase 6 migration verification (docs/hybrid/phase-6/MIGRATION.md): the cloud's evidence
 * for the installation's scope at `asOf`, read in one transaction with the stream head, plus the
 * number of this installation's commands the cloud has ingested. Read-only.
 */
export async function snapshotVerification(db: D1Database, device: SyncDeviceContext, asOf: Date) {
  return consistentRead(db, async (scoped) => {
    const head = await streamHead(scoped, device.tenantId);
    try {
      const verification = await collectMigrationVerification(
        scoped,
        { tenantId: device.tenantId, branchId: device.branchId, head },
        asOf,
      );
      return {
        verification,
        ingestedCommands: await ingestedCommandCount(scoped, device.tenantId, device.deviceId),
      };
    } catch (error) {
      if (error instanceof MigrationVerificationError)
        throw new SyncProtocolError(413, error.code, error.message);
      throw error;
    }
  });
}
