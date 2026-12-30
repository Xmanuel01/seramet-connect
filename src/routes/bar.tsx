import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Martini } from "lucide-react";
import { AppShell } from "@/components/app/AppShell";
import { Metric, Panel, PanelHead, Status, TD } from "@/components/app/ui";
import { DataTable } from "@/components/app/Tabs";
import { formatDateTime } from "@/lib/currency";
import { useAppContext } from "@/lib/app-context";
import { useOperationalMenu } from "@/hooks/use-operational-menu";
import { useSerametPrintQueue } from "@/hooks/use-seramet-print-queue";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import type { PrintJob } from "@/lib/seramet-print-service";
import { businessDateForTimestamp } from "@/lib/business-date";
import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { canAccessPath } from "@/platform/module-access-registry";
import {
  buildKitchenTickets,
  configuredStation,
  hasLeftKitchen,
  nextForwardKitchenState,
  shouldShowKitchenOrder,
  type KitchenTicket,
} from "@/kitchen/kds-model";
import { permissions } from "@/platform/permissions";

export const Route = createFileRoute("/bar")({
  head: () => ({
    meta: [
      { title: "Bar - Seramet" },
      {
        name: "description",
        content:
          "Authoritative bar production queue with payment-independent ticketing, SLA ageing and print recovery.",
      },
    ],
  }),
  component: BarModule,
});

function BarModule() {
  const [history, setHistory] = useState(false);
  const { activeTenantId, branchId, currentUser, isAllBranches } = useAppContext();
  if (isAllBranches) {
    return (
      <AppShell title="Bar">
        <p className="p-4 text-sm text-muted-foreground">
          Select a branch to manage its bar orders.
        </p>
      </AppShell>
    );
  }
  // A fresh screen for each view: active work loads open records only, the history everything.
  return (
    <BarWorkspace
      key={`${activeTenantId}:${branchId}:${currentUser.id}:${history}`}
      history={history}
      setHistory={setHistory}
    />
  );
}

