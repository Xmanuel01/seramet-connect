import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { VoidOrderDialog } from "@/components/app/VoidOrderDialog";
import { permissions } from "@/platform/permissions";
import { useChannelNames } from "@/hooks/use-channel-names";
import { paymentStatusLabel } from "@/lib/channel-names";
import { awaitingRiderHandover } from "@/lib/app-order-handover";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { Btn, Panel, Status, TD, TH } from "@/components/app/ui";
import { SideSheet, TotalsStrip, useWideScreen, ViewChips } from "@/components/app/page-parts";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatDate, formatDateTime, formatTime, formatMoney } from "@/lib/currency";
import { businessDateForTimestamp } from "@/lib/business-date";
import { ordersDashboardFinancials } from "@/lib/orders-dashboard-financials";
import { invoiceCandidatesForOrder, orderBusinessDate } from "@/lib/orders-interface";
import { billingRecordToPrintOrder } from "@/lib/print-order-adapter";
import { useSerametPrintQueue } from "@/hooks/use-seramet-print-queue";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { OrderListFilters } from "@/components/app/OrderListFilters";
import {
  initialOrderFilters,
  matchesOrderFilters,
  orderIsOpen,
  orderQuantity,
} from "@/lib/order-list-filters";
import { resolveOnlineOrderChannel } from "@/lib/online-order-channels";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { canAccessPath } from "@/platform/module-access-registry";
import type { TransactionOrder } from "@/lib/transaction-engine";
import { cn } from "@/lib/utils";
import { PhoneOrders } from "@/components/app/PhoneOrders";

const orderViews = [
  { key: "all", label: "All" },
  { key: "open", label: "Open" },
  { key: "online", label: "Online" },
  { key: "done", label: "Done" },
] as const;
type OrderView = (typeof orderViews)[number]["key"];

export const Route = createFileRoute("/orders")({
  head: () => ({
    meta: [
      { title: "Orders - Seramet" },
      {
        name: "description",
        content: "Every dine-in, take away, delivery and online order with payment and status.",
      },
      { property: "og:title", content: "Orders - Seramet" },
      {
        property: "og:description",
        content: "All channels, payments and order statuses in one table.",
      },
    ],
  }),
  component: OrderEntry,
});
function OrderEntry() {
  const { salesTerminal } = useAppContext();
  return salesTerminal ? <Orders /> : <PhoneOrders />;
}

