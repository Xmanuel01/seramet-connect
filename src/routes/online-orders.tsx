import { plainStatus } from "@/lib/plain-status";
import { createFileRoute } from "@tanstack/react-router";
import { Wifi } from "lucide-react";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { Btn, Metric, Panel, PanelHead, Status, TD } from "@/components/app/ui";
import { DataTable } from "@/components/app/Tabs";
import { formatDateTime, formatMoney } from "@/lib/currency";
import { OrdersWorkspaceTabs } from "@/components/app/OrdersWorkspaceTabs";
import { OrderListFilters } from "@/components/app/OrderListFilters";
import { initialOrderFilters, matchesOrderFilters, orderQuantity } from "@/lib/order-list-filters";
import { businessDateForTimestamp } from "@/lib/business-date";
import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { resolveOnlineOrderChannel } from "@/lib/online-order-channels";

export const Route = createFileRoute("/online-orders")({
  head: () => ({
    meta: [
      { title: "Online Orders - Seramet" },
      {
        name: "description",
        content: "Online order intake, acceptance, fulfilment and channel reconciliation.",
      },
    ],
  }),
  component: OnlineOrders,
});

function OnlineOrders() {
  const { activeTenantId, branchId, matchesBranch, branchRecords, timeZone } = useAppContext();
  const { state, syncFromBackend } = useTransactionEngine();
  const branch = branchRecords.find((record) => record.id === branchId);
  const branchTimeZone = branch?.timezone ?? timeZone;
  const cutoff = branchCutoffMinutes(branch);
  const today = businessDateForTimestamp(new Date(), branchTimeZone, cutoff);
  const [filters, setFilters] = useState(() => initialOrderFilters(today));
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => setFilters(initialOrderFilters(today)), [branchId, today]);
  const [syncNotice, setSyncNotice] = useState("");
  const repository = getConfigurationRepository();
  const channels = repository.listOrderChannels(activeTenantId, true);
  const resolveChannel = (value: string) => resolveOnlineOrderChannel(channels, value);
  const onlineOrders = state.orders
    .filter((order) => matchesBranch(order.branchId ?? order.branch))
    .filter((order) => Boolean(resolveChannel(order.channel)));
  const rows = onlineOrders
    .filter((order) => matchesOrderFilters(order, filters, branchTimeZone, cutoff))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((order) => {
      const channel = resolveChannel(order.channel)!;
      const partner = channel.displayName;
      const payments = state.payments.filter((payment) => payment.orderId === order.id);
      const receivable = state.marketplaceReceivables.find(
        (candidate) => candidate.orderId === order.id,
      );
      const settlement = receivable
        ? plainStatus(receivable.status)
        : payments.length
          ? Array.from(new Set(payments.map((payment) => plainStatus(payment.method)))).join(" + ")
          : channel.isExternallyPaid
            ? "Provider receivable pending"
            : "Pending";
      const account =
        receivable?.receivableAccount ??
        (channel.isExternallyPaid ? "Marketplace Receivables" : "Direct customer");
      return {
        ...order,
        partner,
        settlement,
        account,
        receivable,
        channelType: channel.channelType,
      };
    });
  const pending = rows.filter(
    (order) => !["PAID", "SERVED", "CANCELLED", "REFUNDED"].includes(order.status),
  ).length;
  const value = rows
    .filter((order) => !["CANCELLED", "REFUNDED"].includes(order.status))
    .reduce((sum, order) => sum + order.total, 0);

  return (
    <AppShell
      title="Orders"
      actions={
        <Btn
          disabled={refreshing}
          onClick={async () => {
            setRefreshing(true);
            setSyncNotice("");
            try {
              const result = await syncFromBackend();
              setSyncNotice(result ? "Order records refreshed." : "Refresh not confirmed.");
            } catch {
              setSyncNotice("Refresh failed. Check connectivity and try again.");
            } finally {
              setRefreshing(false);
            }
          }}
        >
          {refreshing ? "Refreshing…" : "Refresh orders"}
        </Btn>
      }
    >
      <OrdersWorkspaceTabs active="online" />
      {syncNotice && (
        <div className="mb-4 rounded-md border border-border bg-card px-4 py-3 text-[13px] font-medium">
          {syncNotice}
        </div>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Metric label="Online orders" value={rows.length} />
        <Metric label="Pending action" value={pending} invert />
        <Metric label="Channel value" value={value} money />
        <Metric
          label="Partner orders"
          value={rows.filter((row) => row.channelType === "MARKETPLACE").length}
        />
      </div>
      <Panel className="mt-4">
        <PanelHead
          title={`Online orders · ${rows.length}`}
          right={<Wifi className="h-4 w-4 text-primary" />}
        />
        <div className="border-b border-border px-4 py-3">
          <OrderListFilters
            filters={filters}
            onChange={setFilters}
            orders={onlineOrders}
            today={today}
          />
        </div>
        <div className="hidden md:block">
          <DataTable
            cols={[
              "#",
              "Order",
              "Date / time",
              "Customer",
              "Partner",
              { l: "Qty", r: true },
              { l: "Order total", r: true },
              "Settlement",
              "Account",
              "Status",
            ]}
          >
            {rows.map((order, index) => (
              <tr key={order.id} className="hover:bg-secondary/50">
                <TD className="num text-muted-foreground">{index + 1}</TD>
                <TD className="num font-semibold">{order.id}</TD>
                <TD className="num text-muted-foreground">
                  {formatDateTime(order.createdAt, undefined, undefined, branchTimeZone)}
                </TD>
                <TD>{order.customer}</TD>
                <TD>{order.partner}</TD>
                <TD className="num text-right">{orderQuantity(order)}</TD>
                <TD className="num text-right font-semibold">{formatMoney(order.total)}</TD>
                <TD>
                  <Status>{order.settlement}</Status>
                </TD>
                <TD className="text-muted-foreground">{order.account}</TD>
                <TD>
                  <Status>{order.status.replaceAll("_", " ")}</Status>
                </TD>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <TD className="text-muted-foreground" colSpan={10}>
                  No online orders match the selected filters.
                </TD>
              </tr>
            )}
          </DataTable>
        </div>
        <div className="divide-y divide-border md:hidden">
          {rows.map((order) => (
            <div key={order.id} className="p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="num truncate text-[13px] font-semibold">{order.id}</div>
                  <div className="mt-1 truncate text-[11px] text-muted-foreground">
                    {order.partner} · {order.customer}
                  </div>
                </div>
                <Status>{order.status.replaceAll("_", " ")}</Status>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-[11px]">
                <OrderDetail label="Order total" value={formatMoney(order.total)} />
                <OrderDetail
                  label="Received"
                  value={formatDateTime(order.createdAt, undefined, undefined, branchTimeZone)}
                />
                <OrderDetail label="Settlement" value={order.settlement} />
                <OrderDetail label="Account" value={order.account} />
              </div>
            </div>
          ))}
          {!rows.length && (
            <div className="p-8 text-center text-[12px] text-muted-foreground">
              No online orders match the selected filters.
            </div>
          )}
        </div>
      </Panel>
    </AppShell>
  );
}

function OrderDetail({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-md border border-border bg-secondary/40 px-2.5 py-2">
      <div className="text-[10px] text-muted-foreground">{label}</div>
      <div className="mt-0.5 truncate font-semibold">{value}</div>
    </div>
  );
}
