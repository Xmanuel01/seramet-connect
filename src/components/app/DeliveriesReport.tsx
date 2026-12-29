import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Btn, Metric, Panel, PanelHead, TD, TH } from "@/components/app/ui";
import { deliveryRows, deliveryTotals } from "@/delivery/delivery-list";
import { useBusinessToday } from "@/hooks/use-business-today";
import { useAppContext } from "@/lib/app-context";
import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { formatMoney } from "@/lib/currency";
import { orderBusinessDate } from "@/lib/orders-interface";
import type { TransactionState } from "@/lib/transaction-engine";
import { majorFromMinor } from "@/payments/money";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

/** Deliveries by source for a period: the same orders and totals as the Deliveries page. */
export function DeliveriesReport({ orders }: { orders: TransactionState["orders"] }) {
  const {
    activeTenantId,
    branchId,
    branchRecords,
    currency,
    hasPermission,
    matchesBranch,
    timeZone,
  } = useAppContext();
  const today = useBusinessToday(
    branchRecords.find((branch) => branch.id === branchId)?.metadata["businessDayCutoffMinutes"],
    timeZone,
  );
  const [dates, setDates] = useState<{ from: string; to: string } | null>(null);
  const range = dates ?? { from: today, to: today };
  const rows = deliveryRows(
    orders.filter((order) => {
      if (!matchesBranch(order.branchId ?? order.branch)) return false;
      const branch = branchRecords.find((item) => item.id === order.branchId);
      const date = orderBusinessDate(
        order,
        branch?.timezone ?? timeZone,
        branchCutoffMinutes(branch),
      );
      return (!range.from || date >= range.from) && (!range.to || date <= range.to);
    }),
    getConfigurationRepository().listOrderChannels(activeTenantId, false),
    currency,
  );
  const totals = deliveryTotals(rows);
  const money = (minor: number) => formatMoney(majorFromMinor(minor, currency), currency);
  return (
    <Panel>
      <PanelHead
        title="Deliveries"
        right={
          hasPermission(permissions.deliveryDispatch) ? (
            <Link to="/delivery" className="text-[12px] font-semibold text-primary">
              See every delivery
            </Link>
          ) : undefined
        }
      />
      <div className="flex flex-wrap items-end gap-2 border-b border-border px-4 py-3">
        {(["from", "to"] as const).map((field) => (
          <label key={field} className="grid gap-1 text-xs">
            {field === "from" ? "Deliveries from" : "Deliveries to"}
            <input
              type="date"
              value={range[field]}
              onChange={(event) => setDates({ ...range, [field]: event.target.value })}
              className="h-9 rounded-md border border-border bg-card px-2"
            />
          </label>
        ))}
        {dates && <Btn onClick={() => setDates(null)}>Today</Btn>}
        {range.from && range.to && range.from > range.to && (
          <span role="alert" className="text-xs">
            From date must not be after to date.
          </span>
        )}
      </div>
      <div className="grid grid-cols-2 gap-3 p-4 md:grid-cols-3">
        <Metric
          label="Deliveries"
          value={totals.count}
          {...(totals.leftOut
            ? { note: `${totals.leftOut} held, cancelled or refunded, not counted` }
            : {})}
        />
        <Metric label="Total" value={money(totals.totalMinor)} note="delivery fees included" />
        <Metric label="Delivery fees" value={money(totals.feeMinor)} />
      </div>
      <div className="overflow-x-auto">
        <table aria-label="Deliveries by source" className="w-full">
          <thead>
            <tr>
              <TH>Source</TH>
              <TH className="text-right">Orders</TH>
              <TH className="text-right">Fees</TH>
              <TH className="text-right">Total</TH>
            </tr>
          </thead>
          <tbody>
            {totals.sources.map((row) => (
              <tr key={row.source}>
                <TD className="font-semibold">{row.source}</TD>
                <TD className="num text-right">{row.count}</TD>
                <TD className="num text-right">{money(row.feeMinor)}</TD>
                <TD className="num text-right font-semibold">{money(row.totalMinor)}</TD>
              </tr>
            ))}
            {!totals.count && (
              <tr>
                <TD colSpan={4} className="text-muted-foreground">
                  No deliveries in this period.
                </TD>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}
