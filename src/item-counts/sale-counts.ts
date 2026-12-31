import type { TransactionOrder, TransactionState } from "@/lib/transaction-engine";
import type { ServerActor } from "@/lib/seramet-auth";
import type { D1Database, D1PreparedStatement } from "@/server/database/d1";
import { ServerOperationError } from "@/server/errors";

/**
 * Takes sold portions and goods off their counts, in the same database transaction as the sale.
 *
 * Called from the one place every sale is committed, so a live till, an offline till uploading
 * later, a delivery app and a guest's phone all count. An item counts once it is sent to the
 * kitchen or billed; a held order takes nothing. Cancelling an item gives back what that order
 * took, and nothing more.
 */
const NOT_YET_SOLD = new Set(["DRAFT", "HELD", "OPEN"]);

function soldUnits(order: TransactionOrder | undefined) {
  const units = new Map<string, number>();
  if (!order || order.status === "CANCELLED") return units;
  for (const line of order.lines) {
    if (!line.productId || line.productionStatus === "CANCELLED") continue;
    if (!line.sentAt && NOT_YET_SOLD.has(order.status)) continue;
    units.set(line.productId, (units.get(line.productId) ?? 0) + line.quantity);
  }
  return units;
}

type SoldChange = { orderId: string; branchId: string; menuItemId: string; quantity: number };

/** What this commit sells (positive) or gives back (negative), by order and menu item. */
export function soldChanges(before: TransactionState, after: TransactionState): SoldChange[] {
  const previous = new Map(before.orders.map((order) => [order.id, order]));
  const changes: SoldChange[] = [];
  for (const order of after.orders) {
    const known = previous.get(order.id);
    if (known === order || !order.branchId) continue;
    const was = soldUnits(known);
    const is = soldUnits(order);
    for (const menuItemId of new Set([...was.keys(), ...is.keys()])) {
      const quantity = (is.get(menuItemId) ?? 0) - (was.get(menuItemId) ?? 0);
      if (quantity)
        changes.push({ orderId: order.id, branchId: order.branchId, menuItemId, quantity });
    }
  }
  return changes;
}

type LinkRow = {
  count_id: string;
  branch_id: string;
  menu_item_id: string;
  units_per_sale: number;
  name: string;
  item_name: string | null;
  quantity: number;
  warn_below: number;
  stop_at_zero: number;
};

export const warnBelowSql = `COALESCE(c.low_below,
  CASE WHEN c.kind='FOOD' THEN s.food_low_below ELSE s.goods_low_below END, 5)`;

/** Sets the level from the new quantity, and when it changed, so a warning shows once. */
export function updateCountStatement(
  db: D1Database,
  input: {
    tenantId: string;
    countId: string;
    change: number;
    warnBelow: number;
    stamp: string;
  },
) {
  const { change, warnBelow, stamp } = input;
  const level = `CASE WHEN quantity+? <= 0 THEN 'OUT' WHEN quantity+? < ? THEN 'LOW' ELSE 'OK' END`;
  return db
    .prepare(
      `UPDATE item_counts SET
         level_since=CASE WHEN level<>(${level}) THEN ? ELSE level_since END,
         level=${level},
         quantity=quantity+?, version=version+1, updated_at=?
       WHERE tenant_id=? AND id=?`,
    )
    .bind(
      change,
      change,
      warnBelow,
      stamp,
      change,
      change,
      warnBelow,
      change,
      stamp,
      input.tenantId,
      input.countId,
    );
}

