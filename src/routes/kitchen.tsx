import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { Panel, PanelHead, Status } from "@/components/app/ui";
import { kitchenDisplayAvailability } from "@/kitchen/kds-availability";
import { canAccessPath } from "@/platform/module-access-registry";
import { formatDateTime } from "@/lib/currency";
import { businessDateForTimestamp } from "@/lib/business-date";
import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { useAppContext } from "@/lib/app-context";
import { useOperationalMenu } from "@/hooks/use-operational-menu";
import { useSerametPrintQueue } from "@/hooks/use-seramet-print-queue";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { UpcomingScheduledOrders } from "@/components/app/UpcomingScheduledOrders";
import { resolvePosTimeZone } from "@/lib/pos-workflow";
import type { OrderForPrint, PrintJob, ProductionStation } from "@/lib/seramet-print-service";
import type { TransactionOrder } from "@/lib/transaction-engine";
import {
  buildKitchenTickets,
  hasLeftKitchen,
  nextForwardKitchenState,
  shouldShowKitchenOrder,
  type KitchenSlaState,
  type KitchenState,
  type KitchenTicket,
} from "@/kitchen/kds-model";
import { permissions } from "@/platform/permissions";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/kitchen")({
  head: () => ({
    meta: [
      { title: "Kitchen Display - Seramet" },
      {
        name: "description",
        content: "Full-screen kitchen display with station queues, SLA ageing and print recovery.",
      },
      { property: "og:title", content: "Kitchen Display - Seramet" },
      {
        property: "og:description",
        content: "Configured station queues, production lifecycle and real KOT print recovery.",
      },
    ],
  }),
  component: KDS,
});

const kdsCols: KitchenState[] = ["NEW", "PREPARING", "READY"];

function urgency(state: KitchenSlaState) {
  if (state === "LATE") return "border-danger/50 bg-danger-soft";
  if (state === "APPROACHING") return "border-warning/50 bg-warning-soft";
  return "border-border bg-card";
}

function KDS() {
  const { activeTenantId, branchId, isAllBranches, platformState, currentUser } = useAppContext();
  const availability = kitchenDisplayAvailability(
    platformState.branches,
    activeTenantId,
    branchId,
    isAllBranches,
  );
  const [history, setHistory] = useState(false);
  if (availability !== "ENABLED") {
    return <KitchenDisplayUnavailable reason={availability} />;
  }
  // A fresh screen for each view: active work loads open records only, the history everything.
  return (
    <ActiveKDS
      key={`${activeTenantId}:${branchId}:${currentUser.id}:${history}`}
      history={history}
      setHistory={setHistory}
    />
  );
}

function KitchenDisplayUnavailable({
  reason,
}: {
  reason: "DISABLED" | "UNCONFIGURED" | "SELECT_BRANCH";
}) {
  const { branchLabel, moduleAccess } = useAppContext();
  return (
    <AppShell title="Kitchen Display" subtitle={branchLabel}>
      <Panel>
        <PanelHead
          title={reason === "SELECT_BRANCH" ? "Select a branch" : "Kitchen display unavailable"}
        />
        <div className="space-y-3 p-4 text-sm">
          <p className="text-muted-foreground">
            {reason === "SELECT_BRANCH"
              ? "Choose a specific branch using the branch selector to open its kitchen display."
              : reason === "DISABLED"
                ? "This branch sends kitchen orders to printers rather than a kitchen screen. Existing orders and printer recovery remain available."
                : "The kitchen display configuration is not available. Ask an authorised manager to check the branch setup."}
          </p>
          <div className="flex flex-wrap gap-2">
            {canAccessPath(moduleAccess, "/seramet-printers") && (
              <Link
                to="/seramet-printers"
                className="inline-flex h-9 items-center rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground"
              >
                Printers &amp; Devices
              </Link>
            )}
            {canAccessPath(moduleAccess, "/") && (
              <Link
                to="/"
                className="inline-flex h-9 items-center rounded-md border border-border px-3 text-sm font-semibold"
              >
                Dashboard
              </Link>
            )}
          </div>
        </div>
      </Panel>
    </AppShell>
  );
}

