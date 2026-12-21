import { createHash } from "node:crypto";
import {
  scopePredicate,
  SNAPSHOT_PROTOCOL_VERSION,
  snapshotTables,
  type SnapshotRecord,
} from "@/hybrid/snapshot-contract";
import { CURRENT_SCHEMA_VERSION } from "@/server/database/schema-version";
import type { CloudClient, CloudResponse } from "@/local-runtime/cloud-client";
import type { LocalSqliteDatabase } from "@/local-runtime/database";
import type { RuntimeLogger } from "@/local-runtime/logger";
import type { PinVault } from "@/local-runtime/pin-vault";

/**
 * Initial data bootstrap (docs/hybrid/phase-3/SYNC_CLIENT.md#bootstrap).
 *
 * Downloads only what the enrolled branch needs (the snapshot contract), page by page, each page
 * applied in one local transaction together with its progress row, so an interrupted bootstrap
 * resumes where it stopped. The inbound event checkpoint starts at the smallest stream head any
 * page was read at: every change after it is replayed from the event stream, and replaying a
 * change already present is harmless (records only move forward by version). The installation
 * becomes READY only after the downloaded data passes validation.
 */

export class BootstrapError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Row = Record<string, unknown>;

export function recordNamespaceFor(tenantId: string, deviceId: string) {
  // 8 characters of Crockford base32 from a hash of the enrollment: stable for the installation,
  // different for every installation, and recognisable in an order or invoice number.
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const digest = createHash("sha256").update(`${tenantId}\u0000${deviceId}`).digest();
  let value = "L";
  for (let index = 0; index < 7; index += 1) value += alphabet[digest[index]! % 32];
  return value;
}

function sqlValue(value: unknown) {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "string" || typeof value === "bigint")
    return value;
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
}

function localColumns(database: LocalSqliteDatabase, table: string) {
  return new Set(
    database.all<{ name: string }>(`PRAGMA table_info(${table})`).map((column) => column.name),
  );
}

function upsertRows(
  database: LocalSqliteDatabase,
  table: (typeof snapshotTables)[number],
  rows: Row[],
  columns: Set<string>,
) {
  const unknown = new Set<string>();
  for (const row of rows) {
    const names = Object.keys(row).filter((name) => {
      if (columns.has(name)) return true;
      unknown.add(name);
      return false;
    });
    for (const key of table.key)
      if (!names.includes(key))
        throw new BootstrapError("SNAPSHOT_ROW_INVALID", `${table.name} row lacks key ${key}`);
    const updates = names.filter((name) => !table.key.includes(name));
    database.run(
      `INSERT INTO ${table.name} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})
       ON CONFLICT(${table.key.join(",")}) DO ${
         updates.length
           ? `UPDATE SET ${updates.map((name) => `${name}=excluded.${name}`).join(",")}`
           : "NOTHING"
       }`,
      ...names.map((name) => sqlValue(row[name])),
    );
  }
  return [...unknown];
}

/** Records move forward only: an older or equal version never replaces a newer one. */
export function upsertRecord(
  database: LocalSqliteDatabase,
  tenantId: string,
  record: SnapshotRecord,
) {
  database.run(
    `INSERT INTO authoritative_records
       (tenant_id, entity_type, entity_id, branch_id, business_date, status, payload_json,
        version, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(tenant_id, entity_type, entity_id) DO UPDATE SET
       branch_id=excluded.branch_id, business_date=excluded.business_date,
       status=excluded.status, payload_json=excluded.payload_json, version=excluded.version,
       updated_at=excluded.updated_at
     WHERE excluded.version > authoritative_records.version`,
    tenantId,
    record.entityType,
    record.entityId,
    record.branchId,
    record.businessDate,
    record.status,
    record.payloadJson,
    record.version,
    record.createdAt,
    record.updatedAt,
  );
}

function progress(database: LocalSqliteDatabase, item: string) {
  return database.get<{
    cursor: string | null;
    rows_applied: number;
    min_head: number | null;
    completed: number;
  }>(
    "SELECT cursor, rows_applied, min_head, completed FROM local_bootstrap_progress WHERE item=?",
    item,
  );
}

