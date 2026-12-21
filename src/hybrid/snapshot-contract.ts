import { z } from "zod";

/**
 * Hybrid Phase 3 bootstrap snapshot contract (docs/hybrid/phase-3/SYNC_CLIENT.md).
 *
 * The only cloud data a local installation may download: the configuration its branch needs to
 * trade, the staff allowed to sign in there, and the branch's working set of transaction
 * records. Shared by the cloud snapshot endpoints and the local runtime, so both sides agree on
 * which tables exist, how each is scoped and which columns are never sent. Tables are listed in
 * dependency order (referenced tables first), the order a local installation applies them. Nothing outside this
 * list is served, so another restaurant's or another branch's data cannot be downloaded.
 *
 * Scopes:
 * - `tenant`: rows of the enrolled restaurant (`tenant_id = ?`).
 * - `tenant-row`: the restaurant row itself (`id = ?`).
 * - `branch`: rows of the enrolled branch only (`branch_id = ?`).
 * - `branch-or-tenant`: rows of the enrolled branch plus restaurant-wide rows (`branch_id IS NULL`).
 * - `this-branch`: the enrolled branch row (`id = ?`).
 * - `branch-users`: rows of staff assigned to the enrolled branch.
 */
export type SnapshotScope =
  "tenant" | "tenant-row" | "branch" | "branch-or-tenant" | "this-branch" | "branch-users";

export type SnapshotTable = {
  name: string;
  scope: SnapshotScope;
  /** Primary key columns, used for keyset pagination and local upserts. */
  key: readonly string[];
  /** Column holding the user id, for `branch-users` tables. */
  userColumn?: string;
  /** Columns never sent; the local copy stores NULL (all are nullable). */
  redact?: readonly string[];
  /** Why the local runtime needs the table. */
  purpose: string;
};

export const SNAPSHOT_PROTOCOL_VERSION = 1;

export const snapshotTables: readonly SnapshotTable[] = [
  { name: "tenants", scope: "tenant-row", key: ["id"], purpose: "Restaurant, currency, timezone" },
  { name: "brands", scope: "tenant", key: ["tenant_id", "id"], purpose: "Branch brand" },
  {
    name: "branches",
    scope: "this-branch",
    key: ["tenant_id", "id"],
    purpose: "Business date cutoff and timezone used by every commit",
  },
  {
    name: "warehouses",
    scope: "branch-or-tenant",
    key: ["tenant_id", "id"],
    purpose: "Stock locations",
  },
  {
    name: "inventory_items",
    scope: "tenant",
    key: ["tenant_id", "id"],
    purpose: "Stock items that sale consumption and wastage post against",
  },
  {
    name: "inventory_balances",
    scope: "branch",
    key: ["tenant_id", "branch_id", "warehouse_id", "item_id"],
    purpose: "On-hand quantities in the branch's stock locations",
  },
  { name: "departments", scope: "branch-or-tenant", key: ["tenant_id", "id"], purpose: "Routing" },
  {
    name: "stations",
    scope: "branch",
    key: ["tenant_id", "id"],
    purpose: "Kitchen and bar routing",
  },
  { name: "service_areas", scope: "branch", key: ["tenant_id", "id"], purpose: "Floor plan" },
  { name: "restaurant_tables", scope: "branch", key: ["tenant_id", "id"], purpose: "Tables" },
  { name: "accounts", scope: "branch-or-tenant", key: ["tenant_id", "id"], purpose: "Ledger" },
  {
    name: "setup_account_mappings",
    scope: "branch-or-tenant",
    key: ["tenant_id", "id"],
    purpose: "Invoice ledger posting accounts",
  },
  {
    name: "provider_connections",
    scope: "branch-or-tenant",
    key: ["tenant_id", "id"],
    redact: ["secret_reference"],
    purpose: "Provider names shown on tenders; no secret references",
  },
  { name: "payment_methods", scope: "tenant", key: ["tenant_id", "id"], purpose: "Tenders" },
  { name: "order_channels", scope: "tenant", key: ["tenant_id", "id"], purpose: "Channels" },
  { name: "hardware_devices", scope: "branch", key: ["tenant_id", "id"], purpose: "Printers" },
  { name: "print_routes", scope: "branch", key: ["tenant_id", "id"], purpose: "KOT/BOT routing" },
  {
    name: "document_identities",
    scope: "branch-or-tenant",
    key: ["tenant_id", "id"],
    purpose: "Receipt header",
  },
  {
    name: "document_templates",
    scope: "branch-or-tenant",
    key: ["tenant_id", "id"],
    purpose: "Receipt, invoice, KOT and BOT layouts",
  },
  { name: "roles", scope: "tenant", key: ["tenant_id", "id"], purpose: "Permissions" },
  {
    name: "role_permissions",
    scope: "tenant",
    key: ["tenant_id", "role_id", "permission_code"],
    purpose: "Permissions",
  },
  {
    name: "users",
    scope: "branch-users",
    key: ["tenant_id", "id"],
    userColumn: "id",
    redact: ["email", "normalized_email", "phone"],
    purpose: "Staff who may sign in at this branch; contact details are not sent",
  },
  {
    name: "user_roles",
    scope: "branch-users",
    key: ["tenant_id", "user_id", "role_id"],
    userColumn: "user_id",
    purpose: "Staff roles",
  },
  {
    name: "user_branches",
    scope: "branch-users",
    key: ["tenant_id", "user_id", "branch_id"],
    userColumn: "user_id",
    purpose: "Staff branch assignments",
  },
  {
    name: "employee_pin_credentials",
    scope: "branch-users",
    key: ["tenant_id", "user_id"],
    userColumn: "user_id",
    purpose: "PBKDF2 PIN verifiers for offline sign-in (never a PIN)",
  },
  {
    name: "pos_security_policies",
    scope: "tenant",
    key: ["tenant_id"],
    purpose: "PIN length, lockout and inactivity rules",
  },
  {
    name: "tax_service_rules",
    scope: "branch-or-tenant",
    key: ["tenant_id", "id"],
    purpose: "Tax and service charge rules",
  },
  {
    name: "menu_catalog_items",
    scope: "tenant",
    key: ["tenant_id", "id"],
    purpose: "Menu and prices",
  },
  {
    name: "menu_item_branch_settings",
    scope: "branch",
    key: ["tenant_id", "branch_id", "menu_item_id"],
    purpose: "Branch prices, availability and stations",
  },
];

