import { createFileRoute, Link } from "@tanstack/react-router";
import { AlertTriangle, ChevronLeft, ChevronRight, Clock3, Printer } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { Btn, Panel, PanelHead, Status } from "@/components/app/ui";
import {
  FilterSheet,
  filterFieldClass,
  filterLabelClass,
  PageTabs,
  TotalsStrip,
  ViewChips,
} from "@/components/app/page-parts";
import { RecordFacts, RecordLines, RecordList, RecordSearch } from "@/components/app/RecordList";
import { StoreMenu, type StoreMenuEdits } from "@/components/app/StoreMenu";
import { StoreSettings } from "@/components/app/StoreSettings";
import { formatDateTime, formatMoney } from "@/lib/currency";
import { getSerametAccessToken } from "@/lib/access-token";
import { latestDecision, marketplaceProgress } from "@/integrations/marketplace/order-progress";
import { businessDateForTimestamp } from "@/lib/business-date";
import { paymentStatusLabel } from "@/lib/channel-names";
import {
  appReceiptOf,
  minutesUntilReady,
  type AppReceipt,
} from "@/integrations/marketplace/app-receipt";
import { MapLink } from "@/components/app/MapLink";
import { printAppReceipt } from "@/lib/app-receipt-printing";
import { permissions } from "@/platform/permissions";
import type {
  ExternalResourceMapping,
  IntegrationDeadLetter,
  IntegrationOutbox,
} from "@/integrations/runtime/models";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { parseMarketplaceConnectionConfig } from "@/integrations/marketplace/types";
import {
  marketplacePreparationLabel,
  matchesMarketplaceReceiptDate,
  orderStage,
  prepCountdown,
  restorationTime,
  storeBusy,
  storeState,
  type AvailabilityDuration,
} from "@/integrations/marketplace/operations-view";
import { pauseStart } from "@/integrations/marketplace/policies";
import { startMarketplaceRefresh } from "@/integrations/marketplace/refresh";
import { manualAttempt, type ManualAttempt } from "@/integrations/marketplace/manual-actions";

const pages = ["stores", "menu", "settings", "attention"] as const;
type Page = (typeof pages)[number];

export const Route = createFileRoute("/marketplace")({
  head: () => ({
    meta: [
      { title: "Marketplace - Seramet" },
      {
        name: "description",
        content: "Manage online orders, menus, stores and orders that need attention.",
      },
    ],
  }),
  // `store` opens one linked store (from the list, or its entry in the side menu); `view` is the
  // tab, with the orders when there is none.
  validateSearch: (search: Record<string, unknown>): { store?: string; view?: Page } => ({
    ...(typeof search["store"] === "string" && search["store"] ? { store: search["store"] } : {}),
    ...(pages.includes(search["view"] as Page) ? { view: search["view"] as Page } : {}),
  }),
  component: MarketplaceControlCentre,
});

type Diagnostics = {
  mappings: ExternalResourceMapping[];
  outbox: IntegrationOutbox[];
  deadLetters: IntegrationDeadLetter[];
};
const emptyDiagnostics: Diagnostics = { mappings: [], outbox: [], deadLetters: [] };

const orderViews = [
  { key: "ACTIVE", label: "Active" },
  { key: "SCHEDULED", label: "Scheduled" },
  { key: "DONE", label: "Done" },
] as const;
type OrderView = (typeof orderViews)[number]["key"];

const receivableWords = {
  OPEN: "Not paid out yet",
  PARTIALLY_SETTLED: "Part paid out",
  SETTLED: "Paid out",
  DISPUTED: "Disputed",
  CANCELLED: "Cancelled",
} as const;

const statusTone: Record<string, string> = {
  New: "bg-warning-soft text-warning",
  Preparing: "bg-info-soft text-info",
  Ready: "bg-success-soft text-success",
  Done: "bg-success-soft text-success",
  Open: "bg-success-soft text-success",
  Paused: "bg-warning-soft text-warning",
  Offline: "bg-danger-soft text-danger",
  "Not updated": "bg-warning-soft text-warning",
};
const Pill = ({ children }: { children: string }) => (
  <Status className={statusTone[children]}>{children}</Status>
);

