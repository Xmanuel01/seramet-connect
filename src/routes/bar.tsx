import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import {
  filterFieldClass,
  filterLabelClass,
  TotalsStrip,
  ViewChips,
} from "@/components/app/page-parts";
import { RecordFacts, RecordList } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import { channelName, paymentStatusLabel } from "@/lib/channel-names";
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

const barViews = [
  { key: "OPEN", label: "Open" },
  { key: "DONE", label: "Done" },
] as const;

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
        <p className="p-4 text-sm text-muted-foreground">Choose one branch first.</p>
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
    branchId,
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
  const [openId, setOpenId] = useState("");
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
  const printFailureCount = activePrintJobs.filter((job) => job.status === "Failed").length;
  const fromToday = (ticket: KitchenTicket) =>
    ticketDay(ticket) === today && !closedDays.has(ticketDay(ticket));
  const isLate = (ticket: KitchenTicket) =>
    fromToday(ticket) && ["NEW", "PREPARING"].includes(ticket.state) && ticket.slaState === "LATE";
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

  const place = (ticket: KitchenTicket) => {
    const order = ordersById.get(ticket.orderId);
    return order?.table
      ? /^table/i.test(order.table)
        ? order.table
        : `Table ${order.table}`
      : // Two takeaways look the same without their numbers.
        [channelName(platformState.orderChannels, order?.channel), ticket.orderId]
          .filter(Boolean)
          .join(" · ");
  };
  const drinksOf = (ticket: KitchenTicket) => ticket.items.map((item) => item.label).join(", ");
  const waited = (ticket: KitchenTicket) =>
    ["NEW", "PREPARING"].includes(ticket.state) && fromToday(ticket)
      ? `${ticket.ageMinutes} min`
      : fromToday(ticket)
        ? ""
        : formatDateTime(ticket.startedAt, undefined, undefined, zone);
  const status = (ticket: KitchenTicket) => {
    const label = isLate(ticket)
      ? "Late"
      : { NEW: "New", PREPARING: "Being made", READY: "Ready", SERVED: "Served" }[ticket.state];
    const tone = { Late: "bg-warning-soft text-warning", Ready: "bg-success-soft text-success" };
    return <Status className={tone[label as keyof typeof tone]}>{label}</Status>;
  };
  const nextButton = (ticket: KitchenTicket) =>
    !history && nextForwardKitchenState(ticket.state) ? (
      <Btn
        variant="primary"
        disabled={!mayOperate(ticket) || !!busyId}
        onClick={() => void moveTicket(ticket)}
      >
        {nextActionLabel(ticket.state)}
      </Btn>
    ) : null;
  const problem =
    notice ||
    (configurationError
      ? "The bar setup could not be loaded. Ask your supervisor."
      : !barModuleEnabled
        ? "The bar screen is off for this branch. Ask your supervisor."
        : !backendWritable
          ? "No connection. Orders can't be changed right now."
          : "");

  return (
    <AppShell title="Bar">
      <div className="grid gap-3">
        {!history && (
          <TotalsStrip
            items={[
              { label: "Open", value: barTickets.length },
              {
                label: "Late",
                value: barTickets.filter(isLate).length,
                warn: barTickets.some(isLate),
              },
              { label: "Not printed", value: printFailureCount, warn: printFailureCount > 0 },
            ]}
          />
        )}
        <div className="flex flex-wrap items-center gap-2">
          <ViewChips
            label="Which orders"
            views={barViews}
            value={history ? "DONE" : "OPEN"}
            onChange={(view) => setHistory(view === "DONE")}
          />
          {history && (
            <input
              type="date"
              aria-label="Date"
              value={historyDate}
              onChange={(event) => setHistoryDate(event.target.value)}
              className="h-11 rounded-md border border-border bg-card px-3 text-[13px] md:h-9"
            />
          )}
        </div>
        {problem && (
          <p role="status" className="text-[13px] font-medium">
            {problem}
          </p>
        )}
        <RecordList
          label="Bar orders"
          one="order"
          rows={visibleTickets}
          name={place}
          nameLabel="Order"
          openId={openId}
          onOpen={(id) => {
            setNotice("");
            setRecallTicketId("");
            setOpenId(id);
          }}
          columns={[
            { label: "Drinks", cell: drinksOf },
            { label: history ? "Date" : "Waiting", cell: waited },
            { label: "Status", cell: status },
          ]}
          {...(history ? {} : { trailing: nextButton })}
          phone={(ticket) => ({
            title: place(ticket),
            sub: [drinksOf(ticket), waited(ticket)].filter(Boolean).join(" · "),
            amount: "",
            status: status(ticket),
          })}
          phoneExtra={(ticket) => {
            const button = nextButton(ticket);
            return button && <div className="grid w-full px-4 pb-3">{button}</div>;
          }}
          heading={(ticket) => ({ title: place(ticket), description: ticket.orderId })}
          emptyText={history ? "No orders here." : "No open bar orders."}
          notice={notice}
          details={(ticket) => {
            const print = latestPhysicalBarPrintJob(barJobs, ticket);
            return (
              <div className="grid gap-3 text-[13px]">
                <ul className="divide-y divide-border border-y border-border">
                  {ticket.items.map((item) => (
                    <li key={item.id} className="py-2 font-semibold">
                      {item.label}
                      {item.note && (
                        <span className="block text-[12px] font-normal text-muted-foreground">
                          {item.note}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                {ticket.orderNote && <p>“{ticket.orderNote}”</p>}
                <RecordFacts
                  facts={[
                    ["Sent", formatDateTime(ticket.startedAt, undefined, undefined, zone)],
                    ["Payment", paymentStatusLabel(ticket.paymentStatus)],
                    [
                      "Ticket",
                      canPrintProduction
                        ? print
                          ? print.status === "Failed"
                            ? "Not printed"
                            : print.status
                          : "No print yet"
                        : undefined,
                    ],
                  ]}
                />
                {canPrintProduction &&
                  print?.status === "Failed" &&
                  (canReviewPrint ? (
                    <Link to="/seramet-printers" className="font-semibold text-primary underline">
                      Fix the printer
                    </Link>
                  ) : (
                    <p className="text-danger">Ask your supervisor about the printer.</p>
                  ))}
              </div>
            );
          }}
          actions={(ticket) => (
            <div className="grid gap-2 empty:hidden">
              {nextButton(ticket)}
              {ticket.state === "READY" &&
                canRecall &&
                mayOperate(ticket) &&
                (recallTicketId === ticket.id ? (
                  <>
                    <label className={filterLabelClass}>
                      Why isn't it ready?
                      <input
                        className={filterFieldClass}
                        value={recallReason}
                        onChange={(event) => setRecallReason(event.target.value)}
                      />
                    </label>
                    <Btn
                      disabled={recallReason.trim().length < 4 || !!busyId}
                      onClick={() => void recallTicket(ticket)}
                    >
                      Send back
                    </Btn>
                  </>
                ) : (
                  <Btn
                    onClick={() => {
                      setRecallTicketId(ticket.id);
                      setRecallReason("");
                    }}
                  >
                    Not ready yet
                  </Btn>
                ))}
            </div>
          )}
        />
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
  return "Served";
}

function normalizeStation(value: string) {
  return value.trim().replace(/[-_]+/g, " ").replace(/\s+/g, " ").toUpperCase();
}
