import { GuestDomainError } from "@/guest/types";
import type { D1Database } from "@/server/database/d1";
import type { TransactionGuard } from "@/lib/seramet-repository";

type Row = Record<string, unknown>;
/** Snapshot actual pricing inputs; the same predicates are checked inside the atomic commit. */
export async function pricingGuards(
  db: D1Database,
  tenantId: string,
  branchId: string,
  itemIds: string[],
) {
  const guards: TransactionGuard[] = [];
  const snapshots: unknown[] = [];
  const capture = async (table: string, where: string, bindings: unknown[]) => {
    const rows =
      (
        await db
          .prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY id`)
          .bind(...bindings)
          .all<Row>()
      ).results ?? [];
    snapshots.push([table, rows]);
    const rowPredicates: string[] = [];
    const values: unknown[] = [];
    for (const row of rows) {
      const predicates: string[] = [];
      for (const [column, value] of Object.entries(row)) {
        if (!/^[a-z_][a-z0-9_]*$/.test(column)) throw new Error("Invalid pricing snapshot column");
        if (value === null) predicates.push(`${column} IS NULL`);
        else {
          predicates.push(`${column}=?`);
          values.push(value);
        }
      }
      rowPredicates.push(`(${predicates.join(" AND ")})`);
    }
    guards.push({
      predicate: `(SELECT COUNT(*) FROM ${table} WHERE ${where})=? AND (SELECT COUNT(*) FROM ${table} WHERE ${where} AND (${rowPredicates.join(" OR ") || "0=1"}))=?`,
      bindings: [...bindings, rows.length, ...bindings, ...values, rows.length],
    });
    return rows;
  };
  const ids = [...new Set(itemIds)].sort();
  const menu = await capture(
    "menu_catalog_items",
    `tenant_id=? AND id IN (${ids.map(() => "?").join(",")})`,
    [tenantId, ...ids],
  );
  // A menu item may be globally enabled or explicitly assigned to branches.
  const branchRows =
    (
      await db
        .prepare(
          `SELECT * FROM menu_item_branch_settings WHERE tenant_id=? AND menu_item_id IN (${ids.map(() => "?").join(",")}) ORDER BY branch_id,menu_item_id`,
        )
        .bind(tenantId, ...ids)
        .all<Row>()
    ).results ?? [];
  snapshots.push(["menu_item_branch_settings", branchRows]);
  const branchValues: unknown[] = [];
  const branchPredicates = branchRows.map(
    (row) =>
      `(${Object.entries(row)
        .map(([column, value]) => {
          if (value === null) return `${column} IS NULL`;
          branchValues.push(value);
          return `${column}=?`;
        })
        .join(" AND ")})`,
  );
  const branchWhere = `tenant_id=? AND menu_item_id IN (${ids.map(() => "?").join(",")})`;
  guards.push({
    predicate: `(SELECT COUNT(*) FROM menu_item_branch_settings WHERE ${branchWhere})=? AND (SELECT COUNT(*) FROM menu_item_branch_settings WHERE ${branchWhere} AND (${branchPredicates.join(" OR ") || "0=1"}))=?`,
    bindings: [
      tenantId,
      ...ids,
      branchRows.length,
      tenantId,
      ...ids,
      ...branchValues,
      branchRows.length,
    ],
  });
  await capture("public_branch_profiles", "tenant_id=? AND branch_id=?", [tenantId, branchId]);
  await capture("branches", "tenant_id=? AND id=?", [tenantId, branchId]);
  await capture("tax_service_rules", "tenant_id=? AND (branch_id=? OR branch_id IS NULL)", [
    tenantId,
    branchId,
  ]);
  await capture("delivery_zones", "tenant_id=? AND branch_id=?", [tenantId, branchId]);
  const stations = [
    ...new Set([...menu, ...branchRows].map((row) => row.station_id).filter(Boolean)),
  ];
  if (stations.length)
    await capture("stations", `tenant_id=? AND id IN (${stations.map(() => "?").join(",")})`, [
      tenantId,
      ...stations,
    ]);
  return { guards, fingerprint: JSON.stringify(snapshots) };
}

export async function activeQrGuard(
  db: D1Database,
  tenantId: string,
  branchId: string,
  qrId: string,
): Promise<TransactionGuard> {
  const row = await db
    .prepare(
      "SELECT status,mode,expires_at FROM table_qr_tokens WHERE tenant_id=? AND branch_id=? AND id=?",
    )
    .bind(tenantId, branchId, qrId)
    .first<{ status: string; mode: string; expires_at: string | null }>();
  if (
    !row ||
    row.status !== "ACTIVE" ||
    !["ORDERING_ENABLED", "ORDER_AND_PAY"].includes(row.mode) ||
    (row.expires_at && Date.parse(row.expires_at) <= Date.now())
  )
    throw new GuestDomainError("FORBIDDEN", 403, "Table QR is no longer active");
  return {
    predicate: `EXISTS (SELECT 1 FROM table_qr_tokens WHERE tenant_id=? AND branch_id=? AND id=? AND status='ACTIVE' AND mode IN ('ORDERING_ENABLED','ORDER_AND_PAY') AND ${row.expires_at === null ? "expires_at IS NULL" : "expires_at=?"})`,
    bindings: [tenantId, branchId, qrId, ...(row.expires_at === null ? [] : [row.expires_at])],
  };
}
