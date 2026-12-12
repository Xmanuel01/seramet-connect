import type { TransactionOrder } from "@/lib/transaction-engine";
export function pendingGuestReview(order: TransactionOrder) {
  return (
    !["CANCELLED", "REFUNDED"].includes(order.status) &&
    !!order.guestContext &&
    !order.guestContext.reviewedAt &&
    (order.guestContext.acceptancePolicy === "CASHIER_REVIEW" ||
      order.guestContext.acceptancePolicy === "WAITER_REVIEW")
  );
}
