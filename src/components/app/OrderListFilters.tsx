import { plainStatus } from "@/lib/plain-status";
import type { TransactionOrder } from "@/lib/transaction-engine";
import { initialOrderFilters, type OrderFilters } from "@/lib/order-list-filters";

const fieldClass =
  "h-9 min-w-0 rounded-md border border-border bg-card px-2 text-[12px] text-foreground";

export function OrderListFilters({
  filters,
  onChange,
  orders,
  today,
  branchLabel,
}: {
  filters: OrderFilters;
  onChange: (filters: OrderFilters) => void;
  orders: TransactionOrder[];
  today: string;
  branchLabel: string;
}) {
  const options = (values: string[]) => [...new Set(values)].filter(Boolean).sort();
  const select = (
    key: "employee" | "channel" | "status" | "payment",
    label: string,
    values: string[],
  ) => (
    <label className="grid min-w-0 gap-1 text-[11px] font-medium text-muted-foreground">
      {label}
      <select
        aria-label={label}
        className={fieldClass}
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
  return (
    <div className="space-y-2 border-b border-border px-4 py-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-[11px] font-medium text-muted-foreground">
          From date
          <input
            type="date"
            className={fieldClass}
            value={filters.from}
            onChange={(event) => onChange({ ...filters, from: event.target.value })}
          />
        </label>
        <label className="grid gap-1 text-[11px] font-medium text-muted-foreground">
          To date
          <input
            type="date"
            className={fieldClass}
            value={filters.to}
            onChange={(event) => onChange({ ...filters, to: event.target.value })}
          />
        </label>
        {select(
          "employee",
          "Employee",
          orders.map((order) => order.cashier),
        )}
        {select(
          "channel",
          "Channel",
          orders.map((order) => order.channel),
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
        {/* On a phone the search box takes its own full-width row, so it can't push the
            filter row past the screen edge; from tablet width it shares the row again. */}
        <label className="grid min-w-32 flex-1 basis-full gap-1 text-[11px] font-medium text-muted-foreground sm:basis-0">
          Search orders
          <input
            type="search"
            className={`${fieldClass} w-full`}
            placeholder="Order, customer, phone, table"
            value={filters.search}
            onChange={(event) => onChange({ ...filters, search: event.target.value })}
          />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
        <span>Scope: {branchLabel}</span>
        <button
          type="button"
          className="font-semibold text-primary"
          onClick={() => onChange(initialOrderFilters(today))}
        >
          Today
        </button>
        <button
          type="button"
          className="font-semibold text-primary"
          onClick={() => onChange(initialOrderFilters(today))}
        >
          Clear all
        </button>
        {filters.from && filters.to && filters.from > filters.to && (
          <span role="alert">From date must not be after to date.</span>
        )}
      </div>
    </div>
  );
}
