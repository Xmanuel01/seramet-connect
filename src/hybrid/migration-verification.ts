import { sha256Hex } from "@/hybrid/domain-events";

/**
 * Migration verification (docs/hybrid/phase-6/MIGRATION.md).
 *
 * An existing cloud restaurant moves onto a branch hub by downloading its own data (the Phase 3
 * bootstrap). Before the hub may ever hold transaction authority, the cloud and the hub compute
 * the same evidence over the same scope at the same instant and the two must be identical:
 *
 * - for every snapshot table, the scoped row count and a digest of the sorted primary keys (a
 *   count alone would accept one missing row and one extra row);
 * - for the branch's transaction working set (open and recent orders, bills, payments, drawers,
 *   stock records), the record count, a digest over every record's key, version and stored
 *   payload, and money totals per record type and field, in minor units.
 *
 * Keys are sorted here in code-point order, never by the database: Postgres and SQLite collate
 * text differently. Payloads are compared exactly as stored (the hub keeps the cloud's JSON text
 * verbatim), so the digest does not depend on either database's number or date formatting.
 *
 * The verification reads only. It never writes to the cloud, which is how a migration leaves the
 * restaurant's historical financial records unchanged by construction; the cloud also reports
 * how many commands this installation has had ingested, which must be zero during migration
 * (a migration posts no transactions or stock movements of its own).
 */
export const MIGRATION_VERIFICATION_VERSION = 1;

/** Hard bound on the working set one verification reads (a protocol limit, not business policy). */
export const MIGRATION_VERIFICATION_MAX_RECORDS = 50_000;

export type TableVerification = { name: string; rowCount: number; keyDigest: string };

export type WorkingSetVerification = {
  count: number;
  digest: string;
  /** `entityType.field` -> sum in minor units, as a decimal string (no float rounding drift). */
  totals: Record<string, string>;
};

export type MigrationVerification = {
  verificationVersion: typeof MIGRATION_VERIFICATION_VERSION;
  schemaVersion: number;
  tenantId: string;
  branchId: string;
  /** The event stream head read in the same transaction as the evidence (cloud side). */
  head: number;
  /** The instant the working set was evaluated at; both sides must use the same one. */
  asOf: string;
  tables: TableVerification[];
  workingSet: WorkingSetVerification;
};

export type WorkingSetRow = {
  entity_type: string;
  entity_id: string;
  version: number | string;
  payload_json: string;
};

function keyText(value: unknown) {
  if (value === null || value === undefined) return "\u0000null";
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

const codePointOrder = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** Digest of a table's primary keys, independent of the order the database returned them in. */
export async function tableKeyDigest(keys: ReadonlyArray<ReadonlyArray<unknown>>) {
  const lines = keys.map((key) => JSON.stringify(key.map(keyText))).sort(codePointOrder);
  return sha256Hex(`${lines.length}\n${lines.join("\n")}`);
}

const MONEY_FIELD = /^(total|subtotal|tax|amount|paid|paidAmount|change|received)$/;
const MONEY_SUFFIX = /(Minor|Amount|Total)$/;

/** A money value in minor units. Fields ending in Minor already are; others carry two decimals. */
export function minorUnits(field: string, value: number): bigint | null {
  if (!Number.isFinite(value)) return null;
  if (field.endsWith("Minor")) return Number.isInteger(value) ? BigInt(value) : null;
  return BigInt(Math.round(value * 100));
}

/** Money totals per record type and top-level field. Non-numeric values are ignored. */
export function financialTotals(rows: ReadonlyArray<WorkingSetRow>) {
  const totals = new Map<string, bigint>();
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
    for (const [field, value] of Object.entries(payload as Record<string, unknown>)) {
      if (typeof value !== "number") continue;
      if (!MONEY_FIELD.test(field) && !MONEY_SUFFIX.test(field)) continue;
      const minor = minorUnits(field, value);
      if (minor === null) continue;
      const key = `${row.entity_type}.${field}`;
      totals.set(key, (totals.get(key) ?? 0n) + minor);
    }
  }
  return Object.fromEntries(
    [...totals.entries()]
      .sort(([left], [right]) => codePointOrder(left, right))
      .map(([key, value]) => [key, value.toString()]),
  );
}

export async function workingSetVerification(
  rows: ReadonlyArray<WorkingSetRow>,
): Promise<WorkingSetVerification> {
  const lines = rows
    .map((row) => `${row.entity_type}|${row.entity_id}|${Number(row.version)}|${row.payload_json}`)
    .sort(codePointOrder);
  return {
    count: rows.length,
    digest: await sha256Hex(`${lines.length}\n${lines.join("\n")}`),
    totals: financialTotals(rows),
  };
}

export type VerificationMismatch = {
  area: "SCOPE" | "TABLE_COUNT" | "TABLE_KEYS" | "WORKING_SET" | "FINANCIAL_TOTAL" | "SCHEMA";
  name: string;
  cloud: string;
  local: string;
};

/** Every difference between the cloud's evidence and the hub's. Empty means identical. */
export function compareMigrationVerifications(
  cloud: MigrationVerification,
  local: MigrationVerification,
): VerificationMismatch[] {
  const mismatches: VerificationMismatch[] = [];
  const scope = (value: MigrationVerification) =>
    `${value.tenantId}/${value.branchId}@${value.asOf}`;
  if (scope(cloud) !== scope(local))
    mismatches.push({ area: "SCOPE", name: "scope", cloud: scope(cloud), local: scope(local) });
  if (cloud.schemaVersion !== local.schemaVersion)
    mismatches.push({
      area: "SCHEMA",
      name: "schemaVersion",
      cloud: String(cloud.schemaVersion),
      local: String(local.schemaVersion),
    });
  const localTables = new Map(local.tables.map((table) => [table.name, table]));
  const names = new Set([...cloud.tables.map((t) => t.name), ...local.tables.map((t) => t.name)]);
  for (const name of [...names].sort(codePointOrder)) {
    const c = cloud.tables.find((table) => table.name === name);
    const l = localTables.get(name);
    if (!c || !l || c.rowCount !== l.rowCount) {
      mismatches.push({
        area: "TABLE_COUNT",
        name,
        cloud: c ? String(c.rowCount) : "ABSENT",
        local: l ? String(l.rowCount) : "ABSENT",
      });
      continue;
    }
    if (c.keyDigest !== l.keyDigest)
      mismatches.push({ area: "TABLE_KEYS", name, cloud: c.keyDigest, local: l.keyDigest });
  }
  if (
    cloud.workingSet.count !== local.workingSet.count ||
    cloud.workingSet.digest !== local.workingSet.digest
  )
    mismatches.push({
      area: "WORKING_SET",
      name: "records",
      cloud: `${cloud.workingSet.count}:${cloud.workingSet.digest}`,
      local: `${local.workingSet.count}:${local.workingSet.digest}`,
    });
  const fields = new Set([
    ...Object.keys(cloud.workingSet.totals),
    ...Object.keys(local.workingSet.totals),
  ]);
  for (const field of [...fields].sort(codePointOrder)) {
    const c = cloud.workingSet.totals[field] ?? "0";
    const l = local.workingSet.totals[field] ?? "0";
    if (c !== l) mismatches.push({ area: "FINANCIAL_TOTAL", name: field, cloud: c, local: l });
  }
  return mismatches;
}