export const snapshotTableNames = snapshotTables.map((table) => table.name);

export function snapshotTable(name: string) {
  return snapshotTables.find((table) => table.name === name);
}

/** Transaction record types a local installation keeps (the authoritative repository's own). */
export const snapshotRecordPrefixes = ["state:", "payments:"] as const;

export const snapshotLimits = {
  /** Rows per configuration page. */
  maxTablePage: 500,
  /** Transaction records per working-set page. */
  maxRecordPage: 500,
  /** Record keys per by-key fetch (event application). */
  maxRecordRefs: 200,
  /** A page also stops once its serialized rows pass this size. */
  maxPageBytes: 512 * 1024,
} as const;

const identifier = z.string().min(1).max(200);

export const recordRefsSchema = z
  .object({
    refs: z
      .array(
        z
          .object({
            entityType: z
              .string()
              .regex(/^(state|payments):[A-Za-z]{1,80}$/, "Transaction record type"),
            entityId: identifier,
          })
          .strict(),
      )
      .min(1)
      .max(snapshotLimits.maxRecordRefs),
  })
  .strict();

export const snapshotRecordSchema = z
  .object({
    entityType: z.string(),
    entityId: identifier,
    branchId: z.string().nullable(),
    businessDate: z.string().nullable(),
    status: z.string().nullable(),
    payloadJson: z.string(),
    version: z.number().int().nonnegative(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type SnapshotRecord = z.infer<typeof snapshotRecordSchema>;

/** Keyset cursor `entityType|entityId`; table cursors are the JSON array of key values. */
export function encodeRecordCursor(row: { entityType: string; entityId: string }) {
  return `${row.entityType}|${row.entityId}`;
}

export function decodeRecordCursor(value: string | null) {
  if (!value) return null;
  const index = value.indexOf("|");
  if (index <= 0 || index === value.length - 1) return null;
  return { entityType: value.slice(0, index), entityId: value.slice(index + 1) };
}

export function decodeTableCursor(value: string | null, table: SnapshotTable) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === table.key.length &&
      parsed.every((item) => typeof item === "string" || typeof item === "number")
    )
      return parsed as Array<string | number>;
  } catch {
    return null;
  }
  return null;
}

/** Row predicate per scope: SQL fragment and bind values (the same SQL on SQLite and Postgres). */
export function scopePredicate(table: SnapshotTable, tenantId: string, branchId: string) {
  switch (table.scope) {
    case "tenant-row":
      return { sql: "id = ?", values: [tenantId] };
    case "tenant":
      return { sql: "tenant_id = ?", values: [tenantId] };
    case "branch":
      return { sql: "tenant_id = ? AND branch_id = ?", values: [tenantId, branchId] };
    case "branch-or-tenant":
      return {
        sql: "tenant_id = ? AND (branch_id = ? OR branch_id IS NULL)",
        values: [tenantId, branchId],
      };
    case "this-branch":
      return { sql: "tenant_id = ? AND id = ?", values: [tenantId, branchId] };
    case "branch-users":
      return {
        sql: `tenant_id = ? AND ${table.userColumn} IN
          (SELECT ub.user_id FROM user_branches ub WHERE ub.tenant_id = ? AND ub.branch_id = ?)`,
        values: [tenantId, tenantId, branchId],
      };
  }
}

/** Keyset predicate `(k1, k2, ...) > (v1, v2, ...)` written out so both databases accept it. */
export function keysetPredicate(key: readonly string[], after: ReadonlyArray<string | number>) {
  const clauses: string[] = [];
  const values: Array<string | number> = [];
  for (let index = 0; index < key.length; index += 1) {
    const equal = key.slice(0, index).map((column) => `${column} = ?`);
    clauses.push(`(${[...equal, `${key[index]} > ?`].join(" AND ")})`);
    values.push(...after.slice(0, index), after[index]!);
  }
  return { sql: `(${clauses.join(" OR ")})`, values };
}
