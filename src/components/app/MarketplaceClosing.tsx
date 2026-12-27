import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { canAccessPath } from "@/platform/module-access-registry";
import { DataTable } from "./Tabs";
import { PanelHead, TD, Status } from "./ui";
import { useAppContext } from "@/lib/app-context";
import { businessDateForTimestamp } from "@/lib/business-date";
import { marketplaceDaySummary } from "@/payments/marketplace-day-summary";
import { majorFromMinor } from "@/payments/money";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { formatMoney } from "@/lib/currency";
import { permissions } from "@/platform/permissions";
import type { useTransactionEngine } from "@/hooks/use-transaction-engine";

export function MarketplaceClosing({
  engine,
  businessDate,
  payoutsOnly = false,
}: {
  engine: ReturnType<typeof useTransactionEngine>;
  businessDate?: string;
  /** The end-of-day report on the same page already lists the day's app orders. */
  payoutsOnly?: boolean;
}) {
  const { activeTenantId, branchId, timeZone, hasPermission, currency, moduleAccess } =
    useAppContext();
  const repository = getConfigurationRepository();
  const branch = repository.getBranch(activeTenantId, branchId);
  const names = new Map(
    repository
      .listMarketplaceNames(activeTenantId, branchId)
      .map((row) => [row.id, row.displayName]),
  );
  const cutoff = branchCutoffMinutes(branch);
  const [selectedDate, setDate] = useState("");
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => setDate(""), [activeTenantId, branchId]);
  const date = businessDate ?? (selectedDate || businessDateForTimestamp(now, timeZone, cutoff));
  const closedDay = engine.state.paymentOperations?.dayCloses.find(
    (day) =>
      day.tenantId === activeTenantId &&
      day.branchId === branchId &&
      day.businessDate === date &&
      day.status === "CLOSED",
  );
  const summary = useMemo(
    () =>
      engine.state.tenantId === activeTenantId
        ? (closedDay?.snapshot?.dailyReport?.marketplace ??
          marketplaceDaySummary(engine.state, {
            tenantId: activeTenantId,
            branchId,
            businessDate: date,
            timeZone,
            cutoffMinutes: cutoff,
            currency,
          }))
        : [],
    [engine.state, activeTenantId, branchId, date, timeZone, cutoff, currency, closedDay],
  );
  const batches = (engine.state.paymentOperations?.settlementBatches ?? []).filter(
    (batch) =>
      batch.tenantId === activeTenantId &&
      batch.branchId === branchId &&
      batch.status !== "REVERSED" &&
      batch.periodStart.slice(0, 10) <= date &&
      batch.periodEnd.slice(0, 10) >= date,
  );
  const money = (minor: number, currency: string) =>
    formatMoney(majorFromMinor(minor, currency), currency);
  return (
    <section>
      <PanelHead
        title={payoutsOnly ? "Delivery-app payouts" : "Delivery apps"}
        info="Settled is what the app has paid out. Still owed covers all days up to this one, including cash still to collect from customers."
        right={
          businessDate === undefined ? (
            <input
              aria-label="Closing date"
              type="date"
              value={date}
              onChange={(event) => setDate(event.target.value)}
              className="h-9 rounded-md border border-border bg-card px-3 text-[13px]"
            />
          ) : undefined
        }
      />
      {payoutsOnly ? null : summary.length ? (
        <div className="overflow-x-auto">
          <DataTable cols={["App", "Orders", "Sales", "Settled", "Fees", "Still owed", "Open"]}>
            {summary.map((row) => (
              <tr key={row.connectionId + row.currency}>
                <TD className="font-semibold">
                  {row.displayName ?? names.get(row.connectionId) ?? row.providerId}
                </TD>
                <TD>{row.received}</TD>
                <TD>{money(row.grossMinor, row.currency)}</TD>
                <TD>{money(row.settledMinor, row.currency)}</TD>
                <TD>{money(row.feesMinor, row.currency)}</TD>
                <TD className="font-semibold">
                  {money(row.carriedOutstandingMinor, row.currency)}
                </TD>
                <TD>{row.openOrderIds.length}</TD>
              </tr>
            ))}
          </DataTable>
        </div>
      ) : (
        <p className="p-4 text-sm text-muted-foreground">No delivery-app orders on this day.</p>
      )}
      {batches.length > 0 && (
        <details className="border-t border-border">
          <summary className="cursor-pointer px-4 py-3 text-[13px] font-semibold">
            Payout statements covering this day ({batches.length})
          </summary>
          <div className="overflow-x-auto">
            <DataTable
              cols={[
                "Marketplace",
                "Period",
                "Sales",
                "Promotions",
                "Refunds",
                "Commission / fees",
                "Restaurant collections",
                "Expected payout",
                "Reported payout",
                "Difference",
                "Bank match",
              ]}
            >
              {batches.map((batch) => (
                <tr key={batch.id}>
                  <TD>{names.get(batch.connectionId) ?? "Delivery app"}</TD>
                  <TD>
                    {batch.periodStart.slice(0, 10)} - {batch.periodEnd.slice(0, 10)}
                  </TD>
                  <TD>{money(batch.grossSalesMinor, batch.currency)}</TD>
                  <TD>{money(batch.promotionsMinor, batch.currency)}</TD>
                  <TD>{money(batch.refundsMinor, batch.currency)}</TD>
                  <TD>{money(batch.commissionsMinor + batch.serviceFeesMinor, batch.currency)}</TD>
                  <TD>{money(batch.merchantCollectionsMinor ?? 0, batch.currency)}</TD>
                  <TD>{money(batch.netExpectedMinor, batch.currency)}</TD>
                  <TD>{money(batch.netSettledMinor, batch.currency)}</TD>
                  <TD>{money(batch.netSettledMinor - batch.netExpectedMinor, batch.currency)}</TD>
                  <TD>
                    <Status>{batch.bankTransactionId ? "Linked" : "Not matched"}</Status>
                  </TD>
                </tr>
              ))}
            </DataTable>
          </div>
        </details>
      )}
      {canAccessPath(moduleAccess, "/payment-control") && (
        <p className="border-t border-border px-4 py-3 text-[13px]">
          <Link
            to="/payment-control"
            search={{ tab: "settlements" }}
            className="font-semibold text-primary"
          >
            App payouts and settlements
          </Link>
        </p>
      )}
    </section>
  );
}
