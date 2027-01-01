import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { VoidOrderDialog } from "@/components/app/VoidOrderDialog";
import { permissions } from "@/platform/permissions";
import { useChannelNames } from "@/hooks/use-channel-names";
import { paymentStatusLabel } from "@/lib/channel-names";
import { awaitingRiderHandover } from "@/lib/app-order-handover";
import { appOrderMoneyTaken } from "@/payments/app-order-return";
import { majorFromMinor } from "@/payments/money";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { REVIEW_APP_ORDER } from "@/components/app/AppOrderAlert";
import { awaitsAppAnswer } from "@/integrations/marketplace/attention";
import { Btn, Status } from "@/components/app/ui";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordFacts, RecordLines, RecordList } from "@/components/app/RecordList";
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
import { clockTimeBefore, handedOverTooSoon, orderedAtOf } from "@/lib/order-time";
import { ordersDashboardFinancials } from "@/lib/orders-dashboard-financials";
import { invoiceCandidatesForOrder, orderBusinessDate } from "@/lib/orders-interface";
import { billingRecordToPrintOrder } from "@/lib/print-order-adapter";
import { useSerametPrintQueue } from "@/hooks/use-seramet-print-queue";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { ReadyCheckPrompt } from "@/components/app/ReadyCheckPrompt";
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
  const [cancelReason, setCancelReason] = useState("");
  // The order whose time is being set, and whether the page asked or staff did.
  const [timing, setTiming] = useState<{ order: TransactionOrder; asked: boolean } | null>(null);
  const [orderedClock, setOrderedClock] = useState("");
  const [timeError, setTimeError] = useState("");
  const [returnCode, setReturnCode] = useState("");
  const [cancelError, setCancelError] = useState("");
  const [operationNotice, setOperationNotice] = useState("");
  const [operationBusy, setOperationBusy] = useState(false);
  const { state, loading, mutate } = useTransactionEngine();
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
    .sort((a, b) => orderedAtOf(b).localeCompare(orderedAtOf(a)));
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
        "Entered late at",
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
        formatDateTime(orderedAtOf(order), undefined, undefined, branchTimeZone),
        order.orderedAt
          ? formatDateTime(order.createdAt, undefined, undefined, branchTimeZone)
          : "",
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

  const clockOf = (timestamp: string) =>
    formatTime(
      timestamp,
      { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
      "en-GB",
      branchTimeZone,
    );
  const askTime = (order: TransactionOrder, asked: boolean) => {
    setOrderedClock(asked ? "" : clockOf(orderedAtOf(order)));
    setTimeError("");
    setTiming({ order, asked });
  };
  const saveTime = async () => {
    if (!timing) return;
    setOperationBusy(true);
    setTimeError("");
    try {
      await mutate("setOrderTime", {
        orderId: timing.order.id,
        orderedAt: clockTimeBefore(orderedClock, branchTimeZone, new Date(timing.order.createdAt)),
      });
      setOperationNotice(`${timing.order.id} now shows ${orderedClock}.`);
      setTiming(null);
    } catch (error) {
      setTimeError(error instanceof Error ? error.message : "The time could not be saved.");
    } finally {
      setOperationBusy(false);
    }
  };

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
      const quick = orders.length === 1 && handedOverTooSoon(orders[0]!) ? orders[0]! : null;
      if (quick && hasPermission(permissions.ordersUpdate)) askTime(quick, true);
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
    setReturnCode("");
    setCancelError("");
    setCancelOpen(true);
  };
  const moneyTaken = selectedOrder ? appOrderMoneyTaken(state, selectedOrder.id) : undefined;
  const inMajor = (minor: number) => formatMoney(majorFromMinor(minor, moneyTaken!.currency));
  const taken = moneyTaken && inMajor(moneyTaken.amountMinor);
  const cancelBlocked =
    moneyTaken &&
    (moneyTaken.blocked ??
      (hasPermission(permissions.paymentsRefundApprove)
        ? undefined
        : `The customer already paid ${taken}. Ask someone who can approve refunds to cancel it`));

  const confirmCancellation = async () => {
    if (!selectedOrder || !cancelReason.trim()) return;
    setOperationBusy(true);
    setCancelError("");
    try {
      await mutate("cancelOrder", {
        orderId: selectedOrder.id,
        input: {
          reason: cancelReason.trim(),
          ...(moneyTaken
            ? {
                returnMoney: true,
                ...(moneyTaken.needsReference ? { returnReference: returnCode.trim() } : {}),
              }
            : {}),
        },
      });
      setCancelOpen(false);
      clearChoice();
      setOperationNotice(
        `${selectedOrder.id} cancelled.${taken ? ` ${taken} given back to the customer.` : ""}`,
      );
    } catch (error) {
      setCancelError(error instanceof Error ? error.message : "The order could not be cancelled.");
    } finally {
      setOperationBusy(false);
    }
  };

  const oneDay = filters.from !== "" && filters.from === filters.to;
  const timeOf = (order: TransactionOrder) => {
    const time = formatTime(
      orderedAtOf(order),
      { hour: "2-digit", minute: "2-digit" },
      undefined,
      branchTimeZone,
    );
    return oneDay
      ? time
      : `${formatDate(orderedAtOf(order), { dateStyle: "medium" }, undefined, branchTimeZone)} ${time}`;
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
        {held && awaitsAppAnswer(order) ? (
          <Btn
            variant="primary"
            onClick={() =>
              window.dispatchEvent(new CustomEvent(REVIEW_APP_ORDER, { detail: order.id }))
            }
            disabled={!hasPermission(permissions.integrationsOrdersManage)}
          >
            Accept or reject
          </Btn>
        ) : (
          held && (
            <Btn variant="primary" onClick={() => void resumeHeld()} disabled={operationBusy}>
              Resume held
            </Btn>
          )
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
        {hasPermission(permissions.ordersUpdate) &&
          order.status !== "CANCELLED" &&
          orderBusinessDate(order, branchTimeZone, cutoffMinutes) === currentBusinessDate && (
            <Btn onClick={() => askTime(order, false)} disabled={operationBusy}>
              Change order time
            </Btn>
          )}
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
          ["Customer", order.customer],
          ["Table", order.table],
          ["Added by", order.cashier],
          ["Ordered at", clockOf(orderedAtOf(order))],
          ["Entered late at", order.orderedAt ? clockOf(order.createdAt) : undefined],
          ["Business day", orderBusinessDate(order, branchTimeZone, cutoffMinutes)],
          ["Cancelled because", order.cancellation?.reason],
        ]}
      />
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
      <ReadyCheckPrompt orders={state.orders} mutate={mutate} />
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
          loading={loading}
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
                  { label: "Receivables", value: formatMoney(financials.providerReceivables) },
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
        <RecordList
          loading={loading}
          label="Orders"
          one="order"
          rows={rows}
          name={(order) => order.id}
          openId={openId}
          onOpen={setOpenId}
          columns={[
            { label: "Customer", cell: (order) => order.customer, className: "font-medium" },
            {
              label: "Channel",
              cell: (order) => nameOfChannel(order.channel),
              className: "text-muted-foreground",
            },
            { label: "Time", cell: timeOf, className: "num text-muted-foreground" },
            {
              label: "Status",
              cell: (order) => (
                <>
                  <Status>{order.status}</Status>
                  <div className="mt-1 text-[12px] text-muted-foreground">
                    {paymentStatusLabel(order.paymentStatus, nameOfChannel(order.channel))}
                  </div>
                </>
              ),
            },
            { label: "Total", cell: (order) => formatMoney(order.total), right: true },
          ]}
          phone={(order) => ({
            title: order.customer || order.id,
            sub: `${order.id} · ${timeOf(order)} · ${nameOfChannel(order.channel)}`,
            amount: formatMoney(order.total),
            status: <Status>{mainStatus(order)}</Status>,
          })}
          heading={heading}
          details={detailsFor}
          actions={actionsFor}
          selected={selectedOrders}
          onSelect={setSelectedOrders}
          emptyText={emptyText}
          notice={operationNotice}
          sheetHidden={voidOpen || cancelOpen || Boolean(timing)}
        />
      </div>
      <Dialog open={Boolean(timing)} onOpenChange={(open) => !open && setTiming(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>When did they order?</DialogTitle>
            <DialogDescription>
              {timing &&
                `${timing.order.id} was entered at ${clockOf(timing.order.createdAt)}${
                  timing.asked ? " and is already handed over" : ""
                }.`}
            </DialogDescription>
          </DialogHeader>
          <label className="grid gap-1 text-[13px] font-semibold">
            Customer ordered at
            <input
              type="time"
              value={orderedClock}
              onChange={(event) => setOrderedClock(event.target.value)}
              className="h-11 w-full rounded-md border border-border bg-background px-3 text-[15px]"
            />
          </label>
          {timeError && (
            <p role="alert" className="text-[13px] text-destructive">
              {timeError}
            </p>
          )}
          <DialogFooter>
            <Btn onClick={() => setTiming(null)} disabled={operationBusy}>
              {timing?.asked ? "Just now" : "Keep time"}
            </Btn>
            <Btn
              variant="primary"
              onClick={() => void saveTime()}
              disabled={operationBusy || !orderedClock}
            >
              Save time
            </Btn>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel {selectedOrder?.id ?? "order"}</DialogTitle>
            <DialogDescription>
              {cancelBlocked
                ? `${cancelBlocked}.`
                : moneyTaken
                  ? `The customer already paid ${taken}. ${
                      !moneyTaken.needsReference
                        ? "Give it back in cash from the drawer."
                        : moneyTaken.cashMinor > 0
                          ? `Give back ${inMajor(moneyTaken.cashMinor)} in cash, send ${inMajor(moneyTaken.amountMinor - moneyTaken.cashMinor)}, then enter its code.`
                          : "Send it back first, then enter the code."
                    }`
                  : "The kitchen is told to stop, and an unpaid bill is closed. If money was taken, refund it first."}
            </DialogDescription>
          </DialogHeader>
          {moneyTaken?.needsReference && !cancelBlocked && (
            <label className="grid gap-1 text-[13px] font-semibold">
              Code of the money sent back
              <input
                value={returnCode}
                onChange={(event) => setReturnCode(event.target.value)}
                maxLength={120}
                autoComplete="off"
                className="h-10 w-full rounded-md border border-border bg-background px-3 text-[13px] uppercase outline-none focus:border-primary"
              />
            </label>
          )}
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
          {cancelError && (
            <p role="alert" className="text-[13px] text-destructive">
              {cancelError}
            </p>
          )}
          <DialogFooter>
            <Btn onClick={() => setCancelOpen(false)} disabled={operationBusy}>
              Keep order
            </Btn>
            <Btn
              variant="primary"
              onClick={() => void confirmCancellation()}
              disabled={
                operationBusy ||
                !cancelReason.trim() ||
                Boolean(cancelBlocked) ||
                Boolean(moneyTaken?.needsReference && returnCode.trim().length < 3)
              }
            >
              {operationBusy
                ? "Cancelling..."
                : moneyTaken && !cancelBlocked
                  ? `Give back ${taken} and cancel`
                  : "Confirm cancellation"}
            </Btn>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