function ActiveKDS({
  history,
  setHistory,
}: {
  history: boolean;
  setHistory: (value: boolean) => void;
}) {
  const {
    activeTenantId,
    branch,
    branchId,
    branchLabel,
    moduleAccess,
    currentUser,
    hasPermission,
    matchesBranch,
    platformState,
    role,
  } = useAppContext();
  const { state, mutate, backendStatus, pendingSyncCount, offlineStorageAvailable } =
    useTransactionEngine({ records: history ? "all" : "open" });
  const { items: menuItems } = useOperationalMenu({
    tenantId: activeTenantId,
    branchId,
    userId: currentUser.id,
    userName: currentUser.name,
    role,
  });
  const {
    profile,
    configurationError,
    jobs: printJobs,
    sendKitchenTickets,
    retryJob,
  } = useSerametPrintQueue(branchId);
  const tenantRecord = platformState.tenants.find((item) => item.id === activeTenantId);
  const kitchenTimeZone = resolvePosTimeZone(
    platformState.branches.find((item) => item.id === branchId)?.timezone,
    tenantRecord?.timezone,
    tenantRecord?.countryCode,
    tenantRecord?.defaultCurrency,
  );
  const [clock, setClock] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [historyDate, setHistoryDate] = useState("");
  useEffect(() => {
    const update = () => {
      if (!document.hidden) setClock(Date.now());
    };
    const timer = window.setInterval(update, 30_000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  const cutoff = branchCutoffMinutes(
    platformState.branches.find((item) => item.tenantId === activeTenantId && item.id === branchId),
  );
  const today = businessDateForTimestamp(new Date(clock), kitchenTimeZone, cutoff);
  const ticketDay = (ticket: KitchenTicket) =>
    businessDateForTimestamp(ticket.startedAt, kitchenTimeZone, cutoff);
  const closedDays = new Set(
    (state.paymentOperations?.dayCloses ?? [])
      .filter((day) => day.branchId === branchId && day.status === "CLOSED")
      .map((day) => day.businessDate),
  );
  const [selectedStation, setSelectedStation] = useState("ALL");
  const [notice, setNotice] = useState("");
  const [recallTicketId, setRecallTicketId] = useState("");
  const [recallReason, setRecallReason] = useState("");

  const configuredStations = useMemo(
    () =>
      platformState.stations.filter(
        (station) =>
          station.tenantId === activeTenantId && station.branchId === branchId && station.active,
      ),
    [activeTenantId, branchId, platformState.stations],
  );

  const rows = useMemo(
    () =>
      state.orders
        .filter((order) => matchesBranch(order.branchId ?? order.branch))
        .filter((order) => history || shouldShowKitchenOrder(order))
        .flatMap((order) => buildKitchenTickets(order, configuredStations, menuItems, clock))
        .filter((ticket) => hasLeftKitchen(ticket, clock, kitchenTimeZone, cutoff) === history)
        .sort((a, b) => b.ageMinutes - a.ageMinutes),
    [
      configuredStations,
      matchesBranch,
      menuItems,
      state.orders,
      clock,
      history,
      kitchenTimeZone,
      cutoff,
    ],
  );

  const stations = useMemo(
    () =>
      [...new Map(rows.map((ticket) => [ticket.station, ticket.stationLabel])).entries()].sort(
        (a, b) => a[1].localeCompare(b[1]),
      ),
    [rows],
  );
  const visibleRows = rows.filter(
    (ticket) =>
      (selectedStation === "ALL" || ticket.station === selectedStation) &&
      (!history || !historyDate || ticketDay(ticket) === historyDate),
  );

  const hasKdsWorkflow =
    profile?.kitchenMode === "KDS_ONLY" || profile?.kitchenMode === "KDS_AND_PRINTER";
  const canPrintProduction = profile?.kitchenMode === "KDS_AND_PRINTER";
  const canOperate =
    hasKdsWorkflow &&
    (backendStatus === "synced" || (backendStatus === "offline" && offlineStorageAvailable)) &&
    hasPermission(permissions.kitchenOperate) &&
    !history;
  const canReviewPrint = canAccessPath(moduleAccess, "/seramet-printers");
  const mayOperate = (ticket: KitchenTicket) => canOperate && !closedDays.has(ticketDay(ticket));
  // Forward station updates already have a durable, device-verified offline replay contract.
  // Recalling a completed step is a corrective action and still requires the server.
  const canRecall =
    canOperate && backendStatus === "synced" && hasPermission(permissions.productionAdjust);

  const timedRows = visibleRows.filter(
    (ticket) =>
      ticket.state !== "READY" &&
      ticket.state !== "SERVED" &&
      ticketDay(ticket) === today &&
      !closedDays.has(today),
  );
  const counts = {
    onTime: timedRows.filter((ticket) => ticket.slaState === "ON_TIME").length,
    approaching: timedRows.filter((ticket) => ticket.slaState === "APPROACHING").length,
    late: timedRows.filter((ticket) => ticket.slaState === "LATE").length,
    untargeted: timedRows.filter((ticket) => ticket.slaState === "UNTARGETED").length,
  };
  const columns = history
    ? [
        {
          key: "SERVED",
          label: "Served",
          tickets: visibleRows.filter((ticket) => ticket.state === "SERVED"),
        },
        {
          key: "UNSERVED",
          label: "Not marked served",
          tickets: visibleRows.filter((ticket) => ticket.state !== "SERVED"),
        },
      ]
    : kdsCols.map((state) => ({
        key: state,
        label: state,
        tickets: visibleRows.filter((ticket) => ticket.state === state),
      }));
  const updateTicket = async (ticket: KitchenTicket, recall = false) => {
    const next = recall ? "PREPARING" : nextForwardKitchenState(ticket.state);
    if (
      !mayOperate(ticket) ||
      lock.current ||
      !next ||
      (recall && (!canRecall || ticket.state !== "READY" || recallReason.trim().length < 4))
    )
      return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      const result = recall
        ? await mutate("recallProductionStation", {
            orderId: ticket.orderId,
            station: ticket.station,
            reason: recallReason.trim(),
          })
        : await mutate("setProductionStationStatus", {
            orderId: ticket.orderId,
            station: ticket.station,
            status: next,
          });
      const saved = result?.state?.orders.find((order) => order.id === ticket.orderId);
      const updated =
        saved &&
        buildKitchenTickets(saved, configuredStations, menuItems).find(
          (row) => row.station === ticket.station,
        );
      if (!updated || updated.state !== next)
        throw new Error("Kitchen update not confirmed. Check the ticket before retrying.");
      // The engine queues allowlisted forward transitions before applying local state.
      // The pending-sync indicator distinguishes them from server-confirmed changes.
      if (result && "offline" in result && result.offline) {
        if (recall) throw new Error("Recall requires an online connection.");
        return;
      }
      if (recall) {
        setRecallTicketId("");
        setRecallReason("");
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Kitchen update failed.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  const reprintTicket = (_ticket: KitchenTicket) => {
    window.location.assign("/seramet-printers");
  };

  const retryTicketPrint = (_ticket: KitchenTicket) => {
    window.location.assign("/seramet-printers");
  };

  if (!hasKdsWorkflow) return <KitchenDisplayUnavailable reason="UNCONFIGURED" />;

  return (
    <AppShell bare>
      <div className="border-b border-border bg-card px-4 py-3">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[16px] font-extrabold tracking-tight">Kitchen display</h1>
              {backendStatus === "offline" || backendStatus === "error" ? (
                <Status className="bg-warning-soft text-warning">Offline</Status>
              ) : null}
              {pendingSyncCount > 0 && (
                <Status className="bg-warning-soft text-warning">
                  {pendingSyncCount} pending sync
                </Status>
              )}
            </div>
            <p className="mt-1 text-[12px] text-muted-foreground">
              {branchLabel} · {visibleRows.length} {history ? "past" : "open"} tickets
              {history && backendStatus === "loading" ? " · loading" : ""}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-[12px] font-semibold">
            <span className="text-success">{counts.onTime} on time</span>
            <span className="text-warning">{counts.approaching} approaching</span>
            <span className="text-danger">{counts.late} late</span>
            {counts.untargeted > 0 && (
              <span className="text-muted-foreground">{counts.untargeted} without target</span>
            )}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <StationFilter active={!history} label="Active" onClick={() => setHistory(false)} />
          <StationFilter active={history} label="History" onClick={() => setHistory(true)} />
          {history && (
            <label className="text-xs">
              Ticket date{" "}
              <input
                type="date"
                value={historyDate}
                onChange={(event) => setHistoryDate(event.target.value)}
              />
            </label>
          )}
          {history && <span className="text-xs text-muted-foreground">Loaded records only</span>}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <StationFilter
            active={selectedStation === "ALL"}
            label="All stations"
            onClick={() => setSelectedStation("ALL")}
          />
          {stations.map(([code, label]) => (
            <StationFilter
              key={code}
              active={selectedStation === code}
              label={label}
              onClick={() => setSelectedStation(code)}
            />
          ))}
        </div>
      </div>

      {(notice || configurationError) && (
        <div className="mx-3 mt-3 rounded-md border border-border bg-secondary/60 px-3 py-2 text-[12px] text-muted-foreground">
          {notice ||
            (configurationError === "Kitchen operating mode is not configured"
              ? "Choose how orders reach the kitchen on the Printers page, next to What prints where."
              : configurationError)}
        </div>
      )}

      <div className="mx-3 mt-3 empty:hidden">
        <UpcomingScheduledOrders
          orders={state.orders}
          branchId={branchId}
          timeZone={kitchenTimeZone}
        />
      </div>

      <div className="grid gap-3 p-3 md:grid-cols-3">
        {columns.map(({ key: column, label, tickets }) => (
          <div key={column} className="rounded-xl bg-secondary/50 p-2">
            <div className="flex items-center justify-between px-2 py-2">
              <h2 className="text-[12px] font-bold uppercase tracking-[0.12em]">{label}</h2>
              <span className="num rounded bg-card px-1.5 text-[12px] font-bold">
                {tickets.length}
              </span>
            </div>
            <div className="space-y-2">
              {tickets.map((ticket) => (
                <KitchenTicketCard
                  key={ticket.id}
                  ticket={ticket}
                  order={state.orders.find((order) => order.id === ticket.orderId)}
                  printJob={latestPhysicalPrintJob(printJobs, ticket)}
                  canPrint={Boolean(canPrintProduction) && canReviewPrint && !history}
                  canOperate={mayOperate(ticket) && !busy}
                  canRecall={canRecall && mayOperate(ticket) && !busy}
                  timeZone={kitchenTimeZone}
                  historical={ticketDay(ticket) !== today || closedDays.has(ticketDay(ticket))}
                  inHistory={history}
                  recalling={recallTicketId === ticket.id}
                  recallReason={recallReason}
                  onRecallReason={setRecallReason}
                  onBeginRecall={() => {
                    setRecallTicketId(ticket.id);
                    setRecallReason("");
                  }}
                  onCancelRecall={() => {
                    setRecallTicketId("");
                    setRecallReason("");
                  }}
                  onConfirmRecall={() => void updateTicket(ticket, true)}
                  onAdvance={() => void updateTicket(ticket)}
                  onReprint={() => reprintTicket(ticket)}
                  onRetryPrint={() => retryTicketPrint(ticket)}
                />
              ))}
              {tickets.length === 0 && <EmptyQueue />}
            </div>
          </div>
        ))}
      </div>
    </AppShell>
  );
}

function KitchenTicketCard({
  ticket,
  order,
  printJob,
  canPrint,
  canOperate,
  canRecall,
  timeZone,
  historical,
  inHistory,
  recalling,
  recallReason,
  onRecallReason,
  onBeginRecall,
  onCancelRecall,
  onConfirmRecall,
  onAdvance,
  onReprint,
  onRetryPrint,
}: {
  ticket: KitchenTicket;
  order?: TransactionOrder;
  printJob?: PrintJob;
  canPrint: boolean;
  canOperate: boolean;
  canRecall: boolean;
  timeZone: string;
  historical: boolean;
  inHistory: boolean;
  recalling: boolean;
  recallReason: string;
  onRecallReason: (value: string) => void;
  onBeginRecall: () => void;
  onCancelRecall: () => void;
  onConfirmRecall: () => void;
  onAdvance: () => void;
  onReprint: () => void;
  onRetryPrint: () => void;
}) {
  const next = nextForwardKitchenState(ticket.state);
  const printBusy = Boolean(
    printJob && ["Queued", "Sending", "Retrying"].includes(printJob.status),
  );
  return (
    <article
      className={cn(
        "rounded-lg border p-3",
        urgency(
          historical || ticket.state === "READY" || ticket.state === "SERVED"
            ? "UNTARGETED"
            : ticket.slaState,
        ),
      )}
    >
      <div className="flex items-baseline justify-between gap-3">
        <span className="truncate text-[15px] font-extrabold">
          {ticket.table.startsWith("ORDER") ? ticket.table : `TABLE ${ticket.table}`}
        </span>
        <span className="num shrink-0 text-[13px] font-bold">{ticket.orderId}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <Status>{ticket.stationLabel}</Status>
        {!ticket.stationConfigured && <Status>Unmapped station</Status>}
        {ticket.paymentStatus === "PAID" && <Status>Paid - production open</Status>}
        {printJob && <Status>{printJob.status}</Status>}
      </div>
      <div className="mt-2 flex items-baseline justify-between text-[11px] text-muted-foreground">
        <span>{formatDateTime(ticket.startedAt, undefined, undefined, timeZone)}</span>
        <span className="num font-bold text-foreground">
          {historical
            ? ticket.state === "SERVED"
              ? "Historical"
              : inHistory
                ? "Not marked served"
                : "Earlier / closed day · review"
            : ticket.state === "READY" || ticket.state === "SERVED"
              ? "Preparation complete"
              : `${ticket.ageMinutes} min${ticket.targetMinutes ? ` / ${ticket.targetMinutes}` : ""}`}
        </span>
      </div>
      <ul className="mt-2.5 space-y-2 border-t border-border pt-2.5 text-[14px] font-semibold">
        {ticket.items.map((item) => (
          <li key={item.id}>
            <div>{item.label}</div>
            {item.note && (
              <div className="mt-0.5 rounded bg-card px-2 py-1 text-[11px] font-semibold text-danger">
                {item.note}
              </div>
            )}
          </li>
        ))}
      </ul>
      {ticket.orderNote && (
        <p className="mt-2 rounded bg-card px-2 py-1 text-[11px] font-bold uppercase tracking-wide text-danger">
          {ticket.orderNote}
        </p>
      )}
      {!order && (
        <p className="mt-2 text-[11px] font-semibold text-danger">Source order unavailable.</p>
      )}
      {printJob?.failureReason && (
        <p className="mt-2 rounded bg-danger-soft px-2 py-1 text-[11px] text-danger">
          {printJob.failureReason}
        </p>
      )}

      {recalling ? (
        <div className="mt-3 space-y-2 rounded-md border border-warning/40 bg-card p-2">
          <label className="grid gap-1 text-[11px] font-semibold">
            Rework reason
            <input
              value={recallReason}
              onChange={(event) => onRecallReason(event.target.value)}
              placeholder="e.g. overcooked, wrong modifier"
              className="h-9 rounded-md border border-border bg-background px-2 text-[12px]"
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={onCancelRecall}
              className="h-9 rounded-md border border-border bg-card text-[12px] font-semibold"
            >
              Cancel
            </button>
            <button
              onClick={onConfirmRecall}
              disabled={!canRecall || recallReason.trim().length < 4}
              className="h-9 rounded-md bg-warning text-[12px] font-semibold text-warning-foreground disabled:opacity-50"
            >
              Start rework
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-3 grid grid-cols-2 gap-2">
          {next && !inHistory ? (
            <button
              onClick={onAdvance}
              disabled={!canOperate}
              className="h-10 rounded-md bg-primary text-[13px] font-semibold text-primary-foreground disabled:opacity-50"
            >
              {next === "PREPARING" ? "Start" : next === "READY" ? "Ready" : "Served"}
            </button>
          ) : (
            <div />
          )}
          {ticket.state === "READY" && canRecall ? (
            <button
              onClick={onBeginRecall}
              className="h-10 rounded-md border border-warning/50 bg-card text-[13px] font-semibold text-warning"
            >
              Recall / rework
            </button>
          ) : canPrint ? (
            <button
              onClick={printJob?.status === "Failed" ? onRetryPrint : onReprint}
              disabled={printBusy}
              className="h-10 rounded-md border border-border bg-card text-[13px] font-semibold disabled:opacity-50"
            >
              {printBusy
                ? "Printing..."
                : printJob?.status === "Failed"
                  ? "Review print"
                  : "Review print"}
            </button>
          ) : null}
        </div>
      )}
      {ticket.state === "READY" && canRecall && canPrint && !recalling && (
        <button
          onClick={printJob?.status === "Failed" ? onRetryPrint : onReprint}
          disabled={printBusy}
          className="mt-2 h-9 w-full rounded-md border border-border bg-card text-[12px] font-semibold disabled:opacity-50"
        >
          {printBusy
            ? "Printing..."
            : printJob?.status === "Failed"
              ? "Review print"
              : "Review print"}
        </button>
      )}
    </article>
  );
}

function StationFilter({
  active,
  label,
  onClick,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "rounded-full border px-3 py-1 text-[11px] font-semibold",
        active ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card",
      )}
    >
      {label}
    </button>
  );
}

function EmptyQueue() {
  return (
    <div className="rounded-lg border border-dashed border-border p-4 text-center text-[12px] text-muted-foreground">
      No tickets right now.
    </div>
  );
}

function latestPhysicalPrintJob(jobs: PrintJob[], ticket: KitchenTicket) {
  return jobs
    .filter(
      (job) =>
        job.orderId === ticket.orderId &&
        job.productionStation === ticket.station &&
        (job.kitchenDelivery === "PRODUCTION_PRINT" || job.kitchenDelivery === "POS_FRONT_PRINT"),
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
}

function printOrderForTicket(
  order: TransactionOrder,
  ticket: KitchenTicket,
  branchName: string,
  branchId: string,
  requestedBy: string,
): OrderForPrint {
  return {
    orderId: order.id,
    branch: branchName,
    terminalId: `KDS-${branchId}`,
    ...(order.table ? { table: order.table } : {}),
    orderType: order.channel,
    requestedBy,
    cashier: order.cashier,
    waiter: order.waiter ?? order.cashier,
    createdAt: order.createdAt,
    customer: order.customer,
    ...(order.kitchenNote ? { kitchenNote: order.kitchenNote } : {}),
    lines: order.lines
      .filter(
        (line) =>
          line.productionStation === ticket.station && line.productionStatus !== "CANCELLED",
      )
      .map((line) => ({
        id: line.id,
        name: line.name,
        category: line.category,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        productionStation: ticket.station as ProductionStation,
        ...(line.itemNote ? { itemNote: line.itemNote } : {}),
      })),
    subtotal: order.subtotal,
    tax: order.tax,
    total: order.total,
  };
}
