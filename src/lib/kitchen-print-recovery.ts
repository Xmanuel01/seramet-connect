import type {
  KitchenPrintObligation,
  OrderStatus,
  TransactionOrder,
} from "@/lib/transaction-engine";

/**
 * Once an order is ready, served or closed out, its food was clearly made or the order is over,
 * so an unconfirmed ticket no longer needs action. Billing and payment don't count: QR, delivery
 * and app orders are often paid before the kitchen cooks them (KI-521-RECOVERY-PAID-HIDDEN).
 */
const PAST_KITCHEN: ReadonlySet<OrderStatus> = new Set([
  "READY",
  "SERVED",
  "CANCELLED",
  "REFUNDED",
]);

type FulfillmentOrder = Pick<TransactionOrder, "id" | "status" | "businessDate"> &
  Partial<Pick<TransactionOrder, "lines">>;
type FulfillmentTicket = Partial<
  Pick<KitchenPrintObligation, "orderId" | "lines" | "kind" | "createdAt">
>;

const PREPARED = new Set(["READY", "SERVED", "CANCELLED"]);

/**
 * Financial order status is not fulfillment evidence: a paid order can have
 * both completed and unprepared stations. Match the immutable ticket's line
 * IDs to current production, not the order's status or another station.
 * Mixed or missing lines remain visible for human reconciliation rather than
 * replaying the original full slip and potentially cooking an item twice.
 */
export function kitchenPrintFulfillment(
  ticket: FulfillmentTicket,
  order: FulfillmentOrder | undefined,
): "OPEN" | "FULFILLED" | "PARTIAL" | "UNKNOWN" {
  if (!order || (ticket.orderId && order.id !== ticket.orderId)) return "UNKNOWN";
  if (PAST_KITCHEN.has(order.status)) return "FULFILLED";
  if (!ticket.lines?.length || !order.lines?.length) return "UNKNOWN";
  const lines = new Map(order.lines.map((line) => [line.id, line]));
  let completed = 0;
  let unmatched = 0;
  for (const original of ticket.lines) {
    const current = lines.get(original.id);
    if (!current) {
      unmatched++;
      continue;
    }
    if (!PREPARED.has(current.productionStatus ?? "NEW")) continue;
    // A ready/served timestamp predating this addition is evidence about the
    // original quantity, not this newly dispatched quantity.
    const completedAt =
      current.productionStatus === "SERVED"
        ? (current.productionServedAt ?? current.productionReadyAt)
        : current.productionReadyAt;
    if (ticket.kind === "ADDITION" && current.productionStatus !== "CANCELLED") {
      if (!completedAt || !ticket.createdAt) {
        unmatched++;
        continue;
      }
      if (Date.parse(completedAt) < Date.parse(ticket.createdAt)) continue;
    }
    completed++;
  }
  if (completed === ticket.lines.length) return "FULFILLED";
  if (completed || unmatched) return "PARTIAL";
  return "OPEN";
}

export function kitchenPrintAutoEligible(
  ticket: FulfillmentTicket,
  order: FulfillmentOrder | undefined,
): boolean {
  return kitchenPrintFulfillment(ticket, order) === "OPEN";
}

type RecoveryContext = {
  /** The branch's orders, to retire tickets whose order has moved on. */
  orders?: readonly FulfillmentOrder[];
  /** Today's business date; tickets for orders from an earlier day are retired. */
  today?: string;
};

/**
 * Kitchen tickets still worth a manager's attention: not confirmed by the bridge, not
 * deliberately bypassed, and for an order that is still open today. Tickets for orders
 * that moved on, or from a previous business day, retire on their own.
 */
export function kitchenPrintRecoveryItems<
  T extends Pick<KitchenPrintObligation, "branchId" | "status"> & FulfillmentTicket,
>(obligations: readonly T[], branchId: string, context: RecoveryContext = {}): T[] {
  const orders = new Map((context.orders ?? []).map((order) => [order.id, order]));
  return obligations.filter((item) => {
    if (item.branchId !== branchId) return false;
    if (item.status === "BRIDGE_ACCEPTED") return false;
    // Bypassed tickets were deliberately never printed; nothing to recover.
    if (item.status === "BYPASSED") return false;
    const order = item.orderId ? orders.get(item.orderId) : undefined;
    if (kitchenPrintFulfillment(item, order) === "FULFILLED") return false;
    if (order?.businessDate && context.today && order.businessDate < context.today) return false;
    return true;
  });
}
