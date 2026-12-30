import { Search } from "lucide-react";
import type { ReactNode } from "react";
import { plainStatus } from "@/lib/plain-status";
import type { TransactionOrder } from "@/lib/transaction-engine";
import {
  activeOrderFilters,
  initialOrderFilters,
  type OrderFilters,
} from "@/lib/order-list-filters";
import { Btn } from "@/components/app/ui";
import { FilterSheet, filterFieldClass, filterLabelClass } from "@/components/app/page-parts";

/** Search in view, everything else behind Filters. */
export function OrderListFilters({
  filters,
  onChange,
  orders,
  today,
  extra,
}: {
  filters: OrderFilters;
  onChange: (filters: OrderFilters) => void;
  orders: TransactionOrder[];
  today: string;
  extra?: ReactNode;
}) {
  const options = (values: string[]) => [...new Set(values)].filter(Boolean).sort();
  const select = (
    key: "employee" | "channel" | "status" | "payment",
    label: string,
    values: string[],
  ) => (
    <label className={filterLabelClass}>
      {label}
      <select
        aria-label={label}
        className={filterFieldClass}
        value={filters[key]}
        onChange={(event) => onChange({ ...filters, [key]: event.target.value })}
      >
        <option value="">All</option>
        {options(values).map((value) => (
          <option key={value} value={value}>
            {plainStatus(value)}
          </option>
        ))}
      </select>
    </label>
  );
  const active = activeOrderFilters(filters, today);
  const reversed = Boolean(filters.from && filters.to && filters.from > filters.to);
  return (
    <div className="grid gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <label className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-card px-3 focus-within:ring-2 focus-within:ring-ring md:h-9">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <input
            type="search"
            aria-label="Search orders"
            className="w-full min-w-0 bg-transparent text-[13px] outline-none"
            placeholder="Name, phone or number"
            value={filters.search}
            onChange={(event) => onChange({ ...filters, search: event.target.value })}
          />
        </label>
        <FilterSheet active={active} doneLabel="Show orders" extra={extra}>
          <label className={filterLabelClass}>
            From date
            <input
              type="date"
              className={filterFieldClass}
              value={filters.from}
              onChange={(event) => onChange({ ...filters, from: event.target.value })}
            />
          </label>
          <label className={filterLabelClass}>
            To date
            <input
              type="date"
              className={filterFieldClass}
              value={filters.to}
              onChange={(event) => onChange({ ...filters, to: event.target.value })}
            />
          </label>
          {select(
            "channel",
            "Channel",
            orders.map((order) => order.channel),
          )}
          {select(
            "employee",
            "Employee",
            orders.map((order) => order.cashier),
          )}
          {select(
            "status",
            "Order status",
            orders.map((order) => order.status),
          )}
          {select(
            "payment",
            "Payment status",
            orders.map((order) => order.paymentStatus),
          )}
          {reversed && (
            <p role="alert" className="col-span-2 text-[12px] text-danger">
              From date must not be after to date.
            </p>
          )}
          <Btn
            className="col-span-2"
            disabled={!active}
            onClick={() => onChange({ ...initialOrderFilters(today), search: filters.search })}
          >
            Clear filters
          </Btn>
        </FilterSheet>
      </div>
      {/* A list narrowed by a filter out of sight always says so. */}
      {(active > 0 || reversed) && (
        <p className="text-[12px] text-muted-foreground" role={reversed ? "alert" : "status"}>
          {reversed
            ? "From date must not be after to date."
            : filters.from === today && filters.to === today
              ? "Today, filtered."
              : filters.from || filters.to
                ? `${filters.from || "The start"} to ${filters.to || "now"}.`
                : "All dates."}{" "}
          <button
            type="button"
            className="font-semibold text-primary underline-offset-2 hover:underline"
            onClick={() => onChange({ ...initialOrderFilters(today), search: filters.search })}
          >
            Clear filters
          </button>
        </p>
      )}
    </div>
  );
}
