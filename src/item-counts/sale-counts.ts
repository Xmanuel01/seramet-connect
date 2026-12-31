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

type SoldChange = {
  orderId: string;
  branchId: string;
  menuItemId: string;
  quantity: number;
  /** How many of the item the order still has. */
  remaining: number;
};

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
        changes.push({
          orderId: order.id,
          branchId: order.branchId,
          menuItemId,
          quantity,
          remaining: is.get(menuItemId) ?? 0,
        });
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

type HistoryRow = {
  count_id: string;
  order_id: string;
  menu_item_id: string;
  quantity_change: number;
  units_per_sale: number | null;
  name: string;
  warn_below: number;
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
  const returns = changes.filter((change) => change.quantity < 0);
  const history = returns.length
    ? await db
        .prepare(
          `SELECT m.count_id,m.order_id,m.menu_item_id,m.quantity_change,m.units_per_sale,
                  c.name,${warnBelowSql} AS warn_below
           FROM item_count_movements m
           JOIN item_counts c ON c.tenant_id=m.tenant_id AND c.id=m.count_id AND c.active=1
           LEFT JOIN item_count_settings s ON s.tenant_id=c.tenant_id AND s.branch_id=c.branch_id
           WHERE m.tenant_id=? AND m.menu_item_id IS NOT NULL
             AND m.order_id IN (SELECT value FROM json_each(CAST(? AS TEXT)))
           ORDER BY m.created_at`,
        )
        .bind(tenantId, JSON.stringify([...new Set(returns.map((change) => change.orderId))]))
        .all<HistoryRow>()
    : undefined;
  if (!links.results?.length && !history?.results?.length) return [];

  type Move = { orderId: string; menuItemId: string; unitsPerSale: number; units: number };
  type Taken = {
    name: string;
    warnBelow: number;
    link?: LinkRow;
    items: Set<string>;
    moves: Move[];
  };
  const taken = new Map<string, Taken>();
  const entryOf = (countId: string, name: string, warnBelow: number) => {
    const entry = taken.get(countId) ?? { name, warnBelow, items: new Set<string>(), moves: [] };
    taken.set(countId, entry);
    return entry;
  };

  // Gives back exactly what the sale took, whatever the count is linked to by now. An order from
  // before the count took nothing, so it gives nothing back.
  type Returned = { quantity: number; units: Map<string, { units: number; unitsPerSale: number }> };
  const returned = new Map<string, Returned>();
  for (const change of returns) {
    const quantity = -change.quantity;
    const pool = returned.get(change.menuItemId) ?? { quantity: 0, units: new Map() };
    pool.quantity += quantity;
    returned.set(change.menuItemId, pool);
    const net = new Map<string, { units: number; unitsPerSale: number; row: HistoryRow }>();
    for (const row of history?.results ?? []) {
      if (row.order_id !== change.orderId || row.menu_item_id !== change.menuItemId) continue;
      net.set(row.count_id, {
        units: (net.get(row.count_id)?.units ?? 0) - Number(row.quantity_change),
        unitsPerSale: Number(row.units_per_sale ?? 1),
        row,
      });
    }
    for (const [countId, { units: held, unitsPerSale, row }] of net) {
      const units = change.remaining ? Math.min(held, quantity * unitsPerSale) : held;
      if (units <= 0) continue;
      entryOf(countId, row.name, Number(row.warn_below)).moves.push({
        orderId: change.orderId,
        menuItemId: change.menuItemId,
        unitsPerSale,
        units: -units,
      });
      const before = pool.units.get(countId)?.units ?? 0;
      pool.units.set(countId, { units: before + units, unitsPerSale });
    }
  }

  for (const change of changes) {
    if (change.quantity <= 0) continue;
    // Items that only moved from another order take what that order just gave back.
    const pool = returned.get(change.menuItemId);
    const moved = Math.min(change.quantity, pool?.quantity ?? 0);
    if (pool && moved) {
      for (const [countId, held] of pool.units) {
        const units =
          moved === pool.quantity ? held.units : Math.min(held.units, moved * held.unitsPerSale);
        held.units -= units;
        const entry = taken.get(countId);
        if (units && entry)
          entry.moves.push({
            orderId: change.orderId,
            menuItemId: change.menuItemId,
            unitsPerSale: held.unitsPerSale,
            units,
          });
      }
      pool.quantity -= moved;
    }
    const sold = change.quantity - moved;
    if (!sold) continue;
    for (const link of links.results ?? []) {
      if (link.menu_item_id !== change.menuItemId || link.branch_id !== change.branchId) continue;
      const entry = entryOf(link.count_id, link.name, Number(link.warn_below));
      entry.link = link;
      entry.items.add(link.item_name ?? link.name);
      const unitsPerSale = Number(link.units_per_sale);
      const same = entry.moves.find(
        (move) =>
          move.units > 0 &&
          move.orderId === change.orderId &&
          move.menuItemId === change.menuItemId,
      );
      if (same) Object.assign(same, { units: same.units + sold * unitsPerSale, unitsPerSale });
      else
        entry.moves.push({
          orderId: change.orderId,
          menuItemId: change.menuItemId,
          unitsPerSale,
          units: sold * unitsPerSale,
        });
    }
  }

  const statements: D1PreparedStatement[] = [];
  for (const [countId, { name, warnBelow, link, items, moves }] of [...taken].sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    const total = moves.reduce((sum, move) => sum + move.units, 0);
    const limited = input.enforce && link !== undefined && Number(link.stop_at_zero) === 1;
    if (limited && total > 0) {
      const left = Math.max(0, Number(link.quantity));
      if (total > left)
        throw new ServerOperationError(
          "VALIDATION_FAILED",
          400,
          left === 0
            ? `${[...items].join(" and ")} is sold out. Remove it to continue.`
            : `Only ${left} left of ${name}, and this order needs ${total}. Change the quantity to continue.`,
        );
    }
    // What comes back is added first, so the number after the last one is the final one.
    const ordered = [...moves].sort((a, b) => a.units - b.units);
    ordered.forEach((move, index) => {
      // The number was read before this transaction. If the kitchen lowered it since, the last
      // movement has no value, the column refuses it, and the whole sale is undone: the till is
      // told the order changed and tries again with the new number.
      const guard = limited && total > 0 && index === ordered.length - 1;
      statements.push(
        updateCountStatement(db, {
          tenantId,
          countId,
          change: -move.units,
          warnBelow,
          stamp: input.stamp,
        }),
        db
          .prepare(
            `INSERT INTO item_count_movements
              (tenant_id,id,count_id,reason,quantity_change,quantity_after,order_id,menu_item_id,
               units_per_sale,actor_id,actor_name,idempotency_key,created_at)
             SELECT tenant_id,?,id,?,
                    ${guard ? "CASE WHEN quantity>=0 THEN CAST(? AS INTEGER) ELSE NULL END" : "?"},
                    quantity,?,?,?,?,?,?,? FROM item_counts
             WHERE tenant_id=? AND id=?`,
          )
          .bind(
            crypto.randomUUID(),
            move.units > 0 ? "SALE" : "SALE_RETURNED",
            -move.units,
            move.orderId,
            move.menuItemId,
            move.unitsPerSale,
            input.actor.id,
            input.actor.name,
            `${input.idempotencyKey}:${move.orderId}:${move.menuItemId}`,
            input.stamp,
            tenantId,
            countId,
          ),
      );
    });
  }
  return statements;
}