function Orders() {
  const {
    activeTenantId,
    moduleAccess,
    branchId,
    branchRecords,
    matchesBranch,
    currentUser,
    timeZone,
    currency,
    hasPermission,
  } = useAppContext();
  const configuredBranch = branchRecords.find((record) => record.id === branchId);
  const branchTimeZone = configuredBranch?.timezone ?? timeZone;
  const cutoffMinutes = branchCutoffMinutes(configuredBranch);
  const currentBusinessDate = businessDateForTimestamp(new Date(), branchTimeZone, cutoffMinutes);
  // Ticked for a batch, and the one whose details are open: ticking never opens an order.
  const [selectedOrders, setSelectedOrders] = useState<string[]>([]);
  const [openId, setOpenId] = useState("");
  const clearChoice = () => {
    setSelectedOrders([]);
    setOpenId("");
  };
  const [filters, setFilters] = useState(() => initialOrderFilters(currentBusinessDate));
  const [cancelOpen, setCancelOpen] = useState(false);
  const [voidOpen, setVoidOpen] = useState(false);
  const [view, setView] = useState<OrderView>("all");
  const [allTotals, setAllTotals] = useState(false);
  // From this width the chosen order sits beside the list; below it, in a sheet.
  const wide = useWideScreen(1024);
  const [cancelReason, setCancelReason] = useState("");
  const [operationNotice, setOperationNotice] = useState("");
  const [operationBusy, setOperationBusy] = useState(false);
  const { state, mutate } = useTransactionEngine();
  const { printCustomerDocument } = useSerametPrintQueue(branchId);
  useEffect(() => {
    setFilters(initialOrderFilters(currentBusinessDate));
    clearChoice();
  }, [branchId, currentBusinessDate]);
  const branchOrders = state.orders.filter((order) =>
    matchesBranch(order.branchId ?? order.branch),
  );
  const periodRows = branchOrders.filter((order) => {
    const date = orderBusinessDate(order, branchTimeZone, cutoffMinutes);
    return (!filters.from || date >= filters.from) && (!filters.to || date <= filters.to);
  });
  const channels = getConfigurationRepository().listOrderChannels(activeTenantId, true);
  const inView = (order: TransactionOrder) =>
    view === "all" ||
    (view === "online"
      ? Boolean(resolveOnlineOrderChannel(channels, order.channel))
      : orderIsOpen(order) === (view === "open"));
  const maySeeSettlement = canAccessPath(moduleAccess, "/online-orders");
  const rows = branchOrders
    .filter(inView)
    .filter((order) => matchesOrderFilters(order, filters, branchTimeZone, cutoffMinutes))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const financials = ordersDashboardFinancials(
    state,
    matchesBranch,
    filters.from,
    branchTimeZone,
    currency,
    cutoffMinutes,
    filters.to,
  );
  const closedDays = new Set(
    (state.paymentOperations?.dayCloses ?? [])
      .filter((day) => day.status === "CLOSED")
      .map((day) => `${day.branchId}:${day.businessDate}`),
  );
  const nameOfChannel = useChannelNames();
  const exportOrders = () => {
    const cell = (value: unknown) => {
      const text = String(value ?? "");
      const safe = /^[=+@\-\t\r]/.test(text.trimStart()) ? "'" + text : text;
      return '"' + safe.replaceAll('"', '""') + '"';
    };
    const records = [
      [
        "Order",
        "Date/time",
        "Customer/table",
        "Channel",
        "Added by",
        "Quantity",
        "Total",
        "Currency",
        "Payment",
        "Status",
      ],
      ...rows.map((order) => [
        order.id,
        formatDateTime(order.createdAt, undefined, undefined, branchTimeZone),
        order.customer,
        order.channel,
        order.cashier,
        orderQuantity(order),
        order.total,
        currency,
        order.paymentStatus,
        order.status,
      ]),
    ];
    const url = URL.createObjectURL(
      new Blob(["\uFEFF", records.map((record) => record.map(cell).join(",")).join("\r\n")], {
        type: "text/csv;charset=utf-8",
      }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "orders.csv";
    link.click();
    URL.revokeObjectURL(url);
  };
  const cancelled = periodRows.filter((order) => order.status === "CANCELLED").length;
  const selectedOrder = rows.find((order) => order.id === openId);

  // Read-only print: never create an invoice implicitly just to make a button work.
  const printSelectedBill = () => {
    if (!selectedOrder) {
      setOperationNotice("Select exactly one invoiced order to print.");
      return;
    }
    const bills = invoiceCandidatesForOrder(state.bills, selectedOrder, matchesBranch);
    if (bills.length !== 1) {
      setOperationNotice(
        bills.length > 1
          ? "This order has multiple active invoices. Open Invoices to select the exact bill."
          : "This order has no active invoice. Create an invoice before printing its bill.",
      );
      return;
    }
    try {
      const result = printCustomerDocument(
        billingRecordToPrintOrder(bills[0]!, state.payments, state.orders),
        "BILL",
      );
      setOperationNotice(
        result.jobs.length
          ? `Bill ${bills[0]!.id} queued. Physical delivery is not yet confirmed; check Printers.`
          : `Bill not queued: ${result.skipped[0] ?? "Configure your branch printer."}`,
      );
    } catch (error) {
      setOperationNotice(error instanceof Error ? error.message : "Bill printing failed.");
    }
  };

  const handoverOrders = rows.filter(
    (order) => selectedOrders.includes(order.id) && awaitingRiderHandover(order),
  );

  const markHandedOver = async (orders = handoverOrders) => {
    if (!orders.length) {
      setOperationNotice("Select delivery-app orders that the rider has collected.");
      return;
    }
    setOperationBusy(true);
    const done: string[] = [];
    try {
      for (const order of orders) {
        await mutate("markOrderServed", { orderId: order.id });
        done.push(order.id);
      }
      clearChoice();
      setOperationNotice(
        done.length === 1
          ? `${done[0]} handed to the rider.`
          : `${done.length} orders handed to the riders.`,
      );
    } catch (error) {
      setOperationNotice(
        `${done.length ? `${done.length} handed over. ` : ""}${
          error instanceof Error ? error.message : "The order could not be marked handed over."
        }`,
      );
    } finally {
      setOperationBusy(false);
    }
  };

  const resumeHeld = async () => {
    if (!selectedOrder || selectedOrder.status !== "HELD") {
      setOperationNotice("Select exactly one held order to resume.");
      return;
    }
    setOperationBusy(true);
    try {
      await mutate("releaseHeldOrder", { orderId: selectedOrder.id });
      clearChoice();
      setOperationNotice(`${selectedOrder.id} resumed by ${currentUser.name}.`);
    } catch (error) {
      setOperationNotice(
        error instanceof Error ? error.message : "The order could not be resumed.",
      );
    } finally {
      setOperationBusy(false);
    }
  };

  const openCancellation = () => {
    if (!selectedOrder || ["PAID", "REFUNDED", "CANCELLED"].includes(selectedOrder.status)) {
      setOperationNotice("Select exactly one cancellable order.");
      return;
    }
    setCancelReason("");
    setCancelOpen(true);
  };

  const confirmCancellation = async () => {
    if (!selectedOrder || !cancelReason.trim()) return;
    setOperationBusy(true);
    try {
      await mutate("cancelOrder", {
        orderId: selectedOrder.id,
        input: { reason: cancelReason.trim() },
      });
      setCancelOpen(false);
      clearChoice();
      setOperationNotice(`${selectedOrder.id} cancelled.`);
    } catch (error) {
      setOperationNotice(
        error instanceof Error ? error.message : "The order could not be cancelled.",
      );
    } finally {
      setOperationBusy(false);
    }
  };

  const toggleOrder = (orderId: string) => {
    setSelectedOrders((current) =>
      current.includes(orderId) ? current.filter((id) => id !== orderId) : [...current, orderId],
    );
  };

  const oneDay = filters.from !== "" && filters.from === filters.to;
  const timeOf = (order: TransactionOrder) => {
    const time = formatTime(
      order.createdAt,
      { hour: "2-digit", minute: "2-digit" },
      undefined,
      branchTimeZone,
    );
    return oneDay
      ? time
      : `${formatDate(order.createdAt, { dateStyle: "medium" }, undefined, branchTimeZone)} ${time}`;
  };
  // While an order is being worked on, where it is matters; after that, how it was paid.
  const mainStatus = (order: TransactionOrder) =>
    ["HELD", "OPEN", "SENT_TO_KITCHEN", "IN_PROGRESS", "READY", "CANCELLED", "REFUNDED"].includes(
      order.status,
    )
      ? order.status
      : paymentStatusLabel(order.paymentStatus, nameOfChannel(order.channel));

  const actionsFor = (order: TransactionOrder) => {
    const held = order.status === "HELD";
    const handover = hasPermission(permissions.ordersServe) && awaitingRiderHandover(order);
    return (
      <div className="grid gap-2">
        {held && (
          <Btn variant="primary" onClick={() => void resumeHeld()} disabled={operationBusy}>
            Resume held
          </Btn>
        )}
        {handover && (
          <Btn
            variant="primary"
            onClick={() => void markHandedOver([order])}
            disabled={operationBusy}
          >
            Handed to rider
          </Btn>
        )}
        <Btn
          variant={held || handover ? "default" : "primary"}
          onClick={printSelectedBill}
          disabled={operationBusy}
        >
          Print bill
        </Btn>
        <div className="grid grid-cols-2 gap-2">
          {hasPermission(permissions.ordersCancel) && (
            <Btn variant="danger" disabled={operationBusy} onClick={() => setVoidOpen(true)}>
              Void items
            </Btn>
          )}
          {!["PAID", "REFUNDED", "CANCELLED"].includes(order.status) && (
            <Btn variant="danger" onClick={openCancellation} disabled={operationBusy}>
              Cancel order
            </Btn>
          )}
        </div>
      </div>
    );
  };

  const detailsFor = (order: TransactionOrder) => (
    <div className="space-y-3 text-[13px]">
      <div className="flex flex-wrap gap-2">
        <Status>{order.status}</Status>
        <Status>{paymentStatusLabel(order.paymentStatus, nameOfChannel(order.channel))}</Status>
      </div>
      <div className="border-y border-border py-2">
        {order.lines.map((line) => (
          <div key={line.id} className="flex justify-between gap-3 py-1">
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {line.quantity} × {line.name}
              {line.itemNote && (
                <span className="block text-[12px] text-muted-foreground">{line.itemNote}</span>
              )}
            </span>
            <span className="num shrink-0">{formatMoney(line.quantity * line.unitPrice)}</span>
          </div>
        ))}
        {order.lines.length === 0 && <p>No items recorded.</p>}
        <div className="mt-1 flex justify-between gap-3 border-t border-border pt-2 font-bold">
          <span>Total</span>
          <span className="num">{formatMoney(order.total)}</span>
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-2 text-[12px]">
        {(
          [
            ["Customer", order.customer],
            ["Table", order.table],
            ["Added by", order.cashier],
            ["Business day", orderBusinessDate(order, branchTimeZone, cutoffMinutes)],
            ["Cancelled because", order.cancellation?.reason],
          ] as const
        )
          .filter(([, value]) => value)
          .map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="font-semibold [overflow-wrap:anywhere]">{value}</dd>
            </div>
          ))}
      </dl>
    </div>
  );
  const heading = (order: TransactionOrder) => ({
    title: order.customer || order.id,
    description: `${order.id} · ${nameOfChannel(order.channel)} · ${timeOf(order)}`,
  });
  const emptyText = periodRows.length
    ? "No orders match this view."
    : filters.from === currentBusinessDate && filters.to === currentBusinessDate
      ? "No orders yet today."
      : "No orders on these dates.";

  return (
    <AppShell title="Orders">
      <VoidOrderDialog
        key={voidOpen ? selectedOrder?.id : "closed"}
        target={voidOpen && selectedOrder ? { ...selectedOrder, label: "order" } : null}
        onClose={() => setVoidOpen(false)}
        onVoid={async (lineIds, reason) => {
          await mutate("voidOrder", { orderId: selectedOrder!.id, lineIds, reason });
          clearChoice();
          setOperationNotice("Void recorded. Order, invoice and kitchen records updated.");
        }}
      />
      <div className="grid gap-3">
        <TotalsStrip
          items={[
            {
              label: filters.from === currentBusinessDate && oneDay ? "Orders today" : "Orders",
              value: periodRows.length,
            },
            { label: "Still open", value: formatMoney(financials.activeOrderValue) },
            {
              label: "Unpaid invoices",
              value: formatMoney(financials.invoiceOutstanding),
              warn: financials.invoiceOutstanding > 0,
            },
            ...(allTotals
              ? [
                  { label: "Paid invoices", value: formatMoney(financials.paidInvoiceSales) },
                  { label: "Owed by apps", value: formatMoney(financials.providerReceivables) },
                  { label: "Refunded", value: formatMoney(financials.completedRefunds) },
                  { label: "Cancelled orders", value: cancelled },
                ]
              : []),
          ]}
        />
        {operationNotice && (
          <div
            role="status"
            className="rounded-md border border-border bg-card px-3 py-2 text-[13px]"
          >
            {operationNotice}
          </div>
        )}
        <OrderListFilters
          filters={filters}
          onChange={(next) => {
            setFilters(next);
            clearChoice();
          }}
          orders={branchOrders}
          today={currentBusinessDate}
          extra={
            <Btn onClick={exportOrders} disabled={!rows.length}>
              Export {rows.length} {rows.length === 1 ? "order" : "orders"}
            </Btn>
          }
        />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <ViewChips
            label="Which orders"
            views={orderViews}
            value={view}
            onChange={(next) => {
              setView(next);
              clearChoice();
            }}
          />
          <button
            type="button"
            aria-expanded={allTotals}
            onClick={() => setAllTotals((shown) => !shown)}
            className="ml-auto min-h-11 text-[13px] font-semibold text-primary underline-offset-2 hover:underline md:min-h-9"
          >
            {allTotals ? "Fewer totals" : "All totals"}
          </button>
          {view === "online" && maySeeSettlement && (
            <Link
              to="/online-orders"
              className="text-[13px] font-semibold text-primary underline-offset-2 hover:underline"
            >
              App payments and accounts
            </Link>
          )}
        </div>
        {selectedOrders.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-[13px]">
            <span className="mr-auto font-semibold">{selectedOrders.length} selected</span>
            {hasPermission(permissions.ordersServe) && (
              <Btn
                variant="primary"
                onClick={() => void markHandedOver()}
                disabled={operationBusy || handoverOrders.length === 0}
              >
                Handed to rider ({handoverOrders.length})
              </Btn>
            )}
            <Btn onClick={() => setSelectedOrders([])}>Clear selection</Btn>
          </div>
        )}
        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_18rem]">
          <Panel className="min-w-0 overflow-hidden">
            {rows.length === 0 && (
              <p className="px-4 py-10 text-center text-[13px] text-muted-foreground">
                {emptyText}
              </p>
            )}
            <ul aria-label="Orders" className="divide-y divide-border md:hidden">
              {rows.map((order) => (
                <li key={order.id}>
                  <button
                    type="button"
                    aria-label={`${order.id}, ${order.customer}, ${formatMoney(order.total)}`}
                    aria-pressed={selectedOrder?.id === order.id}
                    onClick={() => setOpenId(order.id)}
                    className="flex min-h-16 w-full items-center gap-3 px-4 py-2.5 text-left aria-pressed:bg-accent"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[14px] font-semibold">
                        {order.customer || order.id}
                      </span>
                      <span className="mt-0.5 block text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
                        {order.id} · {timeOf(order)} · {nameOfChannel(order.channel)}
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className="num mb-1 block text-[14px] font-bold">
                        {formatMoney(order.total)}
                      </span>
                      <Status>{mainStatus(order)}</Status>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {rows.length > 0 && (
              <div className="hidden overflow-x-auto md:block">
                <table aria-label="Orders" className="w-full min-w-[560px]">
                  <thead>
                    <tr>
                      <TH className="w-8">
                        <input
                          type="checkbox"
                          aria-label="Select all shown orders"
                          checked={rows.every((row) => selectedOrders.includes(row.id))}
                          onChange={(event) =>
                            setSelectedOrders(event.target.checked ? rows.map((row) => row.id) : [])
                          }
                        />
                      </TH>
                      <TH>Order</TH>
                      <TH>Customer</TH>
                      <TH>Channel</TH>
                      <TH>Time</TH>
                      <TH>Status</TH>
                      <TH className="text-right">Total</TH>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((order) => (
                      <tr
                        key={order.id}
                        onClick={() => setOpenId(order.id)}
                        className={cn(
                          "cursor-pointer hover:bg-secondary/50",
                          selectedOrder?.id === order.id && "bg-accent hover:bg-accent",
                        )}
                      >
                        <TD onClick={(event) => event.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={`Select ${order.id}`}
                            checked={selectedOrders.includes(order.id)}
                            onChange={() => toggleOrder(order.id)}
                            className="h-4 w-4 accent-primary"
                          />
                        </TD>
                        <TD className="num whitespace-nowrap font-semibold">
                          {/* The row's button for the keyboard; a click anywhere does the same. */}
                          <button
                            type="button"
                            className="text-left underline-offset-2 hover:underline focus-visible:underline"
                          >
                            {order.id}
                          </button>
                        </TD>
                        <TD className="font-medium">{order.customer}</TD>
                        <TD className="text-muted-foreground">{nameOfChannel(order.channel)}</TD>
                        <TD className="num text-muted-foreground">{timeOf(order)}</TD>
                        <TD>
                          <Status>{order.status}</Status>
                          <div className="mt-1 text-[12px] text-muted-foreground">
                            {paymentStatusLabel(order.paymentStatus, nameOfChannel(order.channel))}
                          </div>
                        </TD>
                        <TD className="num whitespace-nowrap text-right font-semibold">
                          {formatMoney(order.total)}
                        </TD>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
          {wide && (
            <aside aria-label="Selected order" className="sticky top-4">
              <Panel className="p-4">
                {selectedOrder ? (
                  <div className="grid gap-4">
                    <div>
                      <h2 className="text-[16px] font-bold [overflow-wrap:anywhere]">
                        {heading(selectedOrder).title}
                      </h2>
                      <p className="text-[12px] text-muted-foreground">
                        {heading(selectedOrder).description}
                      </p>
                    </div>
                    {detailsFor(selectedOrder)}
                    {actionsFor(selectedOrder)}
                  </div>
                ) : (
                  <p className="py-6 text-center text-[13px] text-muted-foreground">
                    Choose an order to see its items and actions.
                  </p>
                )}
              </Panel>
            </aside>
          )}
        </div>
      </div>
      {!wide && (
        <SideSheet
          open={Boolean(selectedOrder) && !voidOpen && !cancelOpen}
          onOpenChange={(open) => {
            if (!open) setOpenId("");
          }}
          {...(selectedOrder ? heading(selectedOrder) : { title: "Order" })}
        >
          {selectedOrder && (
            <div className="grid gap-4">
              {actionsFor(selectedOrder)}
              {operationNotice && (
                <p role="status" className="text-[13px] font-medium">
                  {operationNotice}
                </p>
              )}
              {detailsFor(selectedOrder)}
            </div>
          )}
        </SideSheet>
      )}
      <Dialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel {selectedOrder?.id ?? "order"}</DialogTitle>
            <DialogDescription>
              Items already sent to the kitchen stay on record, with a cancellation notice.
            </DialogDescription>
          </DialogHeader>
          <label className="text-[13px] font-semibold" htmlFor="order-cancel-reason">
            Reason
          </label>
          <textarea
            id="order-cancel-reason"
            value={cancelReason}
            onChange={(event) => setCancelReason(event.target.value)}
            maxLength={300}
            rows={4}
            className="w-full resize-none rounded-md border border-border bg-background px-3 py-2 text-[13px] outline-none focus:border-primary"
          />
          <DialogFooter>
            <Btn onClick={() => setCancelOpen(false)} disabled={operationBusy}>
              Keep order
            </Btn>
            <Btn
              variant="primary"
              onClick={() => void confirmCancellation()}
              disabled={operationBusy || !cancelReason.trim()}
            >
              {operationBusy ? "Cancelling..." : "Confirm cancellation"}
            </Btn>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
