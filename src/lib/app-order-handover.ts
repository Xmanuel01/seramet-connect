import type { TransactionState } from "@/lib/transaction-engine";

/**
 * A delivery-app order is finished once its rider takes the food: the app owes the money, so
 * no till payment closes it. True while that handover has not been recorded yet.
 */
export function awaitingRiderHandover(order: TransactionState["orders"][number]) {
  return (
    Boolean(order.externalSource) &&
    order.paymentStatus === "PROVIDER_RECEIVABLE" &&
    ["SENT_TO_KITCHEN", "IN_PROGRESS", "READY"].includes(order.status)
  );
}
