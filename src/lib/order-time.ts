import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { businessDateForTimestamp } from "@/lib/business-date";
import type { ServerActor } from "@/lib/seramet-auth";
import type { TransactionOrder, TransactionState } from "@/lib/transaction-engine";
import { branchLocalTimeToIso } from "@/orders/scheduled-orders";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

type Timed = Pick<TransactionOrder, "createdAt" | "orderedAt">;

/**
 * When the customer ordered. `createdAt` stays the moment the order was entered, so an order
 * entered late always shows both.
 */
export const orderedAtOf = (order: Timed) => order.orderedAt ?? order.createdAt;

/**
 * Nobody cooks and hands over a meal this fast, so the till asks when the customer ordered. It is
 * only a question: answering "just now" changes nothing.
 */
export const QUICK_HANDOVER_MS = 2 * 60_000;

export function handedOverTooSoon(order: Timed, at = Date.now()) {
  if (order.orderedAt) return false;
  const since = at - Date.parse(order.createdAt);
  return since >= 0 && since < QUICK_HANDOVER_MS;
}

/**
 * The moment meant by a clock time typed at the till: its latest occurrence up to now, in the
 * branch's time zone, so 23:50 typed just after midnight is last night.
 */
export function clockTimeBefore(clock: string, timeZone: string, now = new Date()) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)) throw new Error("Enter the time they ordered");
  const today = businessDateForTimestamp(now, timeZone);
  const at = (date: string) => branchLocalTimeToIso(`${date}T${clock}`, timeZone);
  const sameDay = at(today);
  if (Date.parse(sameDay) <= now.getTime()) return sameDay;
  return at(businessDateForTimestamp(new Date(Date.parse(sameDay) - 24 * 60 * 60_000), timeZone));
}

/**
 * Records when the customer really ordered. Money, bill and business day stay as they are, so
 * the time must fall on the order's own business day, which must still be open.
 */
export function setOrderTime(
  state: TransactionState,
  input: { orderId: string; orderedAt: unknown },
  actor: ServerActor,
) {
  if (!actor.permissions.includes(permissions.ordersUpdate))
    throw new Error("Order permission is required to change an order's time");
  const found = state.orders.find(
    (order) =>
      order.id === input.orderId &&
      order.tenantId === actor.tenantId &&
      order.branchId === actor.branchId,
  );
  if (!found) throw new Error(`Order ${input.orderId} was not found`);
  if (found.status === "CANCELLED") throw new Error("A cancelled order's time can't be changed");
  const time = typeof input.orderedAt === "string" ? Date.parse(input.orderedAt) : Number.NaN;
  if (!Number.isFinite(time)) throw new Error("Enter the time they ordered");
  if (time > Date.parse(found.createdAt))
    throw new Error("The customer can't have ordered after the order was entered");
  const orderedAt = new Date(time).toISOString();
  const configuration = getConfigurationRepository();
  const branch = configuration.getBranch(actor.tenantId, found.branchId!);
  const dayOf = (timestamp: string) =>
    businessDateForTimestamp(
      timestamp,
      branch.timezone ?? configuration.getTenant(actor.tenantId).timezone,
      branchCutoffMinutes(branch),
    );
  const day = found.businessDate ?? dayOf(found.createdAt);
  if (dayOf(orderedAt) !== day)
    throw new Error("Enter a time earlier the same day, before the order was entered");
  if (
    state.paymentOperations?.dayCloses.some(
      (close) =>
        close.branchId === found.branchId &&
        close.businessDate === day &&
        close.status === "CLOSED",
    )
  )
    throw new Error("That day is closed, so the order's time can't be changed");
  const before = orderedAtOf(found);
  if (before === orderedAt) return state;
  const next = structuredClone(state);
  const order = next.orders.find((row) => row.id === found.id)!;
  order.orderedAt = orderedAt;
  order.updatedAt = new Date().toISOString();
  next.auditEvents.unshift({
    id: crypto.randomUUID(),
    tenantId: actor.tenantId,
    branchId: found.branchId!,
    time: order.updatedAt,
    actor: actor.name,
    role: actor.role,
    branch: found.branch,
    module: "Orders",
    action: "Set when the customer ordered",
    record: found.id,
    before,
    after: `${orderedAt}; entered ${found.createdAt}`,
  });
  return next;
}
