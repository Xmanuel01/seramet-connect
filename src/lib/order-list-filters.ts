import type { TransactionOrder } from "@/lib/transaction-engine";
import { orderBusinessDate } from "@/lib/orders-interface";

export type OrderFilters = {
  from: string;
  to: string;
  search: string;
  employee: string;
  channel: string;
  status: string;
  payment: string;
};

export function initialOrderFilters(today: string): OrderFilters {
  return { from: today, to: today, search: "", employee: "", channel: "", status: "", payment: "" };
}

/** How many filters behind the Filters button differ from what the page opens with. */
export function activeOrderFilters(filters: OrderFilters, today: string) {
  return (
    (filters.from === today && filters.to === today ? 0 : 1) +
    [filters.employee, filters.channel, filters.status, filters.payment].filter(Boolean).length
  );
}

/**
 * Still needs something from the restaurant. An order for a delivery app is done once its rider
 * has it: the app owes the money, so no till payment closes it.
 */
export function orderIsOpen(
  order: Pick<TransactionOrder, "status" | "externalSource" | "paymentStatus">,
) {
  if (["PAID", "CANCELLED", "REFUNDED"].includes(order.status)) return false;
  return !(
    order.externalSource &&
    order.status === "SERVED" &&
    ["PROVIDER_RECEIVABLE", "PAID"].includes(order.paymentStatus)
  );
}

export function matchesOrderFilters(
  order: TransactionOrder,
  filters: OrderFilters,
  timeZone: string,
  cutoffMinutes: number,
) {
  const date = orderBusinessDate(order, timeZone, cutoffMinutes);
  const search = filters.search.trim().toLocaleLowerCase();
  return (
    (!filters.from || date >= filters.from) &&
    (!filters.to || date <= filters.to) &&
    (!filters.employee || order.cashier === filters.employee) &&
    (!filters.channel || order.channel === filters.channel) &&
    (!filters.status || order.status === filters.status) &&
    (!filters.payment || order.paymentStatus === filters.payment) &&
    (!search ||
      [
        order.id,
        order.customer,
        order.table,
        order.delivery?.phone,
        order.cashier,
        order.channel,
      ].some((value) => value?.toLocaleLowerCase().includes(search)))
  );
}

export function orderQuantity(order: TransactionOrder) {
  return order.lines
    .filter((line) => line.productionStatus !== "CANCELLED")
    .reduce((total, line) => total + line.quantity, 0);
}
