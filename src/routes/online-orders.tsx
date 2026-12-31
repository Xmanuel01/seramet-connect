import { plainStatus } from "@/lib/plain-status";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip } from "@/components/app/page-parts";
import { RecordFacts, RecordLines, RecordList } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import { formatDateTime, formatMoney, formatTime } from "@/lib/currency";
import { OrdersWorkspaceTabs } from "@/components/app/OrdersWorkspaceTabs";
import { OrderListFilters } from "@/components/app/OrderListFilters";
import { initialOrderFilters, matchesOrderFilters } from "@/lib/order-list-filters";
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
  const { state, loading, syncFromBackend } = useTransactionEngine();
  const branch = branchRecords.find((record) => record.id === branchId);
  const branchTimeZone = branch?.timezone ?? timeZone;
  const cutoff = branchCutoffMinutes(branch);
  const today = businessDateForTimestamp(new Date(), branchTimeZone, cutoff);
  const [filters, setFilters] = useState(() => initialOrderFilters(today));
  const [refreshing, setRefreshing] = useState(false);
  const [openId, setOpenId] = useState("");
  useEffect(() => {
    setFilters(initialOrderFilters(today));
    setOpenId("");
  }, [branchId, today]);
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
            ? "Waiting for the app to pay"
            : "Pending";
      const account =
        receivable?.receivableAccount ??
        (channel.isExternallyPaid ? "Owed by delivery apps" : "Paid by the customer");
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

  const oneDay = filters.from !== "" && filters.from === filters.to;
  const timeOf = (order: (typeof rows)[number]) =>
    oneDay
      ? formatTime(
          order.createdAt,
          { hour: "2-digit", minute: "2-digit" },
          undefined,
          branchTimeZone,
        )
      : formatDateTime(order.createdAt, undefined, undefined, branchTimeZone);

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
              setSyncNotice(result ? "Orders are up to date." : "Couldn't refresh. Try again.");
            } catch {
              setSyncNotice("Couldn't refresh. Check your connection and try again.");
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
      <div className="grid gap-3">
        {syncNotice && (
          <p
            role="status"
            className="rounded-md border border-border bg-card px-3 py-2 text-[13px]"
          >
            {syncNotice}
          </p>
        )}
        <TotalsStrip
          loading={loading}
          items={[
            { label: "Online orders", value: rows.length },
            { label: "Not finished", value: pending, warn: pending > 0 },
            { label: "Value", value: formatMoney(value) },
          ]}
        />
        <OrderListFilters
          filters={filters}
          onChange={(next) => {
            setFilters(next);
            setOpenId("");
          }}
          orders={onlineOrders}
          today={today}
        />
        <RecordList
          loading={loading}
          label="Online orders"
          one="order"
          rows={rows}
          name={(order) => order.id}
          openId={openId}
          onOpen={setOpenId}
          columns={[
            { label: "Customer", cell: (order) => order.customer, className: "font-medium" },
            { label: "App", cell: (order) => order.partner, className: "text-muted-foreground" },
            { label: "Time", cell: timeOf, className: "num text-muted-foreground" },
            {
              label: "Status",
              cell: (order) => (
                <>
                  <Status>{order.status}</Status>
                  <div className="mt-1 text-[12px] text-muted-foreground">{order.settlement}</div>
                </>
              ),
            },
            { label: "Total", cell: (order) => formatMoney(order.total), right: true },
          ]}
          phone={(order) => ({
            title: order.customer || order.id,
            sub: `${order.id} · ${timeOf(order)} · ${order.partner}`,
            amount: formatMoney(order.total),
            status: <Status>{order.status}</Status>,
          })}
          heading={(order) => ({
            title: order.customer || order.id,
            description: `${order.id} · ${order.partner} · ${timeOf(order)}`,
          })}
          actions={() => null}
          details={(order) => (
            <div className="space-y-3 text-[13px]">
              <Status>{order.status}</Status>
              <RecordLines
                lines={order.lines.map((line) => ({
                  id: line.id,
                  name: line.name,
                  quantity: line.quantity,
                  amount: formatMoney(line.quantity * line.unitPrice),
                  note: line.itemNote,
                }))}
                total={formatMoney(order.total)}
              />
              <RecordFacts
                facts={[
                  ["Payment", order.settlement],
                  ["Account", order.account],
                  ["Added by", order.cashier],
                ]}
              />
            </div>
          )}
          emptyText={
            onlineOrders.length ? "No online orders match this view." : "No online orders yet."
          }
        />
      </div>
    </AppShell>
  );
}
