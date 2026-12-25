import type { ServerActor } from "@/lib/seramet-auth";
import type { TransactionState } from "@/lib/transaction-engine";
import { permissions } from "@/platform/permissions";

const finished = new Set(["CANCELLED", "PAID", "REFUNDED"]);

/**
 * Free a table by hand, for when guests have left but an order on it is still open (for
 * example a bill left unpaid or a ticket never closed). Only the table is released: every
 * order, invoice and payment stays exactly as it was, and still has to be settled or voided.
 */
export function clearTable(
  state: TransactionState,
  input: { table: string; reason: string },
  actor: ServerActor,
) {
  if (!actor.permissions.includes(permissions.ordersUpdate))
    throw new Error("Order permission is required to clear a table");
  const table = typeof input.table === "string" ? input.table.trim() : "";
  if (!table) throw new Error("Choose the table to clear");
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < 3) throw new Error("Give a reason for clearing the table");
  if (reason.length > 500) throw new Error("Reason is too long");
  const holding = state.orders.filter(
    (order) =>
      order.tenantId === actor.tenantId &&
      order.branchId === actor.branchId &&
      order.table === table &&
      !order.tableReleasedAt &&
      !finished.has(order.status),
  );
  if (!holding.length) throw new Error(`Table ${table} has no open orders to clear`);
  const next = structuredClone(state);
  const stamp = new Date().toISOString();
  for (const held of holding) {
    const order = next.orders.find((row) => row.id === held.id)!;
    order.tableReleasedAt = stamp;
    order.tableRelease = { by: actor.name, reason };
  }
  next.auditEvents.unshift({
    id: crypto.randomUUID(),
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    time: stamp,
    actor: actor.name,
    role: actor.role,
    branch: holding[0]!.branch,
    module: "Tables",
    action: "Cleared table",
    record: table,
    before: holding.map((order) => `${order.id} ${order.status}`).join(", "),
    after: reason,
  });
  return next;
}