function saveProgress(
  database: LocalSqliteDatabase,
  item: string,
  values: {
    cursor: string | null;
    rows: number;
    head: number;
    completed: boolean;
    expected?: number;
  },
) {
  database.run(
    `INSERT INTO local_bootstrap_progress (item,cursor,rows_applied,expected_rows,min_head,completed,updated_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(item) DO UPDATE SET cursor=excluded.cursor,
       rows_applied=local_bootstrap_progress.rows_applied+excluded.rows_applied,
       expected_rows=COALESCE(excluded.expected_rows, local_bootstrap_progress.expected_rows),
       min_head=MIN(COALESCE(local_bootstrap_progress.min_head, excluded.min_head), excluded.min_head),
       completed=excluded.completed, updated_at=excluded.updated_at`,
    item,
    values.cursor,
    values.rows,
    values.expected ?? null,
    values.head,
    values.completed ? 1 : 0,
    new Date().toISOString(),
  );
}

export type BootstrapResult = {
  tenantId: string;
  branchId: string;
  deviceId: string;
  recordNamespace: string;
  startCheckpoint: number;
  tables: Array<{ name: string; rows: number; expected: number }>;
  records: number;
  unknownColumns: string[];
  foreignKeyWarnings: number;
};

/**
 * Runs or resumes the bootstrap. The caller must hold the runtime's write queue; nothing else
 * writes while this runs.
 */
export async function runBootstrap(input: {
  database: LocalSqliteDatabase;
  client: Pick<CloudClient, "request">;
  cloudBaseUrl: string;
  logger: RuntimeLogger;
  /** Seals staff PIN verifiers before they are written (src/local-runtime/pin-vault.ts). */
  pinVault: PinVault;
  pageSize?: number;
}): Promise<BootstrapResult> {
  const { database, client, logger } = input;
  const status = await client.request("GET", "status");
  const manifest = await client.request("GET", "snapshot/manifest");
  if (manifest["snapshotProtocolVersion"] !== SNAPSHOT_PROTOCOL_VERSION)
    throw new BootstrapError("SNAPSHOT_PROTOCOL_UNSUPPORTED", "Unsupported snapshot protocol");
  if (Number(manifest["schemaVersion"]) !== CURRENT_SCHEMA_VERSION)
    throw new BootstrapError(
      "SCHEMA_INCOMPATIBLE",
      `The cloud schema ${String(manifest["schemaVersion"])} does not match this runtime (${CURRENT_SCHEMA_VERSION})`,
    );
  const tenantId = String(manifest["tenantId"]);
  const branchId = String(manifest["branchId"]);
  const deviceId = String(manifest["deviceId"]);
  const manifestHead = Number(manifest["head"]);
  const existing = database.get<{
    tenant_id: string;
    branch_id: string;
    device_id: string;
    state: string;
  }>("SELECT tenant_id, branch_id, device_id, state FROM local_installation WHERE id=1");
  if (existing && (existing.tenant_id !== tenantId || existing.device_id !== deviceId))
    throw new BootstrapError(
      "INSTALLATION_MISMATCH",
      "This database belongs to another installation; restore or reset it instead",
    );
  if (existing?.state === "READY")
    throw new BootstrapError("ALREADY_BOOTSTRAPPED", "The installation is already initialised");
  const namespace = recordNamespaceFor(tenantId, deviceId);
  const stamp = new Date().toISOString();
  database.write(() => {
    database.run(
      `INSERT INTO local_installation
        (id,tenant_id,branch_id,device_id,hardware_device_id,record_namespace,cloud_base_url,state,
         cloud_schema_version,bootstrap_started_at,credential_version,credential_expires_at,updated_at)
       VALUES (1,?,?,?,?,?,?,'BOOTSTRAPPING',?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at`,
      tenantId,
      branchId,
      deviceId,
      deviceId,
      namespace,
      input.cloudBaseUrl,
      CURRENT_SCHEMA_VERSION,
      stamp,
      Number((status["credential"] as Record<string, unknown> | undefined)?.["version"] ?? 0) ||
        null,
      String((status["credential"] as Record<string, unknown> | undefined)?.["expiresAt"] ?? "") ||
        null,
      stamp,
    );
  });
  const expected = new Map(
    ((manifest["tables"] as Array<{ name: string; rowCount: number }>) ?? []).map((table) => [
      table.name,
      Number(table.rowCount),
    ]),
  );
  const unknownColumns = new Set<string>();
  // References can point at rows outside this branch's scope (for example an account another
  // branch owns), so referential checks are reported after the download instead of failing a page.
  database.sqlite.exec("PRAGMA foreign_keys = OFF");
  try {
    for (const table of snapshotTables) {
      const state = progress(database, `table:${table.name}`);
      if (state?.completed) continue;
      let cursor = state?.cursor ?? null;
      const columns = localColumns(database, table.name);
      for (;;) {
        const page = await input.client.request("GET", "snapshot/table", undefined, {
          name: table.name,
          cursor,
          limit: input.pageSize ?? 500,
        });
        const rows = ((page["rows"] as Row[]) ?? []).map((row) =>
          input.pinVault.sealRow(table.name, row),
        );
        const next = (page["nextCursor"] as string | null) ?? null;
        const hasMore = page["hasMore"] === true;
        database.write(() => {
          upsertRows(database, table, rows, columns).forEach((name) =>
            unknownColumns.add(`${table.name}.${name}`),
          );
          saveProgress(database, `table:${table.name}`, {
            cursor: next,
            rows: rows.length,
            head: Number(page["head"]),
            completed: !hasMore,
            expected: expected.get(table.name) ?? 0,
          });
        });
        if (!hasMore) break;
        cursor = next;
      }
    }
    const recordState = progress(database, "records");
    if (!recordState?.completed) {
      let cursor = recordState?.cursor ?? null;
      for (;;) {
        const page = await input.client.request("GET", "snapshot/records", undefined, {
          cursor,
          limit: input.pageSize ?? 500,
        });
        const records = (page["records"] as SnapshotRecord[]) ?? [];
        const hasMore = page["hasMore"] === true;
        const next = (page["nextCursor"] as string | null) ?? null;
        database.write(() => {
          for (const record of records) {
            if (record.branchId !== null && record.branchId !== branchId)
              throw new BootstrapError(
                "SNAPSHOT_SCOPE_VIOLATION",
                "A record outside the branch was served",
              );
            upsertRecord(database, tenantId, record);
          }
          saveProgress(database, "records", {
            cursor: next,
            rows: records.length,
            head: Number(page["head"]),
            completed: !hasMore,
          });
        });
        if (!hasMore) break;
        cursor = next;
      }
    }
  } finally {
    database.sqlite.exec("PRAGMA foreign_keys = ON");
  }
  return finishBootstrap({
    database,
    client,
    tenantId,
    branchId,
    deviceId,
    namespace,
    manifestHead,
    expected,
    unknownColumns: [...unknownColumns],
    logger,
  });
}