export async function saleCountStatements(
  db: D1Database,
  input: {
    before: TransactionState;
    after: TransactionState;
    actor: ServerActor;
    idempotencyKey: string;
    stamp: string;
    /** A live till is refused what is sold out. Anything already sold elsewhere is recorded. */
    enforce: boolean;
  },
): Promise<D1PreparedStatement[]> {
  const changes = soldChanges(input.before, input.after);
  if (!changes.length) return [];
  const { tenantId } = input.actor;
  const links = await db
    .prepare(
      `SELECT i.count_id,c.branch_id,i.menu_item_id,i.units_per_sale,c.name,c.quantity,
              m.name AS item_name,${warnBelowSql} AS warn_below,
              COALESCE(s.stop_at_zero,1) AS stop_at_zero
       FROM item_count_items i
       JOIN item_counts c ON c.tenant_id=i.tenant_id AND c.id=i.count_id AND c.active=1
       LEFT JOIN item_count_settings s ON s.tenant_id=c.tenant_id AND s.branch_id=c.branch_id
       LEFT JOIN menu_catalog_items m ON m.tenant_id=i.tenant_id AND m.id=i.menu_item_id
       WHERE i.tenant_id=? AND i.menu_item_id IN (SELECT value FROM json_each(CAST(? AS TEXT)))`,
    )
    .bind(tenantId, JSON.stringify([...new Set(changes.map((change) => change.menuItemId))]))
    .all<LinkRow>();
  if (!links.results?.length) return [];

  type Taken = { row: LinkRow; byOrder: Map<string, number>; items: Set<string> };
  const taken = new Map<string, Taken>();
  for (const change of changes)
    for (const row of links.results) {
      if (row.menu_item_id !== change.menuItemId || row.branch_id !== change.branchId) continue;
      const entry = taken.get(row.count_id) ?? { row, byOrder: new Map(), items: new Set() };
      const units = change.quantity * Number(row.units_per_sale);
      entry.byOrder.set(change.orderId, (entry.byOrder.get(change.orderId) ?? 0) + units);
      if (units > 0) entry.items.add(row.item_name ?? row.name);
      taken.set(row.count_id, entry);
    }

  // An order made before the count existed took nothing from it, so it gives nothing back.
  const returning = [...taken].flatMap(([, entry]) =>
    [...entry.byOrder].filter(([, units]) => units < 0).map(([orderId]) => orderId),
  );
  const recorded = new Map<string, number>();
  if (returning.length) {
    const rows = await db
      .prepare(
        `SELECT count_id,order_id,SUM(quantity_change) AS net FROM item_count_movements
         WHERE tenant_id=? AND order_id IN (SELECT value FROM json_each(CAST(? AS TEXT)))
         GROUP BY count_id,order_id`,
      )
      .bind(tenantId, JSON.stringify([...new Set(returning)]))
      .all<{ count_id: string; order_id: string; net: number }>();
    for (const row of rows.results ?? [])
      recorded.set(`${row.count_id}:${row.order_id}`, -Number(row.net));
  }

  const statements: D1PreparedStatement[] = [];
  for (const [countId, { row, byOrder, items }] of [...taken].sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    let total = 0;
    for (const [orderId, asked] of byOrder) {
      const units =
        asked < 0
          ? -Math.min(-asked, Math.max(0, recorded.get(`${countId}:${orderId}`) ?? 0))
          : asked;
      if (!units) continue;
      total += units;
      statements.push(
        updateCountStatement(db, {
          tenantId,
          countId,
          change: -units,
          warnBelow: Number(row.warn_below),
          stamp: input.stamp,
        }),
        db
          .prepare(
            `INSERT INTO item_count_movements
              (tenant_id,id,count_id,reason,quantity_change,quantity_after,order_id,actor_id,
               actor_name,idempotency_key,created_at)
             SELECT tenant_id,?,id,?,?,quantity,?,?,?,?,? FROM item_counts
             WHERE tenant_id=? AND id=?`,
          )
          .bind(
            crypto.randomUUID(),
            units > 0 ? "SALE" : "SALE_RETURNED",
            -units,
            orderId,
            input.actor.id,
            input.actor.name,
            `${input.idempotencyKey}:${orderId}`,
            input.stamp,
            tenantId,
            countId,
          ),
      );
    }
    const left = Math.max(0, Number(row.quantity));
    if (input.enforce && Number(row.stop_at_zero) === 1 && total > 0 && total > left)
      throw new ServerOperationError(
        "VALIDATION_FAILED",
        400,
        left === 0
          ? `${[...items].join(" and ")} is sold out. Remove it to continue.`
          : `Only ${left} left of ${row.name}, and this order needs ${total}. Change the quantity to continue.`,
      );
  }
  return statements;
}
