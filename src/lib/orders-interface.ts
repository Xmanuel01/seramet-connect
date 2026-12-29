import { businessDateForTimestamp } from "@/lib/business-date";
import type { BillingRecord, TransactionOrder } from "@/lib/transaction-engine";

/** Respect the restaurant's explicit business date; legacy orders use local event date. */
export function orderBusinessDate(
  order: Pick<TransactionOrder, "businessDate" | "createdAt">,
  timeZone: string,
  businessDayCutoffMinutes = 0,
) {
  return (
    order.businessDate ||
    businessDateForTimestamp(order.createdAt, timeZone, businessDayCutoffMinutes)
  );
}

/**
 * Whether an order falls in the chosen dates. With none chosen it must belong to its own
 * branch's current business day: branches can differ in time zone and closing time.
 */
export function orderInDates(
  order: Pick<TransactionOrder, "businessDate" | "createdAt">,
  dates: { from: string; to: string } | null,
  timeZone: string,
  businessDayCutoffMinutes: number,
  now = new Date(),
) {
  const date = orderBusinessDate(order, timeZone, businessDayCutoffMinutes);
  if (!dates) return date === businessDateForTimestamp(now, timeZone, businessDayCutoffMinutes);
  return (!dates.from || date >= dates.from) && (!dates.to || date <= dates.to);
}

/** Printing a bill never changes order state. Split invoices are deliberately
 * ambiguous: the cashier must choose the exact invoice on the Invoices page.
 */
export function invoiceCandidatesForOrder(
  bills: readonly BillingRecord[],
  order: Pick<TransactionOrder, "id" | "tenantId" | "branchId" | "branch">,
  matchesBranch: (branchIdOrName?: string) => boolean,
) {
  return bills.filter(
    (bill) =>
      bill.orderIds.includes(order.id) &&
      matchesBranch(bill.branchId ?? bill.branch) &&
      (!order.tenantId || bill.tenantId === order.tenantId) &&
      (!order.branchId || (bill.branchId ?? bill.branch) === order.branchId) &&
      !["VOID", "MERGED", "SPLIT", "DRAFT_BILL"].includes(bill.status),
  );
}