function MarketplaceControlCentre() {
  const {
    activeTenantId,
    branchId,
    currentUser,
    matchesBranch,
    timeZone,
    branchRecords,
    currency,
    hasPermission,
    refreshConfiguration,
  } = useAppContext();
  const { state, syncFromBackend } = useTransactionEngine();
  const configuration = useMemo(() => getConfigurationRepository(), []);
  const readProviders = useCallback(
    () => configuration.listProviders().filter((provider) => provider.category === "DELIVERY"),
    [configuration],
  );
  const [providers, setProviders] = useState(readProviders);
  useEffect(
    () => configuration.subscribe(() => setProviders(readProviders())),
    [configuration, readProviders],
  );
  const connections = useMemo(
    () =>
      configuration
        .listConnections(activeTenantId, branchId)
        .filter(
          (connection) =>
            connection.branchId === branchId &&
            providers.some((provider) => provider.id === connection.providerId),
        ),
    [activeTenantId, branchId, configuration, providers],
  );
  const { store: storeParam, view } = Route.useSearch();
  const navigate = Route.useNavigate();
  const store = connections.find((connection) => connection.id === storeParam);
  const storeProvider = providers.find((provider) => provider.id === store?.providerId);
  const storePolicy = parseMarketplaceConnectionConfig(store?.configuration ?? {});
  const tab =
    view === "attention" || (store ? view === "menu" || view === "settings" : view === "stores")
      ? view!
      : "orders";
  const go = (next: Page | "orders") =>
    navigate({
      search: {
        ...(store ? { store: store.id } : {}),
        ...(next === "orders" ? {} : { view: next }),
      },
    });

  const [orderView, setOrderView] = useState<OrderView>("ACTIVE");
  const [search, setSearch] = useState("");
  const [receivedFrom, setReceivedFrom] = useState("");
  const [receivedTo, setReceivedTo] = useState("");
  const [paymentFilter, setPaymentFilter] = useState("ALL");
  const [storeFilter, setStoreFilter] = useState("ALL");
  const [now, setNow] = useState(() => new Date());
  const [diagnostics, setDiagnostics] = useState<Diagnostics>(emptyDiagnostics);
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState("");
  const [working, setWorking] = useState(false);
  const [selectedOrderId, setSelectedOrderId] = useState("");
  // Until staff type a time, it follows the app's ready time as that counts down.
  const [typedPrepMinutes, setPrepMinutes] = useState<number>();
  const [rejectionReason, setRejectionReason] = useState("");
  const [rejectedOnApp, setRejectedOnApp] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [menuEdits, setMenuEdits] = useState<Record<string, StoreMenuEdits>>({});
  const scope = `${activeTenantId}:${branchId}:${currentUser.id}`;
  const currentScope = useRef(scope);
  const pendingStore = useRef<ManualAttempt | undefined>(undefined);
  const pendingBusy = useRef<ManualAttempt | undefined>(undefined);

  const selectedOrder = state.orders.find(
    (order) => order.id === selectedOrderId && matchesBranch(order.branchId ?? order.branch),
  );
  const orderProvider = providers.find(
    (provider) => provider.id === selectedOrder?.externalSource?.providerId,
  );
  const orderConnection = connections.find(
    (connection) => connection.id === selectedOrder?.externalSource?.connectionId,
  );
  const orderPolicy = parseMarketplaceConnectionConfig(orderConnection?.configuration ?? {});
  const receipt = selectedOrder && appReceiptOf(selectedOrder);
  const appMinutes = selectedOrder && appReadyMinutes(selectedOrder);
  const defaultPrepMinutes = appMinutes ?? orderPolicy.defaultPrepMinutes;
  const maximumPrepMinutes = Math.max(orderPolicy.maximumPrepMinutes, appMinutes ?? 0);
  const prepMinutes = typedPrepMinutes ?? defaultPrepMinutes;
  const validPrep =
    Number.isInteger(prepMinutes) && prepMinutes >= 1 && prepMinutes <= maximumPrepMinutes;
  const countsDown = appMinutes !== undefined;
  const [, countDown] = useState(0);
  useEffect(() => {
    if (!countsDown) return;
    const timer = window.setInterval(() => countDown((tick) => tick + 1), 15_000);
    return () => window.clearInterval(timer);
  }, [countsDown]);
  useEffect(() => {
    setPrepMinutes(undefined);
    setRejectionReason("");
    setRejectedOnApp(false);
    setRejecting(false);
  }, [selectedOrderId, orderConnection?.id, scope]);
  const decisionFor = (source?: { connectionId: string; externalOrderId: string }) =>
    latestDecision(
      diagnostics.outbox.filter(
        (record) =>
          record.connectionId === source?.connectionId &&
          record.resourceId === source?.externalOrderId &&
          ["ORDER_ACCEPTED", "ORDER_REJECTED"].includes(record.eventType),
      ),
    );
  const decision = decisionFor(selectedOrder?.externalSource);

  useEffect(() => {
    currentScope.current = scope;
    setSelectedOrderId("");
    setOrderView("ACTIVE");
    setReceivedFrom("");
    setReceivedTo("");
    setPaymentFilter("ALL");
    setStoreFilter("ALL");
    setSearch("");
    setMenuEdits({});
    setDiagnostics(emptyDiagnostics);
    setLoaded(false);
    setNotice("");
    setWorking(false);
  }, [scope]);
  useEffect(() => {
    setSelectedOrderId("");
    setNotice("");
  }, [storeParam, view]);

  const accessToken = getSerametAccessToken();
  const headers = useMemo(
    () => ({
      "content-type": "application/json",
      "x-seramet-tenant-id": activeTenantId,
      "x-seramet-user-id": currentUser.id,
      "x-seramet-branch-id": branchId,
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    }),
    [activeTenantId, currentUser.id, branchId, accessToken],
  );

  const loadDiagnostics = useCallback(async () => {
    try {
      const response = await fetch("/api/seramet/integrations/diagnostics", { headers });
      const payload = (await response.json()) as Diagnostics & { ok?: boolean; message?: string };
      if (!response.ok || payload.ok === false)
        throw new Error(payload.message ?? "The delivery apps could not be checked");
      if (currentScope.current !== scope) return;
      const own = <T extends { branchId?: string | undefined }>(rows: T[] | undefined) =>
        (rows ?? []).filter((row) => !row.branchId || row.branchId === branchId);
      setDiagnostics({
        mappings: own(payload.mappings),
        outbox: own(payload.outbox),
        deadLetters: own(payload.deadLetters),
      });
      setLoaded(true);
    } catch (error) {
      if (currentScope.current === scope)
        setNotice(
          error instanceof Error ? error.message : "The delivery apps could not be checked",
        );
    }
  }, [headers, scope, branchId]);

  useEffect(() => {
    void loadDiagnostics();
    return startMarketplaceRefresh(
      () => {
        void loadDiagnostics();
        void syncFromBackend();
      },
      () => setNow(new Date()),
      document,
    );
  }, [loadDiagnostics, syncFromBackend]);

  const orderTimeZone = (order: { branchId?: string }) =>
    branchRecords.find((branch) => branch.id === order.branchId)?.timezone ?? timeZone;
  const receivedLabel = (
    order: { branchId?: string; externalSource?: { receivedAt: string } },
    short = false,
  ) => {
    const at = order.externalSource?.receivedAt;
    if (!at || !Number.isFinite(Date.parse(at))) return "";
    const zone = orderTimeZone(order);
    // The day matters only when it isn't today.
    return short && businessDateForTimestamp(at, zone) === businessDateForTimestamp(now, zone)
      ? clock(at, zone)
      : formatDateTime(at, undefined, undefined, zone);
  };
  const branchOrders = state.orders
    .filter((order) => matchesBranch(order.branchId ?? order.branch))
    .filter((order) => Boolean(order.externalSource))
    .map((order) => {
      const source = order.externalSource!;
      const progress = marketplaceProgress(order, diagnostics.outbox);
      const receivedAt = new Date(source.receivedAt).getTime();
      const ageMinutes = Math.max(0, Math.floor((now.getTime() - receivedAt) / 60_000));
      const connection = connections.find((candidate) => candidate.id === source.connectionId);
      const policy = parseMarketplaceConnectionConfig(connection?.configuration ?? {});
      const wait = marketplacePreparationLabel(order, now, orderTimeZone(order), progress.closed);
      return {
        ...order,
        progress,
        source,
        policy,
        number: source.providerDisplayReference ?? source.externalOrderId,
        provider: providers.find((candidate) => candidate.id === source.providerId),
        storeName: connection?.displayName ?? "Unlinked store",
        receivable: state.marketplaceReceivables.find(
          (candidate) => candidate.id === source.marketplaceReceivableId,
        ),
        // Only a time worth acting on; the status says the rest.
        wait: /(left|late|day)$/.test(wait) ? wait : "",
        label: progress.closed
          ? progress.progress === "Cancelled"
            ? "Cancelled"
            : progress.progress === "Fulfilled"
              ? "Done"
              : "Rejected"
          : progress.needsAttention
            ? "Needs attention"
            : orderStage(order, diagnostics.outbox),
        slaWarning:
          prepCountdown(order, now).endsWith("late") ||
          (order.status === "HELD" &&
            !source.metadata["acceptanceConfirmedAt"] &&
            ageMinutes >= policy.slaWarningMinutes),
      };
    });
  type OrderRow = (typeof branchOrders)[number];
  const shownStore = store?.id ?? (storeFilter === "ALL" ? undefined : storeFilter);
  const paymentOf = (order: OrderRow) => order.receivable?.status ?? order.paymentStatus;
  const filteredOrders = branchOrders
    .filter((order) => !shownStore || order.source.connectionId === shownStore)
    .filter((order) =>
      matchesMarketplaceReceiptDate(
        order.source.receivedAt,
        receivedFrom,
        receivedTo,
        orderTimeZone(order),
      ),
    )
    .filter((order) => paymentFilter === "ALL" || paymentOf(order) === paymentFilter)
    .filter((order) =>
      `${order.id} ${order.source.externalOrderId} ${order.number} ${order.customer}`
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
    )
    .sort((a, b) => b.source.receivedAt.localeCompare(a.source.receivedAt));
  const viewOf = (order: OrderRow): OrderView =>
    order.progress.closed
      ? "DONE"
      : orderStage(order, diagnostics.outbox) === "Scheduled"
        ? "SCHEDULED"
        : "ACTIVE";
  const shownOrders = filteredOrders.filter((order) => viewOf(order) === orderView);
  const count = (stage: string) =>
    filteredOrders.filter((order) => orderStage(order, diagnostics.outbox) === stage).length;
  const filtersInUse =
    (receivedFrom || receivedTo ? 1 : 0) +
    (paymentFilter === "ALL" ? 0 : 1) +
    (!store && storeFilter !== "ALL" ? 1 : 0);
  const clearFilters = () => {
    setReceivedFrom("");
    setReceivedTo("");
    setPaymentFilter("ALL");
    setStoreFilter("ALL");
  };

  const ownMappings = (connectionId: string) =>
    diagnostics.mappings.filter((mapping) => mapping.connectionId === connectionId);
  const stores = connections.map((connection) => {
    const mappings = ownMappings(connection.id);
    const link = mappings.find((mapping) => mapping.resourceType === "STORE");
    return {
      connection,
      app: providers.find((provider) => provider.id === connection.providerId)?.displayName ?? "",
      dishes: mappings.filter(
        (mapping) => mapping.resourceType === "ITEM" && mapping.status !== "DISABLED",
      ).length,
      state: storeState(link, now),
      busy: storeBusy(link, now),
    };
  });
  const currentStore = stores.find((row) => row.connection.id === store?.id);

  const late = branchOrders.filter(
    (order) => order.slaWarning && (!store || order.source.connectionId === store.id),
  );
  const failures = diagnostics.deadLetters.filter(
    (letter) => letter.status === "OPEN" && (!store || letter.connectionId === store.id),
  );
  const attentionCount = late.length + failures.length;

  async function postAction(path: string, body: unknown, success: string, attempt?: ManualAttempt) {
    setWorking(true);
    try {
      const response = await fetch(path, { method: "POST", headers, body: JSON.stringify(body) });
      const payload = (await response.json()) as {
        ok?: boolean;
        message?: string;
        queued?: { record?: { status?: string } };
      };
      if (attempt && pendingStore.current === attempt && response.status === 400)
        pendingStore.current = undefined;
      if (!response.ok || payload.ok !== true)
        throw new Error(payload.message ?? "That didn't work. Try again.");
      if (attempt) {
        const status = payload.queued?.record?.status;
        if (!status) throw new Error("No answer from the server. Press it again.");
        if (pendingStore.current === attempt) pendingStore.current = undefined;
        if (status === "DEAD_LETTER") success = "The app did not take the change.";
      }
      if (currentScope.current !== scope) return true;
      setNotice(success);
      await loadDiagnostics();
      await syncFromBackend();
      return true;
    } catch (error) {
      if (currentScope.current === scope)
        setNotice(error instanceof Error ? error.message : "That didn't work. Try again.");
      return false;
    } finally {
      if (currentScope.current === scope) setWorking(false);
    }
  }

  const setStoreStatus = (
    status: "OPEN" | "PAUSED" | "CLOSED_TEMPORARILY",
    duration: AvailabilityDuration,
    delay: string,
  ) => {
    if (!store) return;
    const attempt = manualAttempt(pendingStore.current, [
      scope,
      store.id,
      status,
      ...(status === "OPEN" ? [] : [delay, duration, timeZone]),
    ]);
    let startsAt: Date;
    let resumeAt: string | undefined;
    try {
      startsAt = status === "OPEN" ? attempt.now : pauseStart(delay, attempt.now);
      resumeAt = status === "OPEN" ? undefined : restorationTime(duration, startsAt, timeZone);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Check the time");
      return;
    }
    pendingStore.current = attempt;
    void postAction(
      "/api/seramet/integrations/marketplace/store-status",
      {
        idempotencyKey: attempt.keys[0],
        connectionId: store.id,
        status,
        ...(status === "OPEN"
          ? {}
          : {
              ...(Number(delay) > 0 ? { startsAt: startsAt.toISOString() } : {}),
              resumeAt,
            }),
      },
      `Sent to ${storeProvider?.displayName ?? "the app"}.`,
      attempt,
    );
  };

  const setBusyMode = async (change: { extraMinutes: number; durationMinutes: number } | null) => {
    if (!store) return;
    // A retried press keeps its key, so the app is not sent the same change twice.
    const attempt = manualAttempt(pendingBusy.current, [scope, store.id, change]);
    pendingBusy.current = attempt;
    const done = await postAction(
      "/api/seramet/integrations/marketplace/store-busy",
      { idempotencyKey: attempt.keys[0], connectionId: store.id, ...(change ?? { end: true }) },
      change ? "Busy is on." : "Busy is off.",
    );
    if (done && pendingBusy.current === attempt) pendingBusy.current = undefined;
  };

  /** An order the app is still waiting to hear about, that this person may answer. */
  const awaitsAnswer = (order: OrderRow) =>
    order.status === "HELD" &&
    !order.source.metadata["acceptanceConfirmedAt"] &&
    hasPermission(permissions.integrationsOrdersManage) &&
    (decisionFor(order.source)?.status ?? "DEAD_LETTER") === "DEAD_LETTER";
  const acceptOrder = (orderId: string, minutes: number) =>
    postAction(
      "/api/seramet/integrations/marketplace/decision",
      { branchId, orderId, decision: "ACCEPT", prepMinutes: minutes },
      "Accepted. Waiting for the app to confirm.",
    );
  const quickAccept = (order: OrderRow) => {
    if (!awaitsAnswer(order) || !order.provider?.capabilities.includes("ACCEPT_ORDER")) return null;
    const minutes = appReadyMinutes(order) ?? order.policy.defaultPrepMinutes;
    return (
      <Btn
        variant="primary"
        className="whitespace-nowrap"
        aria-label={`Accept order ${order.number}, ready in ${minutes} minutes`}
        disabled={working}
        onClick={() => void acceptOrder(order.id, minutes)}
      >
        Accept · {minutes} min
      </Btn>
    );
  };
  const mayManageOrders = hasPermission(permissions.integrationsOrdersManage);
  const minutesField = (
    <label className={filterLabelClass}>
      Ready in minutes
      <input
        type="number"
        min={1}
        max={maximumPrepMinutes}
        value={prepMinutes}
        onChange={(event) => setPrepMinutes(Number(event.target.value))}
        className={filterFieldClass}
      />
    </label>
  );

  const orderActions = (order: OrderRow) => {
    const confirmed = Boolean(order.source.metadata["acceptanceConfirmedAt"]);
    const app = orderProvider?.displayName ?? "the app";
    const canReject = orderProvider?.capabilities.includes("REJECT_ORDER");
    if (!mayManageOrders) return null;
    return (
      <div className="grid gap-4 empty:hidden">
        {awaitsAnswer(order) && (
          <>
            <div className="grid gap-2">
              {minutesField}
              <Btn
                variant="primary"
                disabled={
                  working || !orderProvider?.capabilities.includes("ACCEPT_ORDER") || !validPrep
                }
                onClick={() => void acceptOrder(order.id, prepMinutes)}
              >
                Accept order
              </Btn>
            </div>
            {!rejecting && <Btn onClick={() => setRejecting(true)}>Reject</Btn>}
            {rejecting && (
              <div className="grid gap-2 border-t border-border pt-4">
                <label className={filterLabelClass}>
                  Rejection reason
                  <input
                    maxLength={500}
                    value={rejectionReason}
                    onChange={(event) => setRejectionReason(event.target.value)}
                    className={filterFieldClass}
                  />
                </label>
                {orderProvider && !canReject && (
                  <label className="flex items-start gap-2 text-[13px]">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={rejectedOnApp}
                      onChange={(event) => setRejectedOnApp(event.target.checked)}
                    />
                    I have rejected it on the {app} tablet.
                  </label>
                )}
                <Btn
                  variant="danger"
                  disabled={
                    working ||
                    !orderProvider ||
                    !rejectionReason.trim() ||
                    (!canReject && !rejectedOnApp)
                  }
                  onClick={() =>
                    void postAction(
                      "/api/seramet/integrations/marketplace/decision",
                      {
                        branchId,
                        orderId: order.id,
                        decision: "REJECT",
                        reason: rejectionReason,
                        ...(canReject ? {} : { rejectedInProviderApp: true }),
                      },
                      canReject
                        ? "Rejected. Waiting for the app to confirm."
                        : "Rejected and removed from the kitchen.",
                    )
                  }
                >
                  Reject order
                </Btn>
              </div>
            )}
          </>
        )}
        {confirmed &&
          !["READY", "CANCELLED"].includes(order.status) &&
          !order.source.pickedUpAt &&
          !order.source.completedAt &&
          orderProvider?.capabilities.includes("UPDATE_READY_TIME") && (
            <div className="grid gap-2">
              {minutesField}
              <Btn
                disabled={working || !validPrep}
                onClick={() =>
                  void postAction(
                    "/api/seramet/integrations/marketplace/ready-time",
                    {
                      branchId,
                      orderId: order.id,
                      readyAt: new Date(Date.now() + prepMinutes * 60_000).toISOString(),
                    },
                    "New time sent.",
                  )
                }
              >
                Change ready time
              </Btn>
            </div>
          )}
        {decision && decision.status !== "PROCESSED" && (
          <div className="grid gap-2">
            {decision.lastError && (
              <p className="break-words text-[13px] text-danger">{decision.lastError}</p>
            )}
            <Btn
              disabled={working || !orderProvider?.capabilities.includes("GET_ORDER")}
              onClick={() =>
                void postAction(
                  "/api/seramet/integrations/marketplace/decision/recover",
                  { branchId, recordId: decision.id },
                  "Done. The order is updated.",
                )
              }
            >
              Check with {app}
            </Btn>
          </div>
        )}
        {receipt && confirmed && (
          <Btn
            disabled={working}
            onClick={() => {
              setWorking(true);
              void printAppReceipt(order.id, { tenantId: activeTenantId, branchId })
                .then(({ accepted, message }) =>
                  setNotice(accepted ? "Sent to the receipt printer." : message),
                )
                .finally(() => setWorking(false));
            }}
          >
            <Printer className="h-4 w-4" /> Print {receipt.app} receipt
          </Btn>
        )}
      </div>
    );
  };

  return (
    <AppShell
      title={store ? store.displayName : "Marketplace"}
      actions={currentStore && <Pill>{currentStore.state.label}</Pill>}
    >
      <div className="grid gap-3">
        {(store || tab === "attention") && (
          <Link
            to="/marketplace"
            search={
              tab === "attention" ? (store ? { store: store.id } : {}) : { view: "stores" as const }
            }
            className="-mt-2 inline-flex min-h-9 items-center gap-1 justify-self-start text-[13px] font-semibold text-primary"
          >
            <ChevronLeft className="h-4 w-4" aria-hidden />
            {tab === "attention" ? "Orders" : "All stores"}
          </Link>
        )}
        {connections.some((connection) => connection.metadata["localSimulation"]) && (
          <div className="border-l-4 border-warning bg-warning-soft px-4 py-2 text-sm">
            Test mode · sample orders
          </div>
        )}
        {tab !== "attention" && (
          <div className="-mb-3">
            <PageTabs
              label="Marketplace"
              tabs={
                store
                  ? [
                      { key: "orders", label: "Orders" },
                      { key: "menu", label: "Menu" },
                      { key: "settings", label: "Settings" },
                    ]
                  : [
                      { key: "orders", label: "Orders" },
                      { key: "stores", label: "Stores" },
                    ]
              }
              value={tab as "orders"}
              onChange={(next) => void go(next)}
            />
          </div>
        )}
        {attentionCount > 0 && tab === "orders" && (
          <button
            type="button"
            onClick={() => void go("attention")}
            className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl bg-warning-soft px-4 py-2 text-left text-[14px] font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {attentionCount === 1 ? "1 needs attention" : `${attentionCount} need attention`}
            <ChevronRight className="h-4 w-4 shrink-0" aria-hidden />
          </button>
        )}
        {notice && (
          <p role="status" className="text-[13px] font-medium">
            {notice}
          </p>
        )}

        {tab === "orders" && (
          <>
            <TotalsStrip
              items={[
                { label: "New", value: count("New"), warn: count("New") > 0 },
                { label: "Preparing", value: count("Preparing") },
                { label: "Ready", value: count("Ready") },
              ]}
            />
            <div className="flex min-w-0 items-center gap-2">
              <RecordSearch
                label="marketplace orders"
                placeholder="Order or customer"
                value={search}
                onChange={setSearch}
              />
              <FilterSheet active={filtersInUse} doneLabel="Show orders">
                <label className={filterLabelClass}>
                  From
                  <input
                    type="date"
                    value={receivedFrom}
                    max={receivedTo || undefined}
                    onChange={(event) => setReceivedFrom(event.target.value)}
                    className={filterFieldClass}
                  />
                </label>
                <label className={filterLabelClass}>
                  To
                  <input
                    type="date"
                    value={receivedTo}
                    min={receivedFrom || undefined}
                    onChange={(event) => setReceivedTo(event.target.value)}
                    className={filterFieldClass}
                  />
                </label>
                <label className={filterLabelClass}>
                  Payment
                  <select
                    value={paymentFilter}
                    onChange={(event) => setPaymentFilter(event.target.value)}
                    className={filterFieldClass}
                  >
                    <option value="ALL">All</option>
                    {[...new Set(branchOrders.map(paymentOf))].sort().map((value) => (
                      <option key={value} value={value}>
                        {value in receivableWords
                          ? receivableWords[value as keyof typeof receivableWords]
                          : paymentStatusLabel(value)}
                      </option>
                    ))}
                  </select>
                </label>
                {!store && (
                  <label className={filterLabelClass}>
                    Store
                    <select
                      value={storeFilter}
                      onChange={(event) => setStoreFilter(event.target.value)}
                      className={filterFieldClass}
                    >
                      <option value="ALL">All</option>
                      {connections.map((connection) => (
                        <option key={connection.id} value={connection.id}>
                          {connection.displayName}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {receivedFrom && receivedTo && receivedFrom > receivedTo && (
                  <p role="alert" className="col-span-2 text-[12px] text-danger">
                    The first day is after the last.
                  </p>
                )}
                <Btn
                  onClick={() => {
                    const today = businessDateForTimestamp(now, timeZone);
                    setReceivedFrom(today);
                    setReceivedTo(today);
                  }}
                >
                  Today
                </Btn>
                <Btn disabled={!filtersInUse} onClick={clearFilters}>
                  Clear
                </Btn>
              </FilterSheet>
            </div>
            <ViewChips
              label="Which orders"
              views={orderViews}
              value={orderView}
              onChange={(next) => {
                setOrderView(next);
                setSelectedOrderId("");
              }}
            />
            <RecordList
              label="App orders"
              one="order"
              rows={shownOrders}
              name={(order) => order.number}
              openId={selectedOrderId}
              onOpen={(id) => {
                setNotice("");
                setSelectedOrderId(id);
              }}
              columns={[
                { label: "Store", cell: (order) => order.storeName },
                { label: "Time", cell: (order) => receivedLabel(order, true) },
                {
                  label: "Ready",
                  cell: (order) => (
                    <span className={order.slaWarning ? "font-semibold text-warning" : undefined}>
                      {order.wait}
                    </span>
                  ),
                },
                { label: "Total", right: true, cell: (order) => formatMoney(order.total) },
                { label: "Status", cell: (order) => <Pill>{order.label}</Pill> },
              ]}
              {...(shownOrders.some(awaitsAnswer) ? { trailing: quickAccept } : {})}
              phone={(order) => ({
                title: order.number,
                sub: [order.storeName, receivedLabel(order, true), order.wait]
                  .filter(Boolean)
                  .join(" · "),
                amount: formatMoney(order.total),
                status: <Pill>{order.label}</Pill>,
              })}
              phoneExtra={(order) => {
                const accept = quickAccept(order);
                return accept && <div className="grid w-full px-4 pb-3">{accept}</div>;
              }}
              heading={(order) => ({
                title: `Order ${order.number}`,
                description: [order.provider?.displayName, order.storeName]
                  .filter(Boolean)
                  .join(" · "),
              })}
              emptyText="No orders here."
              notice={notice}
              actions={orderActions}
              details={(order) => (
                <div className="grid gap-4 text-[13px]">
                  <RecordLines
                    lines={order.lines.map((line) => ({
                      id: line.id,
                      name: line.name,
                      quantity: line.quantity,
                      note: line.itemNote,
                    }))}
                    total={formatMoney(order.total)}
                  />
                  {order.kitchenNote && (
                    <p>
                      <span className="font-semibold">Kitchen: </span>
                      {order.kitchenNote}
                    </p>
                  )}
                  <RecordFacts
                    facts={[
                      ["Customer", order.customer],
                      ["Received", receivedLabel(order)],
                      [
                        "Payment",
                        order.source.externallyPaid ? "Paid on the app" : "Cash on delivery",
                      ],
                      [
                        "Money from app",
                        order.receivable && receivableWords[order.receivable.status],
                      ],
                      ["Courier", order.delivery?.rider],
                      [
                        "Wanted at",
                        order.source.scheduledFor &&
                          formatDateTime(
                            order.source.scheduledFor,
                            undefined,
                            undefined,
                            orderTimeZone(order),
                          ),
                      ],
                      [
                        "App says",
                        order.progress.provider === "Not verified"
                          ? undefined
                          : order.progress.provider,
                      ],
                      ["Order", order.id],
                    ]}
                  />
                  {receipt && (
                    <AppReceiptDetails
                      receipt={receipt}
                      clock={(time) => clock(time, orderTimeZone(order))}
                    />
                  )}
                </div>
              )}
            />
          </>
        )}

        {tab === "stores" && (
          <>
            <TotalsStrip
              items={[
                { label: "Stores", value: stores.length },
                { label: "Open", value: stores.filter((row) => row.state.label === "Open").length },
                {
                  label: "Not open",
                  value: stores.filter((row) =>
                    ["Paused", "Closed", "Offline"].includes(row.state.label),
                  ).length,
                },
              ]}
              loading={loaded ? false : notice ? "failed" : true}
            />
            <Panel className="overflow-hidden">
              <ul aria-label="Stores" className="divide-y divide-border">
                {stores.map((row) => (
                  <li key={row.connection.id}>
                    <Link
                      to="/marketplace"
                      search={{ store: row.connection.id }}
                      className="flex min-h-16 items-center gap-3 px-4 py-2.5 hover:bg-secondary/50"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px] font-semibold">
                          {row.connection.displayName}
                        </span>
                        <span className="mt-0.5 block text-[12px] text-muted-foreground">
                          {[
                            row.app,
                            loaded && `${row.dishes} ${row.dishes === 1 ? "dish" : "dishes"}`,
                            row.state.label === "Offline" && row.state.error,
                            row.busy && `busy until ${when(row.busy.until, timeZone)}`,
                            row.state.note &&
                              `${row.state.note.text.toLowerCase()} ${when(row.state.note.at, timeZone)}`,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </span>
                      {loaded && <Pill>{row.state.label}</Pill>}
                      <ChevronRight
                        className="h-4 w-4 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                    </Link>
                  </li>
                ))}
              </ul>
              {!stores.length && (
                <p className="px-4 py-10 text-center text-[13px] text-muted-foreground">
                  No stores linked to this branch.
                </p>
              )}
            </Panel>
          </>
        )}

        {tab === "menu" && store && (
          <StoreMenu
            key={`${scope}:${store.id}`}
            connection={store}
            provider={storeProvider}
            connections={connections}
            providers={providers}
            branchId={branchId}
            headers={headers}
            currency={currency}
            timeZone={timeZone}
            mappings={diagnostics.mappings}
            canEdit={hasPermission(permissions.integrationsMenuSync)}
            edits={menuEdits[store.id] ?? noEdits}
            onEdits={(change) =>
              setMenuEdits((current) => ({
                ...current,
                [store.id]: change(current[store.id] ?? noEdits),
              }))
            }
            onSent={loadDiagnostics}
          />
        )}

        {tab === "settings" && store && currentStore && (
          <StoreSettings
            key={`${scope}:${store.id}`}
            connectionId={store.id}
            storeName={store.displayName}
            appName={storeProvider?.displayName ?? "the app"}
            headers={headers}
            state={currentStore.state}
            when={(at) => when(at, timeZone)}
            working={working}
            canSetStatus={
              Boolean(storeProvider?.capabilities.includes("UPDATE_STORE_STATUS")) &&
              storePolicy.storeStatusSyncEnabled &&
              !["DISABLED", "UNCONFIGURED", "CREDENTIALS_REQUIRED"].includes(store.status) &&
              hasPermission(permissions.integrationsStoreManage)
            }
            canManage={hasPermission(permissions.settingsIntegrationManage)}
            initialPause={{
              duration: storePolicy.defaultPauseDuration,
              delay: storePolicy.defaultPauseDelayMinutes,
            }}
            onStatus={setStoreStatus}
            busy={currentStore.busy}
            onBusy={(change) => void setBusyMode(change)}
            onRecover={
              storeProvider?.capabilities.includes("RECOVER_ACTIVE_ORDERS") && mayManageOrders
                ? () =>
                    void postAction(
                      "/api/seramet/integrations/workers/recover-marketplace-orders",
                      { connectionId: store.id },
                      "Checked. Any missing orders are in now.",
                    )
                : undefined
            }
            onSaved={async () => {
              if (currentScope.current === scope) await refreshConfiguration();
            }}
          />
        )}

        {tab === "attention" && (
          <Panel>
            <PanelHead title="Needs attention" />
            <div className="divide-y divide-border">
              {late.map((order) => (
                <ExceptionRow
                  key={`sla-${order.id}`}
                  title={`Order ${order.number}`}
                  detail={[
                    order.storeName,
                    order.wait || (order.label === "New" && "not accepted yet") || order.label,
                  ].join(" · ")}
                  kind="warning"
                  action={
                    <Btn
                      onClick={() => {
                        clearFilters();
                        setSearch(order.number);
                        setOrderView(viewOf(order));
                        void go("orders");
                      }}
                    >
                      See order
                    </Btn>
                  }
                />
              ))}
              {failures.map((letter) => (
                <ExceptionRow
                  key={letter.id}
                  title={
                    connections.find((connection) => connection.id === letter.connectionId)
                      ?.displayName ?? "A store"
                  }
                  detail="The app did not take an update."
                  kind="danger"
                  action={
                    <a
                      href="/integrations?section=delivery"
                      className="text-[13px] font-semibold text-primary"
                    >
                      See it in Settings
                    </a>
                  }
                />
              ))}
              {!attentionCount && (
                <p className="px-4 py-10 text-center text-[13px] text-muted-foreground">
                  No problems.
                </p>
              )}
            </div>
          </Panel>
        )}
      </div>
    </AppShell>
  );
}

const noEdits: StoreMenuEdits = {};

const clock = (at: string, timeZone: string) =>
  new Date(at).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  });

/** "14:30", or "Sat 14:30" on another day. */
function when(at: string, timeZone: string) {
  const sameDay =
    businessDateForTimestamp(at, timeZone) === businessDateForTimestamp(new Date(), timeZone);
  return new Date(at).toLocaleString([], {
    ...(sameDay ? {} : { weekday: "short" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  });
}

function ExceptionRow({
  title,
  detail,
  kind,
  action,
}: {
  title: string;
  detail: string;
  kind: "warning" | "danger";
  action?: import("react").ReactNode;
}) {
  const Icon = kind === "danger" ? AlertTriangle : Clock3;
  return (
    <div className="flex items-start gap-3 p-4">
      <Icon className={`mt-0.5 h-4 w-4 ${kind === "danger" ? "text-danger" : "text-warning"}`} />
      <div className="min-w-0 break-words">
        <div className="text-[12px] font-semibold">{title}</div>
        <div className="mt-1 text-[11px] text-muted-foreground">{detail}</div>
        {action && <div className="mt-2">{action}</div>}
      </div>
    </div>
  );
}

/** Minutes until the app expects an order that isn't scheduled for later. */
function appReadyMinutes(order: {
  externalSource?: { isScheduled?: boolean; metadata: Record<string, unknown> };
}) {
  return order.externalSource?.isScheduled
    ? undefined
    : minutesUntilReady(appReceiptOf(order)?.readyBy);
}

/** What the app says about the customer and the delivery. */
function AppReceiptDetails({
  receipt,
  clock,
}: {
  receipt: AppReceipt;
  clock: (time: string) => string;
}) {
  const rows = (
    [
      ["Phone", [receipt.phone, receipt.phoneCode && `code ${receipt.phoneCode}`]],
      ["Deliver to", [receipt.doorNumber, receipt.address]],
      ["Instructions", [receipt.handover, receipt.instructions]],
      ["Ready by", [receipt.readyBy && clock(receipt.readyBy)]],
      ["Deliver by", [receipt.deliverBy && clock(receipt.deliverBy)]],
      ["Customer", [receipt.newCustomer && "New customer"]],
      [
        "Disposable items",
        [receipt.disposableItems === undefined ? "" : receipt.disposableItems ? "Yes" : "No"],
      ],
      ...receipt.fees.map((fee) => [fee.label, [formatMoney(fee.amount)]] as [string, string[]]),
      receipt.cashDue
        ? ["Cash due", [formatMoney(receipt.cashDue)]]
        : ["Amount paid", [formatMoney(receipt.customerPaid)]],
    ] as [string, (string | false | undefined)[]][]
  ).flatMap(([label, parts]) => {
    const value = parts.filter(Boolean).join(" · ");
    return value ? [{ label, value }] : [];
  });
  if (!rows.length) return null;
  return (
    <div className="space-y-2">
      <dl className="grid grid-cols-2 gap-2 text-sm">
        {rows.map(({ label, value }) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="break-words font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      {receipt.mapUrl && <MapLink url={receipt.mapUrl} />}
    </div>
  );
}
