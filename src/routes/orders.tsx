import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { VoidOrderDialog } from "@/components/app/VoidOrderDialog";
import { permissions } from "@/platform/permissions";
import { useChannelNames } from "@/hooks/use-channel-names";
import { paymentStatusLabel } from "@/lib/channel-names";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { Btn, Metric, Panel, PanelHead, Status, TD, TH } from "@/components/app/ui";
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
import { OrdersWorkspaceTabs } from "@/components/app/OrdersWorkspaceTabs";
import { OrderListFilters } from "@/components/app/OrderListFilters";
import { initialOrderFilters, matchesOrderFilters, orderQuantity } from "@/lib/order-list-filters";
import { PhoneOrders } from "@/components/app/PhoneOrders";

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
    branchId,
    branchLabel,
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
  const [selectedOrders, setSelectedOrders] = useState<string[]>([]);
  const [filters, setFilters] = useState(() => initialOrderFilters(currentBusinessDate));
  const [cancelOpen, setCancelOpen] = useState(false);
  const [voidOpen, setVoidOpen] = useState(false);
  const [detailsOrderId, setDetailsOrderId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [operationNotice, setOperationNotice] = useState("");
  const [operationBusy, setOperationBusy] = useState(false);
  const { state, mutate } = useTransactionEngine();
  const { printCustomerDocument } = useSerametPrintQueue(branchId);
  useEffect(() => {
    setFilters(initialOrderFilters(currentBusinessDate));
    setSelectedOrders([]);
  }, [branchId, currentBusinessDate]);
  const branchOrders = state.orders.filter((order) =>
    matchesBranch(order.branchId ?? order.branch),
  );
  const periodRows = branchOrders.filter((order) => {
    const date = orderBusinessDate(order, branchTimeZone, cutoffMinutes);
    return (!filters.from || date >= filters.from) && (!filters.to || date <= filters.to);
  });
  const rows = branchOrders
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
  const selectedOrder =
    selectedOrders.length === 1 ? rows.find((order) => order.id === selectedOrders[0]) : undefined;
  const detailsOrder = rows.find((order) => order.id === detailsOrderId);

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

  /**
   * A delivery-app order is finished once its rider takes the food: the app owes the money, so
   * there is no till payment to close it. Kitchens without a kitchen screen mark that here.
   */
  const awaitingHandover = (order: (typeof rows)[number]) =>
    Boolean(order.externalSource) &&
    order.paymentStatus === "PROVIDER_RECEIVABLE" &&
    ["SENT_TO_KITCHEN", "PREPARING", "READY"].includes(order.status);
  const handoverOrders = rows.filter(
    (order) => selectedOrders.includes(order.id) && awaitingHandover(order),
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
      setSelectedOrders([]);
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
      setSelectedOrders([]);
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
      setSelectedOrders([]);
      setOperationNotice(`${selectedOrder.id} cancelled. The reason and actor were audited.`);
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

  return (
    <AppShell
      title="Orders"
      actions={
        <>
          <Btn onClick={exportOrders} disabled={!rows.length}>
            Export CSV
          </Btn>
          <Btn onClick={printSelectedBill} disabled={operationBusy || !selectedOrder}>
            Print selected bill
          </Btn>
          {hasPermission(permissions.ordersCancel) && (
            <Btn
              variant="danger"
              disabled={!selectedOrder || operationBusy}
              onClick={() => setVoidOpen(true)}
            >
              Void order / items
            </Btn>
          )}
          {hasPermission(permissions.ordersServe) && (
            <Btn
              onClick={() => void markHandedOver()}
              disabled={operationBusy || handoverOrders.length === 0}
            >
              {handoverOrders.length > 1
                ? `Handed to rider (${handoverOrders.length})`
                : "Handed to rider"}
            </Btn>
          )}
          <Btn onClick={openCancellation} disabled={operationBusy}>
            Cancel with reason
          </Btn>
          <Btn variant="primary" onClick={() => void resumeHeld()} disabled={operationBusy}>
            Resume held
          </Btn>
        </>
      }
    >
      <OrdersWorkspaceTabs active="all" />
      <VoidOrderDialog
        key={voidOpen ? selectedOrder?.id : "closed"}
        target={voidOpen && selectedOrder ? { ...selectedOrder, label: "order" } : null}
        onClose={() => setVoidOpen(false)}
        onVoid={async (lineIds, reason) => {
          await mutate("voidOrder", { orderId: selectedOrder!.id, lineIds, reason });
          setSelectedOrders([]);
          setOperationNotice("Void recorded. Order, invoice and kitchen records updated.");
        }}
      />
      <p className="mb-2 text-[11px] text-muted-foreground">Branch and period totals</p>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
        <Metric label="Orders created" value={periodRows.length} />
        <Metric label="Open order value" value={financials.activeOrderValue} money />
        <Metric label="Invoiced outstanding" value={financials.invoiceOutstanding} money />
        <Metric label="Paid invoice sales" value={financials.paidInvoiceSales} money />
        <Metric label="Provider receivables" value={financials.providerReceivables} money />
        <Metric label="Completed refunds" value={financials.completedRefunds} money invert />
        <Metric label="Cancelled orders" value={cancelled} invert />
      </div>

      {operationNotice && (
        <div className="mt-3 rounded-md border border-border bg-card px-3 py-2 text-[13px]">
          {operationNotice}
        </div>
      )}
      <Panel className="mt-4">
        <PanelHead title={`All orders · ${rows.length}`} />
        <OrderListFilters
          filters={filters}
          onChange={(next) => {
            setFilters(next);
            setSelectedOrders([]);
          }}
          orders={branchOrders}
          today={currentBusinessDate}
          branchLabel={branchLabel}
        />
        <div className="grid gap-3 p-3 md:hidden">
          {rows.map((order) => (
            <article
              key={order.id}
              className="min-w-0 rounded-lg border border-border bg-card p-3 shadow-card [overflow-wrap:anywhere]"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="num text-[13px] font-bold">{order.id}</div>
                  <div className="truncate text-[12px] text-muted-foreground">
                    {order.customer} - {nameOfChannel(order.channel)}
                  </div>
                </div>
                <div className="num shrink-0 text-[14px] font-bold">{formatMoney(order.total)}</div>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-[12px]">
                <div className="rounded-md bg-secondary/60 px-2 py-1.5">
                  <span className="text-muted-foreground">Created </span>
                  <span className="num font-semibold">
                    {formatDate(
                      order.createdAt,
                      { dateStyle: "medium" },
                      undefined,
                      branchTimeZone,
                    )}{" "}
                    {formatTime(
                      order.createdAt,
                      { hour: "2-digit", minute: "2-digit" },
                      undefined,
                      branchTimeZone,
                    )}
                  </span>
                </div>
                <div className="rounded-md bg-secondary/60 px-2 py-1.5">
                  <span className="text-muted-foreground">Source </span>
                  <span className="font-semibold">{nameOfChannel(order.channel)}</span>
                </div>
                <div className="rounded-md bg-secondary/60 px-2 py-1.5">
                  <span className="text-muted-foreground">Owner </span>
                  <span className="font-semibold">{order.cashier}</span>
                </div>
                <div className="rounded-md bg-secondary/60 px-2 py-1.5">
                  <Status>
                    {paymentStatusLabel(order.paymentStatus, nameOfChannel(order.channel))}
                  </Status>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <Status>{order.status}</Status>
                <div className="flex gap-2">
                  {hasPermission(permissions.ordersServe) && awaitingHandover(order) && (
                    <Btn onClick={() => void markHandedOver([order])} disabled={operationBusy}>
                      Handed to rider
                    </Btn>
                  )}
                  <Btn onClick={() => setDetailsOrderId(order.id)}>Open</Btn>
                </div>
              </div>
            </article>
          ))}
        </div>
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full min-w-[960px]">
            <thead>
              <tr>
                <TH>
                  <input
                    type="checkbox"
                    aria-label="Select all shown orders"
                    checked={
                      rows.length > 0 && rows.every((row) => selectedOrders.includes(row.id))
                    }
                    onChange={(event) =>
                      setSelectedOrders(event.target.checked ? rows.map((row) => row.id) : [])
                    }
                  />
                </TH>
                <TH>#</TH>
                <TH>Order</TH>
                <TH>Date / time</TH>
                <TH>Customer / table</TH>
                <TH>Channel</TH>
                <TH>Added by</TH>
                <TH className="text-right">Qty</TH>
                <TH className="text-right">Total</TH>
                <TH>Payment</TH>
                <TH>Status</TH>
                <TH>Audit</TH>
                <TH>Actions</TH>
              </tr>
            </thead>
            <tbody>
              {rows.map((order, index) => (
                <tr key={order.id} className="hover:bg-secondary/50">
                  <TD>
                    <input
                      type="checkbox"
                      checked={selectedOrders.includes(order.id)}
                      onChange={() => toggleOrder(order.id)}
                      className="h-4 w-4 accent-primary"
                    />
                  </TD>
                  <TD className="num text-muted-foreground">{index + 1}</TD>
                  <TD className="num font-semibold">
                    <button
                      type="button"
                      className="text-left underline-offset-2 hover:underline focus-visible:underline"
                      onClick={() => setDetailsOrderId(order.id)}
                    >
                      {order.id}
                    </button>
                  </TD>
                  <TD className="num text-muted-foreground">
                    <div>
                      {formatDate(
                        order.createdAt,
                        { dateStyle: "medium" },
                        undefined,
                        branchTimeZone,
                      )}
                    </div>
                    {formatTime(
                      order.createdAt,
                      { hour: "2-digit", minute: "2-digit" },
                      undefined,
                      branchTimeZone,
                    )}
                  </TD>
                  <TD className="font-medium">{order.customer}</TD>
                  <TD className="text-muted-foreground">{nameOfChannel(order.channel)}</TD>
                  <TD className="text-muted-foreground">{order.cashier}</TD>
                  <TD className="num text-right">{orderQuantity(order)}</TD>
                  <TD className="num text-right font-semibold">{formatMoney(order.total)}</TD>
                  <TD>
                    <Status>
                      {paymentStatusLabel(order.paymentStatus, nameOfChannel(order.channel))}
                    </Status>
                  </TD>
                  <TD>
                    <Status>{order.status}</Status>
                  </TD>
                  <TD className="text-right text-muted-foreground">
                    {order.cancellation ? "Reason given" : ""}
                  </TD>
                  <TD>
                    <Btn onClick={() => setDetailsOrderId(order.id)}>View</Btn>
                  </TD>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Dialog
        open={Boolean(detailsOrder)}
        onOpenChange={(open) => {
          if (!open) setDetailsOrderId(null);
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{detailsOrder?.id ?? "Order details"}</DialogTitle>
            <DialogDescription className="flex items-center gap-1">Read only</DialogDescription>
          </DialogHeader>
          {detailsOrder && (
            <div className="max-h-[60vh] space-y-3 overflow-y-auto text-[13px]">
              <div className="flex flex-wrap gap-2">
                <Status>{detailsOrder.status}</Status>
                <Status>
                  {paymentStatusLabel(
                    detailsOrder.paymentStatus,
                    nameOfChannel(detailsOrder.channel),
                  )}
                </Status>
              </div>
              <dl className="grid grid-cols-2 gap-2">
                <div>
                  <dt className="text-muted-foreground">Customer</dt>
                  <dd>{detailsOrder.customer}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Channel</dt>
                  <dd>{detailsOrder.channel}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Created</dt>
                  <dd>
                    {orderBusinessDate(detailsOrder, branchTimeZone, cutoffMinutes)} ·{" "}
                    {formatTime(
                      detailsOrder.createdAt,
                      { hour: "2-digit", minute: "2-digit" },
                      undefined,
                      branchTimeZone,
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Cashier</dt>
                  <dd>{detailsOrder.cashier}</dd>
                </div>
                {detailsOrder.table && (
                  <div>
                    <dt className="text-muted-foreground">Table</dt>
                    <dd>{detailsOrder.table}</dd>
                  </div>
                )}
              </dl>
              <div className="border-t border-border pt-2">
                <div className="mb-2 font-semibold">Order items</div>
                {detailsOrder.lines.map((line) => (
                  <div key={line.id} className="flex justify-between gap-3 py-1">
                    <span>
                      {line.quantity} × {line.name}
                    </span>
                    <span className="num">{formatMoney(line.quantity * line.unitPrice)}</span>
                  </div>
                ))}
                {detailsOrder.lines.length === 0 && <p>No line items recorded.</p>}
              </div>
              <div className="flex justify-between border-t border-border pt-2 font-semibold">
                <span>Order total (not necessarily received)</span>
                <span className="num">{formatMoney(detailsOrder.total)}</span>
              </div>
              {detailsOrder.cancellation && (
                <p>Cancellation reason: {detailsOrder.cancellation.reason}</p>
              )}
            </div>
          )}
          <DialogFooter>
            <Btn onClick={() => setDetailsOrderId(null)}>Close</Btn>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel {selectedOrder?.id ?? "order"}</DialogTitle>
            <DialogDescription>
              Sent production lines are retained and receive a cancellation amendment.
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