async function finishBootstrap(input: {
  database: LocalSqliteDatabase;
  client: Pick<CloudClient, "request">;
  tenantId: string;
  branchId: string;
  deviceId: string;
  namespace: string;
  manifestHead: number;
  expected: Map<string, number>;
  unknownColumns: string[];
  logger: RuntimeLogger;
}): Promise<BootstrapResult> {
  const { database, tenantId, branchId } = input;
  // Re-read the counts: configuration can change while a bootstrap runs. A table whose scoped
  // count differs from a fresh manifest is downloaded again before the installation is enabled.
  const fresh = (await input.client.request("GET", "snapshot/manifest")) as CloudResponse;
  const freshCounts = new Map(
    ((fresh["tables"] as Array<{ name: string; rowCount: number }>) ?? []).map((table) => [
      table.name,
      Number(table.rowCount),
    ]),
  );
  const tables = snapshotTables.map((table) => {
    // The same scope predicate the cloud counted with.
    const predicate = scopePredicate(table, tenantId, branchId);
    const local = database.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${table.name} WHERE ${predicate.sql}`,
      ...predicate.values,
    );
    return {
      name: table.name,
      rows: Number(local?.n ?? 0),
      expected: freshCounts.get(table.name) ?? 0,
    };
  });
  const mismatched = tables.filter((table) => table.rows !== table.expected);
  if (mismatched.length) {
    database.write(() => {
      for (const table of mismatched)
        database.run("DELETE FROM local_bootstrap_progress WHERE item=?", `table:${table.name}`);
    });
    throw new BootstrapError(
      "SNAPSHOT_INCOMPLETE",
      `Downloaded data does not match the cloud for: ${mismatched.map((table) => table.name).join(", ")}; run the bootstrap again`,
    );
  }
  const required: Array<[string, string, unknown[]]> = [
    ["the restaurant", "SELECT COUNT(*) AS n FROM tenants WHERE id=? AND active=1", [tenantId]],
    [
      "the branch",
      "SELECT COUNT(*) AS n FROM branches WHERE tenant_id=? AND id=? AND active=1",
      [tenantId, branchId],
    ],
    [
      "a cash payment method",
      "SELECT COUNT(*) AS n FROM payment_methods WHERE tenant_id=? AND active=1 AND category='CASH'",
      [tenantId],
    ],
    [
      "an order channel",
      "SELECT COUNT(*) AS n FROM order_channels WHERE tenant_id=? AND active=1",
      [tenantId],
    ],
    [
      "a staff member with a PIN",
      `SELECT COUNT(*) AS n FROM employee_pin_credentials c JOIN users u
         ON u.tenant_id=c.tenant_id AND u.id=c.user_id AND u.active=1 WHERE c.tenant_id=?`,
      [tenantId],
    ],
  ];
  const missing = required
    .filter(([, sql, values]) => Number(database.get<{ n: number }>(sql, ...values)?.n ?? 0) === 0)
    .map(([label]) => label);
  if (missing.length)
    throw new BootstrapError(
      "BOOTSTRAP_DATA_INCOMPLETE",
      `The branch cannot trade locally without ${missing.join(", ")}`,
    );
  const foreignKeyWarnings = database.all("PRAGMA foreign_key_check").length;
  const heads = database.all<{ min_head: number | null }>(
    "SELECT min_head FROM local_bootstrap_progress",
  );
  const startCheckpoint = Math.min(
    input.manifestHead,
    ...heads.map((row) => Number(row.min_head ?? input.manifestHead)),
  );
  const records = Number(
    database.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM authoritative_records WHERE tenant_id=?",
      tenantId,
    )?.n ?? 0,
  );
  const stamp = new Date().toISOString();
  database.write(() => {
    // The local stream: every local commit writes its domain events here (the outbox).
    database.run(
      `INSERT INTO tenant_state_read_models
         (tenant_id, schema_version, revision, payload_json, updated_by, updated_at, event_capture, event_sequence)
       VALUES (?, 3, 0, '{}', 'local-runtime', ?, 1, 0)
       ON CONFLICT(tenant_id) DO UPDATE SET event_capture=1`,
      tenantId,
      stamp,
    );
    database.run(
      `INSERT INTO local_sync_state (id, inbound_checkpoint, cloud_head, configuration_revision, updated_at)
       VALUES (1,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET inbound_checkpoint=excluded.inbound_checkpoint,
         cloud_head=excluded.cloud_head, configuration_revision=excluded.configuration_revision,
         updated_at=excluded.updated_at`,
      startCheckpoint,
      input.manifestHead,
      Number(fresh["configurationRevision"] ?? 0),
      stamp,
    );
    database.run(
      `INSERT INTO local_authority (id, mode, epoch, updated_at) VALUES (1,'SHADOW',0,?)
       ON CONFLICT(id) DO NOTHING`,
      stamp,
    );
    database.run(
      `INSERT INTO local_staff_authorisation (user_id, verified_at, source)
       SELECT id, ?, 'BOOTSTRAP' FROM users WHERE tenant_id=?
       ON CONFLICT(user_id) DO UPDATE SET verified_at=excluded.verified_at, source=excluded.source`,
      stamp,
      tenantId,
    );
    database.run(
      `UPDATE local_installation SET state='READY', bootstrap_head=?, bootstrap_completed_at=?,
         updated_at=? WHERE id=1`,
      startCheckpoint,
      stamp,
      stamp,
    );
  });
  input.logger.info("bootstrap.completed", {
    tables: tables.length,
    records,
    startCheckpoint,
    foreignKeyWarnings,
    unknownColumns: input.unknownColumns.length,
  });
  return {
    tenantId,
    branchId,
    deviceId: input.deviceId,
    recordNamespace: input.namespace,
    startCheckpoint,
    tables,
    records,
    unknownColumns: input.unknownColumns,
    foreignKeyWarnings,
  };
}