function BarWorkspace({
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
    branchRecords,
    timeZone,
    moduleAccess,
    currentUser,
    hasPermission,
    matchesBranch,
    platformState,
    role,
  } = useAppContext();
  const { state, mutate, backendStatus } = useTransactionEngine({
    records: history ? "all" : "open",
  });
  const { items: menuItems } = useOperationalMenu({
    tenantId: activeTenantId,
    branchId,
    userId: currentUser.id,
    userName: currentUser.name,
    role,
  });
  const { profile, configurationError, jobs: printJobs } = useSerametPrintQueue(branchId);
  const [notice, setNotice] = useState("");
  const [clock, setClock] = useState(() => Date.now());
  const [busyId, setBusyId] = useState("");
  const actionLock = useRef(false);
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
  const branchRecord = branchRecords.find((item) => item.id === branchId);
  const zone = branchRecord?.timezone ?? timeZone;
  const cutoff = branchCutoffMinutes(branchRecord);
  const today = businessDateForTimestamp(new Date(clock), zone, cutoff);
  const ticketDay = (ticket: KitchenTicket) =>
    businessDateForTimestamp(ticket.startedAt, zone, cutoff);
  const closedDays = new Set(
    (state.paymentOperations?.dayCloses ?? [])
      .filter((day) => day.branchId === branchId && day.status === "CLOSED")
      .map((day) => day.businessDate),
  );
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

  const isBarStation = useCallback(
    (station: string) => {
      const configured = configuredStation(configuredStations, station);
      return configured
        ? ["BAR", "COFFEE"].includes(configured.stationType)
        : normalizeStation(station) === "BAR";
    },
    [configuredStations],
  );
  const drinks = useMemo(
    () =>
      menuItems.filter(
        (product) =>
          isBarStation(product.productionStation ?? "") &&
          product.branchAvailability?.[branch] !== false,
      ),
    [branch, menuItems, isBarStation],
  );

  const allBarTickets = useMemo(
    () =>
      state.orders
        .filter((order) => matchesBranch(order.branchId ?? order.branch))
        .filter((order) => history || shouldShowKitchenOrder(order))
        .flatMap((order) => buildKitchenTickets(order, configuredStations, menuItems, clock))
        .filter((ticket) => isBarStation(ticket.station))
        .sort((a, b) => b.ageMinutes - a.ageMinutes),
    [configuredStations, matchesBranch, menuItems, state.orders, clock, history, isBarStation],
  );

  const hasLeft = (ticket: KitchenTicket) => hasLeftKitchen(ticket, clock, zone, cutoff);
  const barTickets = allBarTickets.filter((ticket) => !hasLeft(ticket));
  const visibleTickets = history
    ? allBarTickets.filter(
        (ticket) => hasLeft(ticket) && (!historyDate || ticketDay(ticket) === historyDate),
      )
    : barTickets;
  const ordersById = useMemo(
    () => new Map(state.orders.map((order) => [order.id, order])),
    [state.orders],
  );
  const barJobs = useMemo(
    () =>
      printJobs
        .filter(
          (job) => isBarStation(job.productionStation ?? "") || job.documentType === "BAR_TICKET",
        )
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [printJobs, isBarStation],
  );

  const barModuleEnabled = Boolean(profile?.capabilities.BAR_MODULE);
  const backendWritable = backendStatus === "synced";
  const canOperate =
    barModuleEnabled && backendWritable && hasPermission(permissions.kitchenOperate);
  const canRecall = canOperate && hasPermission(permissions.productionAdjust);
  const canPrintProduction =
    Boolean(profile) && profile?.kitchenMode !== "KDS_ONLY" && profile?.kitchenMode !== undefined;

  const activeOrderIds = new Set(barTickets.map((ticket) => ticket.orderId));
  const activePrintJobs = barJobs.filter((job) => activeOrderIds.has(job.orderId));
  const printQueueCount = activePrintJobs.filter((job) =>
    ["Queued", "Sending", "Retrying"].includes(job.status),
  ).length;
  const printFailureCount = activePrintJobs.filter((job) => job.status === "Failed").length;
  const lateCount = barTickets.filter(
    (ticket) =>
      ticketDay(ticket) === today &&
      !closedDays.has(today) &&
      ticket.state !== "READY" &&
      ticket.slaState === "LATE",
  ).length;
  const mayOperate = (ticket: KitchenTicket) =>
    canOperate && !history && !closedDays.has(ticketDay(ticket));
  const canReviewPrint = canAccessPath(moduleAccess, "/seramet-printers");

  const moveTicket = async (ticket: KitchenTicket) => {
    const next = nextForwardKitchenState(ticket.state);
    if (!mayOperate(ticket) || !next || actionLock.current) return;
    actionLock.current = true;
    setBusyId(ticket.id);
    setNotice("");
    try {
      const result = await mutate("setProductionStationStatus", {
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
      if (!updated || updated.state !== next || (result && "offline" in result && result.offline))
        throw new Error("Bar update not confirmed. Check the ticket before trying again.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Bar status could not be updated.");
    } finally {
      actionLock.current = false;
      setBusyId("");
    }
  };

  const recallTicket = async (ticket: KitchenTicket) => {
    if (
      !canRecall ||
      !mayOperate(ticket) ||
      ticket.state !== "READY" ||
      recallReason.trim().length < 4 ||
      actionLock.current
    )
      return;
    actionLock.current = true;
    setBusyId(ticket.id);
    setNotice("");
    try {
      const result = await mutate("recallProductionStation", {
        orderId: ticket.orderId,
        station: ticket.station,
        reason: recallReason.trim(),
      });
      const saved = result?.state?.orders.find((order) => order.id === ticket.orderId);
      const updated =
        saved &&
        buildKitchenTickets(saved, configuredStations, menuItems).find(
          (row) => row.station === ticket.station,
        );
      if (
        !updated ||
        updated.state !== "PREPARING" ||
        (result && "offline" in result && result.offline)
      )
        throw new Error("Recall not confirmed. Check the ticket before trying again.");
      setRecallTicketId("");
      setRecallReason("");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Bar ticket could not be recalled.");
    } finally {
      actionLock.current = false;
      setBusyId("");
    }
  };

  return (
    <AppShell title="Bar" subtitle={branchLabel}>
      {(notice || configurationError || !barModuleEnabled || !backendWritable) && (
        <div className="mb-4 rounded-md border border-border bg-secondary/60 px-3 py-2 text-[12px] text-muted-foreground">
          {notice ||
            (configurationError
              ? "Bar configuration could not be loaded. Contact your supervisor."
              : !barModuleEnabled
                ? "The bar screen is not enabled for this branch. Contact your supervisor."
                : "Connection unavailable. Order updates are temporarily disabled.")}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Metric label="Drink items" value={drinks.length} />
        <Metric label="Open tickets" value={barTickets.length} />
        <Metric label="Late tickets" value={lateCount} invert />
        <Metric label="Queued prints" value={printQueueCount} />
        <Metric label="Print failures" value={printFailureCount} invert />
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        <Panel>
          <PanelHead
            title={history ? "Past tickets" : "Bar orders"}
            right={<Martini className="h-4 w-4 text-primary" />}
          />
          <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3 text-sm">
            <button
              type="button"
              aria-pressed={!history}
              onClick={() => setHistory(false)}
              className={!history ? "font-semibold text-primary" : "text-muted-foreground"}
            >
              Active
            </button>
            <button
              type="button"
              aria-pressed={history}
              onClick={() => setHistory(true)}
              className={history ? "font-semibold text-primary" : "text-muted-foreground"}
            >
              History
            </button>
            {history && (
              <label className="text-xs">
                Ticket date{" "}
                <input
                  type="date"
                  value={historyDate}
                  onChange={(event) => setHistoryDate(event.target.value)}
                  className="rounded border border-border bg-card p-1"
                />
              </label>
            )}
            {history && <span className="text-xs text-muted-foreground">Loaded records only</span>}
          </div>
          <DataTable
            cols={[
              "Ticket / date",
              "Table / channel",
              "Preparation",
              "Items",
              "Payment",
              "Status",
              "Print",
            ]}
          >
            {visibleTickets.map((ticket) => {
              const order = ordersById.get(ticket.orderId);
              const latestPrint = latestPhysicalBarPrintJob(barJobs, ticket);
              const recalling = recallTicketId === ticket.id;
              const next = nextForwardKitchenState(ticket.state);

              return (
                <tr key={ticket.id} className="align-top hover:bg-secondary/50">
                  <TD>
                    <div className="num font-semibold">{ticket.orderId}</div>
                    <div className="mt-1 text-[11px] text-muted-foreground">
                      {formatDateTime(ticket.startedAt, undefined, undefined, zone)}
                    </div>
                  </TD>
                  <TD>
                    <div className="font-semibold">{ticket.table}</div>
                    <div className="mt-1 text-[11px] text-muted-foreground">
                      {order?.channel ?? "Unknown channel"}
                    </div>
                  </TD>
                  <TD>
                    {ticketDay(ticket) !== today || closedDays.has(ticketDay(ticket)) ? (
                      <span className="text-xs text-muted-foreground">
                        {ticket.state === "SERVED"
                          ? "Historical ticket"
                          : history
                            ? "Not marked served"
                            : "Earlier / closed day · review"}
                      </span>
                    ) : ticket.state === "READY" || ticket.state === "SERVED" ? (
                      <span className="text-xs text-muted-foreground">Preparation complete</span>
                    ) : (
                      <>
                        <div className="num">{ticket.ageMinutes} min</div>
                        <div className="mt-1">
                          <Status>{ticket.slaState.replaceAll("_", " ")}</Status>
                        </div>
                      </>
                    )}
                  </TD>
                  <TD>
                    <div className="space-y-1">
                      {ticket.items.map((item) => (
                        <div key={item.id}>
                          <div className="font-semibold">{item.label}</div>
                          {item.note && (
                            <div className="text-[11px] text-muted-foreground">“{item.note}”</div>
                          )}
                        </div>
                      ))}
                      {ticket.orderNote && (
                        <div className="mt-2 rounded-md border border-border bg-secondary/50 px-2 py-1 text-[11px]">
                          “{ticket.orderNote}”
                        </div>
                      )}
                    </div>
                  </TD>
                  <TD>
                    <Status>{ticket.paymentStatus}</Status>
                  </TD>
                  <TD>
                    <div className="space-y-2">
                      <Status>{ticket.state}</Status>
                      {next && !history && (
                        <button
                          className="block text-[11px] font-semibold text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                          disabled={!mayOperate(ticket) || !!busyId}
                          onClick={() => void moveTicket(ticket)}
                        >
                          {nextActionLabel(ticket.state)}
                        </button>
                      )}
                      {ticket.state === "READY" &&
                        canRecall &&
                        mayOperate(ticket) &&
                        !recalling && (
                          <button
                            className="block text-[11px] font-semibold text-muted-foreground hover:text-foreground"
                            onClick={() => {
                              setRecallTicketId(ticket.id);
                              setRecallReason("");
                            }}
                          >
                            Recall
                          </button>
                        )}
                      {recalling && (
                        <div className="min-w-[180px] space-y-1">
                          <input
                            className="w-full rounded-md border border-border bg-background px-2 py-1 text-[11px]"
                            value={recallReason}
                            onChange={(event) => setRecallReason(event.target.value)}
                            placeholder="Reason for recall"
                          />
                          <div className="flex gap-2">
                            <button
                              className="text-[11px] font-semibold text-primary disabled:opacity-50"
                              disabled={
                                recallReason.trim().length < 4 || !!busyId || !mayOperate(ticket)
                              }
                              onClick={() => void recallTicket(ticket)}
                            >
                              Confirm
                            </button>
                            <button
                              className="text-[11px] font-semibold text-muted-foreground"
                              onClick={() => {
                                setRecallTicketId("");
                                setRecallReason("");
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </TD>
                  <TD>
                    <div className="space-y-2">
                      <Status>
                        {latestPrint?.status ??
                          (canPrintProduction ? "No print recorded" : "Not required")}
                      </Status>
                      {canPrintProduction && canReviewPrint && (
                        <Link
                          to="/seramet-printers"
                          className="block text-[11px] font-semibold text-primary hover:underline"
                        >
                          Print recovery
                        </Link>
                      )}
                      {latestPrint?.status === "Failed" && !canReviewPrint && (
                        <span className="text-[11px] text-danger">
                          Print failed. Ask your supervisor.
                        </span>
                      )}
                    </div>
                  </TD>
                </tr>
              );
            })}
            {visibleTickets.length === 0 && (
              <tr>
                <TD className="text-muted-foreground" colSpan={7}>
                  {history ? "No served tickets in loaded records." : "No active bar orders."}
                </TD>
              </tr>
            )}
          </DataTable>
        </Panel>

        <Panel>
          <PanelHead title="Bar menu" />
          <div className="max-h-[440px] space-y-2 overflow-auto p-4">
            {drinks.map((drink) => (
              <div
                key={drink.id}
                className="flex items-center justify-between gap-3 rounded-md bg-card px-3 py-2 text-[12px]"
              >
                <span className="min-w-0 truncate font-semibold">{drink.name}</span>
                <span className="shrink-0 text-muted-foreground">
                  {drink.out ? "Unavailable" : `${drink.prep} min`}
                </span>
              </div>
            ))}
            {drinks.length === 0 && (
              <div className="rounded-md bg-secondary/50 px-3 py-2 text-[12px] text-muted-foreground">
                No drinks configured for this branch.
              </div>
            )}
          </div>
        </Panel>
      </div>
    </AppShell>
  );
}

function latestPhysicalBarPrintJob(jobs: PrintJob[], ticket: KitchenTicket) {
  return jobs
    .filter(
      (job) =>
        job.orderId === ticket.orderId &&
        normalizeStation(job.productionStation ?? "") === normalizeStation(ticket.station) &&
        (job.kitchenDelivery === "PRODUCTION_PRINT" || job.kitchenDelivery === "POS_FRONT_PRINT"),
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
}

function nextActionLabel(state: KitchenTicket["state"]) {
  if (state === "NEW") return "Start";
  if (state === "PREPARING") return "Mark ready";
  if (state === "READY") return "Mark served";
  return "Complete";
}

function normalizeStation(value: string) {
  return value.trim().replace(/[-_]+/g, " ").replace(/\s+/g, " ").toUpperCase();
}
