import { createFileRoute } from "@tanstack/react-router";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Clock3,
  Printer,
  RefreshCw,
  Search,
  Store,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { Btn, Panel, PanelHead, Status, TD } from "@/components/app/ui";
import { DataTable } from "@/components/app/Tabs";
import {
  FilterSheet,
  filterFieldClass,
  filterLabelClass,
  PageTabs,
  SideSheet,
} from "@/components/app/page-parts";
import { cn } from "@/lib/utils";
import { formatDateTime, formatMoney } from "@/lib/currency";
import { getSerametAccessToken } from "@/lib/access-token";
import { latestDecision, marketplaceProgress } from "@/integrations/marketplace/order-progress";
import { businessDateForTimestamp } from "@/lib/business-date";
import {
  appReceiptOf,
  minutesUntilReady,
  type AppReceipt,
} from "@/integrations/marketplace/app-receipt";
import { MapLink } from "@/components/app/MapLink";
import { printAppReceipt } from "@/lib/app-receipt-printing";
import { permissions } from "@/platform/permissions";
import type {
  MarketplaceSyncPreview,
  NormalizedMarketplaceMenu,
} from "@/integrations/marketplace/types";
import type {
  ExternalResourceMapping,
  IntegrationDeadLetter,
  IntegrationEvent,
  IntegrationHealthRecord,
  IntegrationOutbox,
} from "@/integrations/runtime/models";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import type { ProviderCapability } from "@/platform/types";
import { parseMarketplaceConnectionConfig } from "@/integrations/marketplace/types";
import {
  availabilityLabel,
  orderStage,
  prepCountdown,
  marketplacePreparationLabel,
  matchesMarketplaceReceiptDate,
  restorationTime,
  type AvailabilityDuration,
  type OrderStage,
} from "@/integrations/marketplace/operations-view";
import { StoreMenuEditor } from "@/components/app/StoreMenuEditor";
import { MarketplaceDuration } from "@/components/app/MarketplaceDuration";
import { MarketplacePolicyEditor } from "@/components/app/MarketplacePolicyEditor";
import { pauseStart } from "@/integrations/marketplace/policies";
import { startMarketplaceRefresh } from "@/integrations/marketplace/refresh";
import { availabilityTargets } from "@/integrations/marketplace/availability-scope";
import {
  describeAvailability,
  manualAttempt,
  type AvailabilityOutcome,
  type ManualAttempt,
} from "@/integrations/marketplace/manual-actions";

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
  // `store` opens one linked storefront (from its entry under Marketplace in the side menu).
  validateSearch: (search: Record<string, unknown>): { store?: string; view?: "menu" } => ({
    ...(typeof search["store"] === "string" && search["store"] ? { store: search["store"] } : {}),
    ...(search["view"] === "menu" ? { view: "menu" } : {}),
  }),
  component: MarketplaceControlCentre,
});

type AvailabilityItems = {
  internalItemId: string;
  available: boolean;
  quantityAvailable?: number;
}[];

type Diagnostics = {
  events: IntegrationEvent[];
  mappings: ExternalResourceMapping[];
  outbox: IntegrationOutbox[];
  deadLetters: IntegrationDeadLetter[];
  health: IntegrationHealthRecord[];
};

const emptyDiagnostics: Diagnostics = {
  events: [],
  mappings: [],
  outbox: [],
  deadLetters: [],
  health: [],
};

function MarketplaceControlCentre() {
  const {
    activeTenantId,
    branchId,
    branchLabel,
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
  const store = connections.find((connection) => connection.id === storeParam);
  const [tab, setTab] = useState<
    "ORDERS" | "STORE_MENU" | "MENU_SYNC" | "STORES" | "HISTORY" | "EXCEPTIONS"
  >("ORDERS");
  const history = tab === "HISTORY";
  const [search, setSearch] = useState("");
  const [receivedFrom, setReceivedFrom] = useState("");
  const [receivedTo, setReceivedTo] = useState("");
  const [paymentFilter, setPaymentFilter] = useState("ALL");
  const [now, setNow] = useState(() => new Date());
  const [providerFilter, setProviderFilter] = useState("ALL");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [stage, setStage] = useState<OrderStage>("All active");
  const [selectedConnectionId, setSelectedConnectionId] = useState(
    store?.id ?? connections[0]?.id ?? "",
  );
  const selectedConnection = connections.find(
    (connection) => connection.id === selectedConnectionId,
  );
  const selectedPolicy = parseMarketplaceConnectionConfig(selectedConnection?.configuration ?? {});
  const [duration, setDuration] = useState<AvailabilityDuration>(
    selectedPolicy.defaultUnavailableDuration,
  );
  const [pauseDuration, setPauseDuration] = useState<AvailabilityDuration>(
    selectedPolicy.defaultPauseDuration,
  );
  const [pauseDelay, setPauseDelay] = useState(String(selectedPolicy.defaultPauseDelayMinutes));
  const [busyExtra, setBusyExtra] = useState("15");
  const [busyFor, setBusyFor] = useState("60");
  const currentConnection = useRef(selectedConnectionId);
  useEffect(() => {
    currentConnection.current = selectedConnectionId;
  }, [selectedConnectionId]);
  const [diagnostics, setDiagnostics] = useState<Diagnostics>(emptyDiagnostics);
  const [preview, setPreview] = useState<MarketplaceSyncPreview | null>(null);
  const [unconfirmedPrices, setUnconfirmedPrices] = useState<string[]>([]);
  const [previewMenu, setPreviewMenu] = useState<NormalizedMarketplaceMenu | null>(null);
  const [notice, setNotice] = useState("");
  const [working, setWorking] = useState(false);
  const [selectedOrderId, setSelectedOrderId] = useState("");
  // Until staff type a time, it follows the app's ready time as that counts down.
  const [typedPrepMinutes, setPrepMinutes] = useState<number>();
  const [rejectionReason, setRejectionReason] = useState("");
  const [rejectedOnApp, setRejectedOnApp] = useState(false);
  const [allMarketplaces, setAllMarketplaces] = useState(false);
  const [selectedItems, setSelectedItems] = useState<string[]>([]);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const scope = `${activeTenantId}:${branchId}:${currentUser.id}`;
  const currentScope = useRef(scope);
  const pendingStore = useRef<ManualAttempt | undefined>(undefined);
  const pendingAvailability = useRef<ManualAttempt | undefined>(undefined);
  const pendingBusy = useRef<ManualAttempt | undefined>(undefined);
  const [availabilityReport, setAvailabilityReport] = useState<{
    scope: string;
    store: string;
    details: string[];
    acknowledged: number;
    retry: boolean;
    items: AvailabilityItems;
    resourceType: "ITEM" | "MODIFIER";
    targets: typeof connections;
    restoreDuration: AvailabilityDuration;
    timeZone: string;
  }>();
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
    setRejectionReason("");
    setRejectedOnApp(false);
    setAllMarketplaces(false);
    setStage("All active");
    setReceivedFrom("");
    setReceivedTo("");
    setPaymentFilter("ALL");
    setStatusFilter("ALL");
    setSearch("");
    setSelectedItems([]);
    setPrices({});
    setDiagnostics(emptyDiagnostics);
    setPreview(null);
    setPreviewMenu(null);
    setNotice("");
    setWorking(false);
  }, [scope]);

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
        throw new Error(payload.message ?? "Marketplace diagnostics could not be loaded");
      if (currentScope.current !== scope) return;
      setDiagnostics({
        events: (payload.events ?? []).filter((row) => !row.branchId || row.branchId === branchId),
        mappings: (payload.mappings ?? []).filter(
          (row) => !row.branchId || row.branchId === branchId,
        ),
        outbox: (payload.outbox ?? []).filter((row) => !row.branchId || row.branchId === branchId),
        deadLetters: (payload.deadLetters ?? []).filter(
          (row) => !row.branchId || row.branchId === branchId,
        ),
        health: (payload.health ?? []).filter((row) => !row.branchId || row.branchId === branchId),
      });
    } catch (error) {
      if (currentScope.current === scope)
        setNotice(error instanceof Error ? error.message : "Marketplace diagnostics failed");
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

  const connectionScopeKey = connections.map((connection) => connection.id).join("|");
  // A store page works on that one storefront: its orders, menu and connection.
  useEffect(() => {
    if (!store) {
      setProviderFilter("ALL");
      setTab((current) => (current === "STORE_MENU" ? "ORDERS" : current));
      return;
    }
    setSelectedConnectionId(store.id);
    setProviderFilter(store.id);
    setPreview(null);
    setPreviewMenu(null);
    if (view === "menu") setTab("MENU_SYNC");
  }, [store, view]);
  useEffect(() => {
    if (connections.some((connection) => connection.id === selectedConnectionId)) return;
    setSelectedConnectionId(connections[0]?.id ?? "");
    setPreview(null);
    setPreviewMenu(null);
  }, [connectionScopeKey, connections, selectedConnectionId]);

  const orderTimeZone = (order: { branchId?: string }) =>
    branchRecords.find((branch) => branch.id === order.branchId)?.timezone ?? timeZone;
  const receivedLabel = (order: { branchId?: string; externalSource?: { receivedAt: string } }) =>
    order.externalSource?.receivedAt
      ? formatDateTime(order.externalSource.receivedAt, undefined, undefined, orderTimeZone(order))
      : "Receipt time unavailable";
  const branchOrders = state.orders
    .filter((order) => matchesBranch(order.branchId ?? order.branch))
    .filter((order) => Boolean(order.externalSource))
    .map((order) => {
      const source = order.externalSource!;
      const provider = providers.find((candidate) => candidate.id === source.providerId);
      const receivable = state.marketplaceReceivables.find(
        (candidate) => candidate.id === source.marketplaceReceivableId,
      );
      const health = diagnostics.health.find(
        (candidate) => candidate.connectionId === source.connectionId,
      );
      const receivedAt = new Date(source.receivedAt).getTime();
      const ageMinutes = Math.max(0, Math.floor((now.getTime() - receivedAt) / 60_000));
      const connection = connections.find((candidate) => candidate.id === source.connectionId);
      const slaMinutes = parseMarketplaceConnectionConfig(
        connection?.configuration ?? {},
      ).slaWarningMinutes;
      return {
        ...order,
        progress: marketplaceProgress(order, diagnostics.outbox),
        source,
        provider,
        storeName: connection?.displayName ?? "Unlinked store",
        receivable,
        health,
        ageMinutes,
        slaWarning:
          prepCountdown(order, now).includes("overdue") ||
          (order.status === "HELD" &&
            !source.metadata["acceptanceConfirmedAt"] &&
            ageMinutes >= slaMinutes),
      };
    });
  const filteredOrders = branchOrders
    .filter((order) => providerFilter === "ALL" || order.source.connectionId === providerFilter)
    .filter((order) =>
      matchesMarketplaceReceiptDate(
        order.source.receivedAt,
        receivedFrom,
        receivedTo,
        orderTimeZone(order),
      ),
    )
    .filter(
      (order) =>
        paymentFilter === "ALL" ||
        (order.receivable?.status ?? order.paymentStatus) === paymentFilter,
    )
    .filter((order) =>
      `${order.id} ${order.source.externalOrderId} ${order.source.providerDisplayReference ?? ""} ${order.customer}`
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
    )
    .sort((a, b) => b.source.receivedAt.localeCompare(a.source.receivedAt));

  const completedOnCurrentDay = (order: (typeof branchOrders)[number]) =>
    Boolean(
      order.source.completedAt &&
      businessDateForTimestamp(order.source.completedAt, orderTimeZone(order)) ===
        businessDateForTimestamp(now, orderTimeZone(order)),
    );
  const marketplaceOrders = filteredOrders.filter((order) => {
    if (history) {
      return (
        order.progress.closed &&
        (stage !== "Completed" || completedOnCurrentDay(order)) &&
        (statusFilter === "ALL" || order.progress.progress === statusFilter)
      );
    }
    return (
      !order.progress.closed &&
      (stage === "All active" || orderStage(order, diagnostics.outbox) === stage)
    );
  });

  const orderCards: { stage: OrderStage; label: string; count: number }[] = [
    { stage: "New", label: "New", count: 0 },
    { stage: "Preparing", label: "Preparing", count: 0 },
    { stage: "Ready", label: "Ready", count: 0 },
    { stage: "Scheduled", label: "Scheduled", count: 0 },
    { stage: "Collected", label: "Collected", count: 0 },
    { stage: "Completed", label: "Completed today", count: 0 },
  ];
  for (const order of filteredOrders) {
    const cardStage = order.progress.closed
      ? completedOnCurrentDay(order)
        ? "Completed"
        : null
      : orderStage(order, diagnostics.outbox);
    const card = orderCards.find((candidate) => candidate.stage === cardStage);
    if (card) card.count++;
  }
  const selectOrderCard = (next: OrderStage) => {
    const isSelected = stage === next && (next === "Completed" ? history : !history);
    setStatusFilter("ALL");
    setSelectedOrderId("");
    setTab(next === "Completed" ? "HISTORY" : "ORDERS");
    setStage(isSelected ? "All active" : next);
  };
  const datesReversed = Boolean(receivedFrom && receivedTo && receivedFrom > receivedTo);
  const filtersInUse =
    (receivedFrom || receivedTo ? 1 : 0) +
    (paymentFilter === "ALL" ? 0 : 1) +
    (providerFilter === (store?.id ?? "ALL") ? 0 : 1) +
    (statusFilter === "ALL" ? 0 : 1);
  const clearFilters = () => {
    setReceivedFrom("");
    setReceivedTo("");
    setPaymentFilter("ALL");
    setProviderFilter(store?.id ?? "ALL");
    setStatusFilter("ALL");
  };
  const openExceptions = diagnostics.deadLetters.filter((letter) => letter.status === "OPEN");
  const selectedProvider = providers.find(
    (provider) => provider.id === selectedConnection?.providerId,
  );
  useEffect(() => {
    setDuration(selectedPolicy.defaultUnavailableDuration);
    setAvailabilityReport(undefined);
    setPauseDuration(selectedPolicy.defaultPauseDuration);
    setPauseDelay(String(selectedPolicy.defaultPauseDelayMinutes));
    setAllMarketplaces(false);
    setSelectedItems([]);
    setPrices({});
    setPreview(null);
    setPreviewMenu(null);
  }, [
    scope,
    selectedConnectionId,
    selectedPolicy.defaultUnavailableDuration,
    selectedPolicy.defaultPauseDuration,
    selectedPolicy.defaultPauseDelayMinutes,
  ]);
  useEffect(() => {
    setSelectedOrderId("");
  }, [storeParam]);
  const supports = (capability: ProviderCapability) =>
    Boolean(selectedProvider?.capabilities.includes(capability));
  const canUpdateStore =
    supports("UPDATE_STORE_STATUS") &&
    selectedPolicy.storeStatusSyncEnabled &&
    !!selectedConnection &&
    !["DISABLED", "UNCONFIGURED", "CREDENTIALS_REQUIRED"].includes(selectedConnection.status);
  const selectedMappings = diagnostics.mappings.filter(
    (mapping) => mapping.connectionId === selectedConnectionId,
  );

  const previewSync = async () => {
    if (!selectedConnectionId) return setNotice("Choose a store first.");
    setWorking(true);
    try {
      const response = await fetch(
        `/api/seramet/integrations/marketplace/menu-preview?connectionId=${encodeURIComponent(selectedConnectionId)}`,
        { headers },
      );
      const payload = (await response.json()) as {
        ok?: boolean;
        message?: string;
        menu?: NormalizedMarketplaceMenu;
        preview?: MarketplaceSyncPreview;
        unconfirmedPrices?: string[];
      };
      if (!response.ok || !payload.menu || !payload.preview)
        throw new Error(payload.message ?? "Menu preview failed");
      if (currentScope.current !== scope || currentConnection.current !== selectedConnectionId)
        return;
      setPreview(payload.preview);
      setPreviewMenu(payload.menu);
      setUnconfirmedPrices(payload.unconfirmedPrices ?? []);
      setNotice("Preview ready.");
    } catch (error) {
      if (currentScope.current === scope && currentConnection.current === selectedConnectionId)
        setNotice(error instanceof Error ? error.message : "Menu preview failed");
    } finally {
      if (currentScope.current === scope) setWorking(false);
    }
  };

  const syncMenu = async () => {
    if (!preview) return setNotice("Preview the menu first.");
    await postAction(
      "/api/seramet/integrations/marketplace/menu-sync",
      {
        connectionId: preview.connectionId,
        confirmedMenuHash: preview.menuHash,
        allowDestructive: preview.destructive,
      },
      "Menu synchronization queued.",
    );
  };

  const syncIncremental = async (kind: "availability" | "price") => {
    if (!previewMenu?.items.length || !selectedConnectionId)
      return setNotice("Preview the menu first.");
    if (kind === "availability") {
      setWorking(true);
      try {
        const response = await fetch("/api/seramet/integrations/marketplace/availability-sync", {
          method: "POST",
          headers,
          body: JSON.stringify({ connectionId: selectedConnectionId }),
        });
        const payload = (await response.json()) as {
          ok?: boolean;
          message?: string;
          queued?: number;
        };
        if (!response.ok || payload.ok !== true)
          throw new Error(payload.message ?? "Availability update failed");
        if (currentScope.current !== scope || currentConnection.current !== selectedConnectionId)
          return;
        setNotice(
          payload.queued
            ? `${payload.queued} changed ${payload.queued === 1 ? "dish" : "dishes"} queued.`
            : "Availability is already up to date.",
        );
        await loadDiagnostics();
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Availability update failed");
      } finally {
        setWorking(false);
      }
      return;
    }
    const changed = previewMenu.items.filter((item) => unconfirmedPrices.includes(item.internalId));
    if (!changed.length) return setNotice("Prices are already up to date.");
    setWorking(true);
    try {
      for (const item of changed) {
        if (currentScope.current !== scope || currentConnection.current !== selectedConnectionId)
          return;
        const endpoint = `/api/seramet/integrations/marketplace/${kind}`;
        const body = {
          connectionId: selectedConnectionId,
          internalItemId: item.internalId,
          price: item.price,
          currency: previewMenu.currency,
        };
        const response = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        const payload = (await response.json()) as {
          ok?: boolean;
          message?: string;
          queued?: unknown;
        };
        if (
          !response.ok ||
          payload.ok !== true ||
          !payload.queued ||
          (Array.isArray(payload.queued) && !payload.queued.length)
        ) {
          throw new Error(payload.message ?? `${kind} synchronization failed`);
        }
      }
      setNotice("Price synchronization queued.");
      await loadDiagnostics();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Incremental synchronization failed");
    } finally {
      setWorking(false);
    }
  };

  const setStoreStatus = (status: "OPEN" | "PAUSED" | "CLOSED_TEMPORARILY") => {
    const attempt = manualAttempt(pendingStore.current, [
      scope,
      selectedConnectionId,
      status,
      ...(status === "OPEN" ? [] : [pauseDelay, pauseDuration, timeZone]),
    ]);
    let startsAt: Date;
    let resumeAt: string | undefined;
    try {
      startsAt = status === "OPEN" ? attempt.now : pauseStart(pauseDelay, attempt.now);
      resumeAt = status === "OPEN" ? undefined : restorationTime(pauseDuration, startsAt, timeZone);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Invalid schedule");
      return;
    }
    pendingStore.current = attempt;
    return postAction(
      "/api/seramet/integrations/marketplace/store-status",
      {
        idempotencyKey: attempt.keys[0],
        connectionId: selectedConnectionId,
        status,
        ...(status !== "OPEN"
          ? {
              ...(Number(pauseDelay) > 0 ? { startsAt: startsAt.toISOString() } : {}),
              resumeAt,
            }
          : {}),
      },
      status !== "OPEN" && Number(pauseDelay) > 0
        ? "Store pause scheduled. Awaiting execution and marketplace confirmation."
        : "Store update requested. Awaiting marketplace confirmation.",
      attempt,
    );
  };

  const setBusyMode = async (on: boolean) => {
    // A retried press keeps its key, so the app is not sent the same change twice.
    const attempt = manualAttempt(pendingBusy.current, [
      scope,
      selectedConnectionId,
      on ? [busyExtra, busyFor] : "end",
    ]);
    pendingBusy.current = attempt;
    const done = await postAction(
      "/api/seramet/integrations/marketplace/store-busy",
      on
        ? {
            idempotencyKey: attempt.keys[0],
            connectionId: selectedConnectionId,
            extraMinutes: Number(busyExtra),
            durationMinutes: Number(busyFor),
          }
        : { idempotencyKey: attempt.keys[0], connectionId: selectedConnectionId, end: true },
      on
        ? `Busy mode is on: ${busyExtra} extra minutes for the next ${busyFor} minutes.`
        : "Busy mode is off.",
    );
    if (done && pendingBusy.current === attempt) pendingBusy.current = undefined;
  };

  const recoverOrders = () =>
    postAction(
      "/api/seramet/integrations/workers/recover-marketplace-orders",
      { connectionId: selectedConnectionId },
      "Open orders brought in from the app.",
    );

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
      if (!response.ok || payload.ok !== true) throw new Error(payload.message ?? "Action failed");
      if (attempt) {
        const status = payload.queued?.record?.status;
        if (!status) throw new Error("Store queue status unknown. Retry the same action.");
        if (pendingStore.current === attempt) pendingStore.current = undefined;
        if (status === "PROCESSED")
          success = "Store request already processed. Check confirmed store status.";
        if (status === "DEAD_LETTER") success = "Store update failed. Check exceptions.";
      }
      if (currentScope.current !== scope) return true;
      setNotice(success);
      await loadDiagnostics();
      await syncFromBackend();
      return true;
    } catch (error) {
      if (currentScope.current === scope)
        setNotice(error instanceof Error ? error.message : "Marketplace action failed");
      return false;
    } finally {
      if (currentScope.current === scope) setWorking(false);
    }
  }

  async function setAvailability(
    itemIds: string[],
    available: boolean,
    resourceType: "ITEM" | "MODIFIER" = "ITEM",
  ) {
    const targets = availabilityTargets({
      connections,
      providers,
      tenantId: activeTenantId,
      branchId,
      selectedConnectionId,
      allMarketplaces,
      resourceType,
    });
    if (!targets.length) {
      setNotice("No eligible stores selected.");
      return;
    }
    if (
      allMarketplaces &&
      !window.confirm(
        `${available ? "Restore" : "Mark unavailable"}: ${itemIds.length} item(s) in ${targets.length} stores in ${branchLabel}:\n${targets.map((connection) => connection.displayName).join("\n")}`,
      )
    )
      return;
    return submitAvailability(
      itemIds.map((internalItemId) => ({ internalItemId, available })),
      resourceType,
      targets,
      available ? "MANUAL" : duration,
    );
  }

  async function submitAvailability(
    items: AvailabilityItems,
    resourceType: "ITEM" | "MODIFIER",
    targets: typeof connections,
    restoreDuration: AvailabilityDuration,
  ) {
    const connectionIds = targets.map((connection) => connection.id);
    const attempt = manualAttempt(
      pendingAvailability.current,
      [scope, selectedConnectionId, connectionIds, resourceType, items, restoreDuration, timeZone],
      items.length,
    );
    let restoreAt: string | undefined;
    try {
      restoreAt = restorationTime(restoreDuration, attempt.now, timeZone);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Invalid duration");
      return;
    }
    pendingAvailability.current = attempt;
    setAvailabilityReport(undefined);
    setWorking(true);
    const details: string[] = [];
    let retry = false;
    let acknowledged = 0;
    try {
      for (const [index, item] of items.entries()) {
        if (currentScope.current !== scope || currentConnection.current !== selectedConnectionId)
          return;
        let outcomes: AvailabilityOutcome[] | undefined;
        try {
          const response = await fetch("/api/seramet/integrations/marketplace/availability", {
            method: "POST",
            headers,
            body: JSON.stringify({
              branchId,
              ...item,
              resourceType,
              connectionIds,
              restoreAt,
              idempotencyKey: attempt.keys[index],
            }),
          });
          const payload = (await response.json()) as {
            outcomes?: AvailabilityOutcome[];
            message?: string;
          };
          if (Array.isArray(payload.outcomes)) outcomes = payload.outcomes;
          else if (response.status >= 400 && response.status < 500)
            outcomes = connectionIds.map((connectionId) => ({
              connectionId,
              status: "REJECTED",
              message: payload.message,
            }));
        } catch {
          // A lost response is ambiguous, even if earlier stores or items acknowledged work.
        }
        const result = describeAvailability(targets, outcomes);
        acknowledged += result.acknowledged;
        details.push(item.internalItemId + " - " + result.details);
        retry ||= result.retry;
      }
      if (!retry && pendingAvailability.current === attempt)
        pendingAvailability.current = undefined;
      if (currentScope.current === scope && currentConnection.current === selectedConnectionId) {
        setAvailabilityReport({
          scope,
          store: selectedConnectionId,
          details,
          acknowledged,
          retry,
          items,
          resourceType,
          targets,
          restoreDuration,
          timeZone,
        });
        await loadDiagnostics();
      }
    } finally {
      if (currentScope.current === scope) setWorking(false);
    }
  }

  const attentionCount =
    branchOrders.filter((order) => order.slaWarning).length + openExceptions.length;

  /** An order the app is still waiting to hear about, that this person may answer. */
  const awaitsAnswer = (order: (typeof branchOrders)[number]) =>
    order.status === "HELD" &&
    !order.source.metadata["acceptanceConfirmedAt"] &&
    hasPermission(permissions.integrationsOrdersManage) &&
    (decisionFor(order.source)?.status ?? "DEAD_LETTER") === "DEAD_LETTER";
  const acceptOrder = (orderId: string, minutes: number) =>
    postAction(
      "/api/seramet/integrations/marketplace/decision",
      { branchId, orderId, decision: "ACCEPT", prepMinutes: minutes },
      "Acceptance queued. Awaiting marketplace confirmation.",
    );
  const orderButtons = (order: (typeof branchOrders)[number]) => {
    const view = (label: string) => <Btn onClick={() => setSelectedOrderId(order.id)}>{label}</Btn>;
    if (!awaitsAnswer(order)) return view("View");
    const minutes =
      appReadyMinutes(order) ??
      parseMarketplaceConnectionConfig(
        connections.find((connection) => connection.id === order.source.connectionId)
          ?.configuration ?? {},
      ).defaultPrepMinutes;
    return (
      <div className="flex gap-2">
        {order.provider?.capabilities.includes("ACCEPT_ORDER") && (
          <Btn
            variant="primary"
            className="flex-1 whitespace-nowrap"
            disabled={working}
            onClick={() => void acceptOrder(order.id, minutes)}
          >
            Accept · {minutes} min
          </Btn>
        )}
        {/* Rejecting needs a reason, and changing the minutes needs the form. */}
        {view("Reject or change")}
      </div>
    );
  };

  return (
    <AppShell
      title={store ? store.displayName : "Marketplace"}
      actions={
        <>
          <Btn
            onClick={() => {
              void loadDiagnostics();
              void syncFromBackend();
            }}
            disabled={working}
          >
            <RefreshCw className="h-4 w-4" /> Refresh
          </Btn>
        </>
      }
    >
      {availabilityReport &&
        availabilityReport.scope === scope &&
        availabilityReport.store === selectedConnectionId && (
          <div
            role="status"
            className="mb-4 space-y-2 rounded-md border border-border bg-card px-4 py-3 text-sm"
          >
            <p>
              {availabilityReport.acknowledged} of{" "}
              {availabilityReport.items.length * availabilityReport.targets.length} store-item
              requests queued or processed.
            </p>
            <ul className="max-h-40 overflow-auto break-words">
              {availabilityReport.details.map((detail, index) => (
                <li key={index}>{detail}</li>
              ))}
            </ul>
            {availabilityReport.retry &&
              availabilityReport.timeZone === timeZone &&
              hasPermission(permissions.integrationsMenuSync) && (
                <Btn
                  disabled={working}
                  onClick={() => {
                    const { items, resourceType, targets, restoreDuration } = availabilityReport;
                    if (
                      targets.length > 1 &&
                      !window.confirm(
                        `Retry the same ${items.length} item(s) in ${branchLabel}:\n${targets.map((row) => row.displayName).join("\n")}`,
                      )
                    )
                      return;
                    void submitAvailability(items, resourceType, targets, restoreDuration);
                  }}
                >
                  <RefreshCw className="h-4 w-4" /> Retry same requests
                </Btn>
              )}
          </div>
        )}
      {notice && (
        <div className="mb-4 rounded-md border border-border bg-card px-4 py-3 text-[12px] font-medium">
          {notice}
        </div>
      )}
      {connections.some((connection) => connection.metadata["localSimulation"]) && (
        <div className="mb-4 border-l-4 border-warning bg-warning-soft px-4 py-2 text-sm">
          Test mode · sample orders
        </div>
      )}
      <PageTabs
        label="Marketplace"
        tabs={[
          { key: "ORDERS", label: "Orders" },
          ...(store ? ([{ key: "STORE_MENU", label: "Store menu" }] as const) : []),
          { key: "MENU_SYNC", label: "Menu" },
          { key: "STORES", label: "Stores" },
          { key: "HISTORY", label: "History" },
        ]}
        value={tab}
        onChange={(item) => {
          setTab(item);
          setStatusFilter("ALL");
          setStage("All active");
          setSelectedOrderId("");
        }}
      />
      {attentionCount > 0 && tab !== "EXCEPTIONS" && (
        <button
          type="button"
          onClick={() => setTab("EXCEPTIONS")}
          className="mb-4 flex min-h-12 w-full items-center justify-between gap-3 rounded-xl bg-warning-soft px-4 py-2 text-left text-[14px] font-semibold text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {attentionCount === 1 ? "1 needs attention" : `${attentionCount} need attention`}
          <ChevronRight className="h-4 w-4 shrink-0" aria-hidden />
        </button>
      )}

      {tab === "STORE_MENU" && store && (
        <StoreMenuEditor
          connectionId={store.id}
          storeName={store.displayName}
          headers={headers}
          currency={currency}
          canEdit={hasPermission(permissions.integrationsMenuSync)}
        />
      )}

      {(tab === "ORDERS" || tab === "HISTORY") && (
        <div className="grid gap-3">
          {!history && (
            <div className="grid grid-cols-4 gap-1.5 md:max-w-xl">
              {orderCards
                .filter((card) => !["Collected", "Completed"].includes(card.stage))
                .map((card) => {
                  const selected = stage === card.stage;
                  return (
                    <button
                      key={card.stage}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => selectOrderCard(card.stage)}
                      className={cn(
                        "min-h-16 min-w-0 rounded-xl border px-0.5 py-2 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        selected
                          ? "border-foreground bg-foreground text-background"
                          : "border-border bg-card hover:border-primary/60",
                      )}
                    >
                      <span className="num block text-[18px] font-bold leading-tight">
                        {card.count.toLocaleString()}
                      </span>
                      <span className="block text-[11px] font-semibold min-[380px]:text-[12px]">
                        {card.label}
                      </span>
                    </button>
                  );
                })}
            </div>
          )}
          <SideSheet
            open={Boolean(selectedOrder?.externalSource)}
            onOpenChange={(open) => {
              if (!open) setSelectedOrderId("");
            }}
            title={
              selectedOrder?.externalSource
                ? `Order ${selectedOrder.externalSource.providerDisplayReference ?? selectedOrder.externalSource.externalOrderId}`
                : "Order"
            }
          >
            {selectedOrder?.externalSource && (
              <div className="space-y-3">
                {notice && (
                  <p role="status" className="text-[13px] font-medium">
                    {notice}
                  </p>
                )}
                <div className="grid grid-cols-2 gap-2">
                  <Mini label="Customer" value={selectedOrder.customer} />
                  <Mini label="Order total" value={formatMoney(selectedOrder.total)} />
                  <Mini label="Received" value={receivedLabel(selectedOrder)} />
                  <Mini
                    label="Payment"
                    value={
                      selectedOrder.externalSource.externallyPaid
                        ? "Paid through app"
                        : "Collection due"
                    }
                  />
                </div>
                <h3 className="text-sm font-semibold">Order items</h3>
                <ul className="divide-y divide-border rounded-md border border-border px-3">
                  {selectedOrder.lines.map((line) => (
                    <li key={line.id} className="py-2 text-sm">
                      <div className="font-medium">
                        {line.quantity} × {line.name}
                      </div>
                      {line.itemNote && (
                        <p className="mt-1 text-xs text-muted-foreground">{line.itemNote}</p>
                      )}
                    </li>
                  ))}
                </ul>
                {selectedOrder.kitchenNote && (
                  <p className="rounded-md bg-secondary/40 p-3 text-sm">
                    <span className="font-semibold">Kitchen instructions: </span>
                    {selectedOrder.kitchenNote}
                  </p>
                )}
                {receipt && (
                  <AppReceiptDetails
                    receipt={receipt}
                    clock={(time) =>
                      new Date(time).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                        timeZone,
                      })
                    }
                  />
                )}
                {receipt &&
                  Boolean(selectedOrder.externalSource.metadata["acceptanceConfirmedAt"]) &&
                  hasPermission(permissions.integrationsOrdersManage) && (
                    <Btn
                      disabled={working}
                      onClick={() => {
                        setWorking(true);
                        void printAppReceipt(selectedOrder.id, {
                          tenantId: activeTenantId,
                          branchId,
                        })
                          .then(({ accepted, message }) =>
                            setNotice(accepted ? "Sent to the receipt printer." : message),
                          )
                          .finally(() => setWorking(false));
                      }}
                    >
                      <Printer className="h-4 w-4" /> Print {receipt.app} receipt
                    </Btn>
                  )}
                {selectedOrder.delivery?.rider && <p>Courier: {selectedOrder.delivery.rider}</p>}
                {selectedOrder.externalSource.scheduledFor && (
                  <p>
                    Scheduled for{" "}
                    {new Date(selectedOrder.externalSource.scheduledFor).toLocaleString(undefined, {
                      timeZone,
                    })}{" "}
                    ({timeZone})
                  </p>
                )}
                <div className="flex flex-wrap gap-4">
                  <Status>{marketplaceProgress(selectedOrder, diagnostics.outbox).provider}</Status>
                  <Status>{marketplaceProgress(selectedOrder, diagnostics.outbox).progress}</Status>
                  <span>Saved in POS: {selectedOrder.id}</span>
                </div>
                {selectedOrder.status === "HELD" &&
                  (!decision || decision.status === "DEAD_LETTER") &&
                  !selectedOrder.externalSource.metadata["acceptanceConfirmedAt"] &&
                  hasPermission(permissions.integrationsOrdersManage) && (
                    <div className="flex flex-wrap items-end gap-3">
                      <label className="text-sm">
                        Preparation minutes
                        <input
                          aria-label="Preparation minutes"
                          type="number"
                          min={1}
                          max={maximumPrepMinutes}
                          value={prepMinutes}
                          onChange={(event) => setPrepMinutes(Number(event.target.value))}
                          className="block h-10 w-28 rounded-md border border-border bg-card px-3"
                        />
                      </label>
                      <Btn
                        variant="primary"
                        disabled={
                          working ||
                          !orderProvider?.capabilities.includes("ACCEPT_ORDER") ||
                          !Number.isInteger(prepMinutes) ||
                          prepMinutes < 1 ||
                          prepMinutes > maximumPrepMinutes
                        }
                        onClick={() => void acceptOrder(selectedOrder.id, prepMinutes)}
                      >
                        <Check className="h-4 w-4" />
                        Accept order
                      </Btn>
                      <label className="text-sm">
                        Rejection reason
                        <input
                          maxLength={500}
                          value={rejectionReason}
                          onChange={(event) => setRejectionReason(event.target.value)}
                          className="block h-10 w-full rounded-md border border-border bg-card px-3"
                        />
                      </label>
                      {orderProvider && !orderProvider.capabilities.includes("REJECT_ORDER") && (
                        <label className="flex max-w-sm items-start gap-2 text-sm">
                          <input
                            type="checkbox"
                            className="mt-1"
                            checked={rejectedOnApp}
                            onChange={(event) => setRejectedOnApp(event.target.checked)}
                          />
                          <span>
                            I have rejected it on the {orderProvider.displayName} tablet.{" "}
                            <span className="text-muted-foreground">
                              {orderProvider.displayName} can&apos;t be told from Seramet.
                            </span>
                          </span>
                        </label>
                      )}
                      <Btn
                        disabled={
                          working ||
                          !orderProvider ||
                          !rejectionReason.trim() ||
                          (!orderProvider.capabilities.includes("REJECT_ORDER") && !rejectedOnApp)
                        }
                        onClick={() =>
                          void postAction(
                            "/api/seramet/integrations/marketplace/decision",
                            {
                              branchId,
                              orderId: selectedOrder.id,
                              decision: "REJECT",
                              reason: rejectionReason,
                              ...(orderProvider?.capabilities.includes("REJECT_ORDER")
                                ? {}
                                : { rejectedInProviderApp: true }),
                            },
                            orderProvider?.capabilities.includes("REJECT_ORDER")
                              ? "Rejection queued. Awaiting marketplace confirmation."
                              : "Order rejected and removed from the kitchen.",
                          )
                        }
                      >
                        <X className="h-4 w-4" />
                        Reject order
                      </Btn>
                    </div>
                  )}
                {Boolean(selectedOrder.externalSource.metadata["acceptanceConfirmedAt"]) &&
                  !["READY", "CANCELLED"].includes(selectedOrder.status) &&
                  !selectedOrder.externalSource.pickedUpAt &&
                  !selectedOrder.externalSource.completedAt &&
                  hasPermission(permissions.integrationsOrdersManage) && (
                    <div className="flex flex-wrap items-end gap-3">
                      <label className="text-sm">
                        Ready in minutes
                        <input
                          type="number"
                          min={1}
                          max={maximumPrepMinutes}
                          value={prepMinutes}
                          onChange={(event) => setPrepMinutes(Number(event.target.value))}
                          className="block h-10 w-28 rounded-md border border-border bg-card px-3"
                        />
                      </label>
                      <Btn
                        disabled={
                          working ||
                          !orderProvider?.capabilities.includes("UPDATE_READY_TIME") ||
                          !Number.isInteger(prepMinutes) ||
                          prepMinutes < 1 ||
                          prepMinutes > maximumPrepMinutes
                        }
                        onClick={() =>
                          void postAction(
                            "/api/seramet/integrations/marketplace/ready-time",
                            {
                              branchId,
                              orderId: selectedOrder.id,
                              readyAt: new Date(Date.now() + prepMinutes * 60_000).toISOString(),
                            },
                            "Preparation update requested. Awaiting confirmation.",
                          )
                        }
                      >
                        <Clock3 className="h-4 w-4" /> Update ready time
                      </Btn>
                      {!orderProvider?.capabilities.includes("UPDATE_READY_TIME") && (
                        <span className="text-sm text-muted-foreground">
                          This marketplace does not support ready-time updates.
                        </span>
                      )}
                      <a href="/kitchen" className="text-primary text-sm">
                        Open kitchen
                      </a>
                    </div>
                  )}
                {decision &&
                  decision.status !== "PROCESSED" &&
                  hasPermission(permissions.integrationsOrdersManage) && (
                    <div className="flex flex-wrap items-center gap-3">
                      <Status>{decision.status}</Status>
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
                        <RefreshCw className="h-4 w-4" />
                        Check with delivery app
                      </Btn>
                      {decision.lastError && (
                        <p className="w-full break-words text-sm text-destructive">
                          {decision.lastError}
                        </p>
                      )}
                    </div>
                  )}
              </div>
            )}
          </SideSheet>
          <div className="flex min-w-0 items-center gap-2">
            <label className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-card px-3 focus-within:ring-2 focus-within:ring-ring md:h-9">
              <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <input
                aria-label="Search marketplace orders"
                type="search"
                placeholder="Order number or customer"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="w-full min-w-0 bg-transparent text-[13px] outline-none"
              />
            </label>
            <FilterSheet active={filtersInUse} doneLabel="Show orders">
              <label className={filterLabelClass}>
                Received from
                <input
                  type="date"
                  value={receivedFrom}
                  onChange={(event) => setReceivedFrom(event.target.value)}
                  className={filterFieldClass}
                />
              </label>
              <label className={filterLabelClass}>
                Received to
                <input
                  type="date"
                  value={receivedTo}
                  onChange={(event) => setReceivedTo(event.target.value)}
                  className={filterFieldClass}
                />
              </label>
              <label className={filterLabelClass}>
                Payment
                <Select
                  value={paymentFilter}
                  onChange={setPaymentFilter}
                  options={[
                    { value: "ALL", label: "All payments" },
                    ...Array.from(
                      new Set(
                        branchOrders.map(
                          (order) => order.receivable?.status ?? order.paymentStatus,
                        ),
                      ),
                    )
                      .sort()
                      .map((value) => ({ value, label: value.replaceAll("_", " ") })),
                  ]}
                />
              </label>
              <label className={filterLabelClass}>
                Store
                <Select
                  value={providerFilter}
                  onChange={setProviderFilter}
                  options={[
                    { value: "ALL", label: "All stores" },
                    ...connections.map((connection) => ({
                      value: connection.id,
                      label: connection.displayName,
                    })),
                  ]}
                />
              </label>
              {history && (
                <label className={filterLabelClass}>
                  Order status
                  <Select
                    value={statusFilter}
                    onChange={setStatusFilter}
                    options={[
                      { value: "ALL", label: "All statuses" },
                      ...Array.from(
                        new Set([
                          "Fulfilled",
                          "Cancelled",
                          ...branchOrders
                            .filter((order) => order.progress.closed)
                            .map((order) => order.progress.progress),
                        ]),
                      )
                        .sort()
                        .map((value) => ({ value, label: value })),
                    ]}
                  />
                </label>
              )}
              {datesReversed && (
                <p role="alert" className="col-span-2 text-[12px] text-danger">
                  Received from must not be after received to.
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
                Clear filters
              </Btn>
            </FilterSheet>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-muted-foreground">
            <span role="status">
              {marketplaceOrders.length} {marketplaceOrders.length === 1 ? "order" : "orders"}
              {filtersInUse > 0 && ", filtered"}
            </span>
            {filtersInUse > 0 && (
              <button
                type="button"
                className="min-h-8 font-semibold text-primary underline-offset-2 hover:underline"
                onClick={clearFilters}
              >
                Clear filters
              </button>
            )}
            {stage !== "All active" && (
              <button
                type="button"
                className="min-h-8 font-semibold text-primary underline-offset-2 hover:underline"
                onClick={() => {
                  setStage("All active");
                  setStatusFilter("ALL");
                }}
              >
                {history ? "All history" : "All active orders"}
              </button>
            )}
            {orderCards
              .filter(
                (card) =>
                  card.stage !== stage &&
                  card.count > 0 &&
                  card.stage === (history ? "Completed" : "Collected"),
              )
              .map((card) => (
                <button
                  key={card.stage}
                  type="button"
                  className="min-h-8 font-semibold text-primary underline-offset-2 hover:underline"
                  onClick={() => selectOrderCard(card.stage)}
                >
                  {card.label} ({card.count})
                </button>
              ))}
          </div>
          <Panel>
            <PanelHead
              title={
                history
                  ? stage === "Completed"
                    ? "Completed today"
                    : "Order history"
                  : stage === "All active"
                    ? "Active orders"
                    : stage
              }
            />
            <div className="hidden md:block overflow-x-auto">
              <DataTable
                cols={[
                  "Order",
                  "Customer",
                  { l: "Amount", r: true },
                  "Received date / time",
                  "Preparation",
                  "Status",
                  "Delivery app",
                  "Settlement",
                  "",
                ]}
              >
                {marketplaceOrders.map((order) => (
                  <tr key={order.id} className="hover:bg-secondary/50">
                    <TD>
                      <div className="num font-semibold">
                        {order.source.providerDisplayReference ?? order.source.externalOrderId}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {order.provider?.displayName ?? "Delivery app"} · {order.storeName}
                      </div>
                    </TD>
                    <TD>{order.customer}</TD>
                    <TD className="num text-right font-semibold">{formatMoney(order.total)}</TD>
                    <TD className="num text-muted-foreground">{receivedLabel(order)}</TD>
                    <TD className={order.slaWarning ? "font-semibold text-warning" : ""}>
                      {marketplacePreparationLabel(
                        order,
                        now,
                        orderTimeZone(order),
                        order.progress.closed,
                      )}
                    </TD>
                    <TD>
                      <Status>{order.progress.progress}</Status>
                    </TD>
                    <TD>
                      <Status>{order.progress.provider}</Status>
                    </TD>
                    <TD>
                      <Status>{order.receivable?.status ?? order.paymentStatus}</Status>
                    </TD>
                    <TD>{orderButtons(order)}</TD>
                  </tr>
                ))}
                {!marketplaceOrders.length && (
                  <tr>
                    <TD colSpan={9} className="text-muted-foreground">
                      No orders here.
                    </TD>
                  </tr>
                )}
              </DataTable>
            </div>
            <div className="grid gap-3 p-3 md:hidden">
              {marketplaceOrders.map((order) => (
                <article
                  key={order.id}
                  className="grid gap-3 rounded-xl border border-border bg-card p-3.5 shadow-card"
                >
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <h3 className="text-[15px] font-bold [overflow-wrap:anywhere]">
                        {order.provider?.displayName ?? "Delivery app"}{" "}
                        {order.source.providerDisplayReference ?? order.source.externalOrderId}
                      </h3>
                      <p className="mt-0.5 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
                        {order.lines.map((line) => `${line.quantity} ${line.name}`).join(", ") ||
                          order.customer}
                      </p>
                      <p
                        className={cn(
                          "mt-0.5 text-[12px]",
                          order.slaWarning ? "font-semibold text-warning" : "text-muted-foreground",
                        )}
                      >
                        {marketplacePreparationLabel(
                          order,
                          now,
                          orderTimeZone(order),
                          order.progress.closed,
                        )}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="num text-[15px] font-bold">{formatMoney(order.total)}</div>
                      <div className="mt-1">
                        <Status>{order.progress.progress}</Status>
                      </div>
                    </div>
                  </div>
                  {orderButtons(order)}
                </article>
              ))}
              {!marketplaceOrders.length && <Empty text="No orders here." />}
            </div>
          </Panel>
        </div>
      )}

      {tab === "MENU_SYNC" && (
        <div className="mt-4 grid gap-4">
          <Panel>
            <PanelHead
              title="Marketplace menu"
              sub={selectedConnection?.displayName ?? "Select a marketplace"}
              right={<Store className="h-4 w-4 text-primary" />}
            />
            <div className="space-y-4 p-4">
              <Select
                value={selectedConnectionId}
                onChange={(value) => {
                  setSelectedConnectionId(value);
                  setPreview(null);
                  setPreviewMenu(null);
                  setSelectedItems([]);
                }}
                options={connections.map((connection) => ({
                  value: connection.id,
                  label: connection.displayName,
                }))}
              />
              <div className="flex flex-wrap gap-2">
                <Btn
                  onClick={() => void previewSync()}
                  disabled={
                    working ||
                    !selectedConnectionId ||
                    !hasPermission(permissions.integrationsMenuSync)
                  }
                >
                  Review menu
                </Btn>
                <Btn
                  onClick={() => void syncMenu()}
                  disabled={
                    working ||
                    !preview ||
                    !supports("SYNC_MENU") ||
                    !hasPermission(permissions.integrationsMenuSync)
                  }
                >
                  Publish menu
                </Btn>
                <Btn
                  onClick={() => void syncIncremental("availability")}
                  disabled={
                    working ||
                    !previewMenu ||
                    !supports("SYNC_AVAILABILITY") ||
                    !hasPermission(permissions.integrationsMenuSync)
                  }
                >
                  Update availability
                </Btn>
                <Btn
                  onClick={() => void syncIncremental("price")}
                  disabled={
                    working ||
                    !previewMenu ||
                    !supports("SYNC_PRICES") ||
                    !hasPermission(permissions.integrationsMenuSync)
                  }
                >
                  Update prices
                </Btn>
              </div>
              {selectedProvider && !supports("SYNC_MENU") && (
                <div className="rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-[11px] text-warning">
                  {selectedProvider.displayName} does not support full menu publishing on this
                  connection.
                </div>
              )}
              {preview ? (
                <>
                  {previewMenu && hasPermission(permissions.integrationsMenuSync) && (
                    <section className="space-y-3 border-y border-border py-3">
                      <div className="flex flex-wrap gap-3 items-end">
                        <label className="flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={allMarketplaces}
                            onChange={(event) => setAllMarketplaces(event.target.checked)}
                          />
                          All marketplaces in this branch
                        </label>
                        <MarketplaceDuration
                          label="Unavailable for"
                          value={duration}
                          onChange={setDuration}
                          timeZone={timeZone}
                        />
                      </div>
                      <div className="flex flex-wrap gap-2 items-center">
                        <label className="flex gap-2 items-center text-sm">
                          <input
                            type="checkbox"
                            checked={
                              previewMenu.items.length > 0 &&
                              selectedItems.length === previewMenu.items.length
                            }
                            onChange={(event) =>
                              setSelectedItems(
                                event.target.checked
                                  ? previewMenu.items.map((item) => item.internalId)
                                  : [],
                              )
                            }
                          />
                          Select all items
                        </label>
                        <Btn
                          disabled={working || !selectedItems.length}
                          onClick={() => void setAvailability(selectedItems, false)}
                        >
                          <X className="h-4 w-4" />
                          Mark selected unavailable
                        </Btn>
                        <Btn
                          disabled={working || !selectedItems.length}
                          onClick={() => void setAvailability(selectedItems, true)}
                        >
                          <Check className="h-4 w-4" />
                          Restore selected
                        </Btn>
                      </div>
                      {previewMenu.items.map((item) => {
                        const mapping = selectedMappings.find(
                          (row) =>
                            row.resourceType === "ITEM" && row.internalId === item.internalId,
                        );
                        const desired = mapping?.metadata["availabilityOverride"] as
                          { available?: boolean; restoreAt?: string } | undefined;
                        const available = desired?.available ?? item.available;
                        return (
                          <div
                            key={item.internalId}
                            className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-2"
                          >
                            <div className="min-w-0 flex-1">
                              <label className="flex gap-2 items-center text-sm font-semibold break-words">
                                <input
                                  type="checkbox"
                                  checked={selectedItems.includes(item.internalId)}
                                  onChange={(event) =>
                                    setSelectedItems((current) =>
                                      event.target.checked
                                        ? [...current, item.internalId]
                                        : current.filter((id) => id !== item.internalId),
                                    )
                                  }
                                />
                                {item.name}
                              </label>
                              <div className="text-xs text-muted-foreground">
                                {availabilityLabel(mapping)}
                              </div>
                              {supports("SYNC_PRICES") && (
                                <div className="mt-2 flex flex-wrap items-center gap-2">
                                  <label className="text-xs">
                                    Marketplace price ({previewMenu.currency})
                                    <input
                                      aria-label={`Price for ${item.name}`}
                                      type="number"
                                      min={0}
                                      step="0.01"
                                      value={
                                        prices[`${selectedConnectionId}:${item.internalId}`] ??
                                        item.price
                                      }
                                      onChange={(event) =>
                                        setPrices((current) => ({
                                          ...current,
                                          [`${selectedConnectionId}:${item.internalId}`]:
                                            event.target.value,
                                        }))
                                      }
                                      className="ml-2 h-9 w-28 rounded-md border border-border bg-card px-2"
                                    />
                                  </label>
                                  <Btn
                                    disabled={
                                      working ||
                                      !mapping ||
                                      !(
                                        prices[`${selectedConnectionId}:${item.internalId}`] ?? ""
                                      ).trim() ||
                                      !Number.isFinite(
                                        Number(
                                          prices[`${selectedConnectionId}:${item.internalId}`],
                                        ),
                                      ) ||
                                      Number(prices[`${selectedConnectionId}:${item.internalId}`]) <
                                        0
                                    }
                                    onClick={() =>
                                      void postAction(
                                        "/api/seramet/integrations/marketplace/price",
                                        {
                                          connectionId: selectedConnectionId,
                                          internalItemId: item.internalId,
                                          price: Number(
                                            prices[`${selectedConnectionId}:${item.internalId}`],
                                          ),
                                          currency: previewMenu.currency,
                                        },
                                        "Price update requested for this marketplace.",
                                      )
                                    }
                                  >
                                    Send price
                                  </Btn>
                                </div>
                              )}
                              {desired?.restoreAt && (
                                <div className="text-xs text-muted-foreground">
                                  Restoration check:{" "}
                                  {new Date(desired.restoreAt).toLocaleString(undefined, {
                                    timeZone,
                                  })}{" "}
                                  ({timeZone})
                                </div>
                              )}
                              <ul className="text-xs space-y-1 mt-1">
                                {connections
                                  .filter(
                                    (connection) =>
                                      allMarketplaces || connection.id === selectedConnectionId,
                                  )
                                  .map((connection) => {
                                    const channel = diagnostics.mappings.find(
                                      (row) =>
                                        row.connectionId === connection.id &&
                                        row.resourceType === "ITEM" &&
                                        row.internalId === item.internalId,
                                    );
                                    return (
                                      <li key={connection.id} className="break-words">
                                        {connection.displayName}:{" "}
                                        {channel ? availabilityLabel(channel) : "No item mapping"}
                                        {channel?.lastError ? ` · ${channel.lastError}` : ""}
                                      </li>
                                    );
                                  })}
                              </ul>
                            </div>
                            <Btn
                              disabled={
                                working ||
                                (!allMarketplaces && (!mapping || !supports("SYNC_AVAILABILITY")))
                              }
                              onClick={() => void setAvailability([item.internalId], !available)}
                            >
                              {available ? (
                                <X className="h-4 w-4" />
                              ) : (
                                <Check className="h-4 w-4" />
                              )}
                              {available ? "Mark unavailable" : "Restore item"}
                            </Btn>
                          </div>
                        );
                      })}
                    </section>
                  )}
                  {selectedMappings.some((row) => row.resourceType === "MODIFIER") && (
                    <section className="space-y-2 border-y border-border py-3">
                      <h3 className="font-semibold">Modifiers</h3>
                      {selectedMappings
                        .filter((row) => row.resourceType === "MODIFIER")
                        .map((mapping) => {
                          const desired = mapping.metadata["availabilityOverride"] as
                            { available?: boolean } | undefined;
                          return (
                            <div
                              key={mapping.id}
                              className="flex flex-wrap gap-3 justify-between items-center"
                            >
                              <div>
                                <p>
                                  {String(mapping.metadata["displayName"] ?? mapping.internalId)}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  {availabilityLabel(mapping)}
                                </p>
                              </div>
                              <Btn
                                disabled={
                                  working ||
                                  !supports("SYNC_MODIFIERS") ||
                                  !supports("SYNC_AVAILABILITY") ||
                                  !hasPermission(permissions.integrationsMenuSync)
                                }
                                onClick={() =>
                                  void setAvailability(
                                    [mapping.internalId],
                                    desired?.available === false,
                                    "MODIFIER",
                                  )
                                }
                              >
                                {desired?.available === false
                                  ? "Restore modifier"
                                  : "Mark unavailable"}
                              </Btn>
                            </div>
                          );
                        })}
                      {!supports("SYNC_MODIFIERS") && (
                        <p className="text-sm text-muted-foreground">
                          Modifier updates are not supported by this marketplace.
                        </p>
                      )}
                    </section>
                  )}
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <Mini label="Unchanged" value={String(preview.counts.unchanged)} />
                    <Mini label="Price changes" value={String(preview.counts.priceChanges)} />
                    <Mini label="Availability" value={String(preview.counts.availabilityChanges)} />
                    <Mini label="New" value={String(preview.counts.newItems)} />
                    <Mini
                      label="Unlinked products"
                      value={String(preview.counts.unmapped)}
                      warning={preview.counts.unmapped > 0}
                    />
                    <Mini
                      label="Removed"
                      value={String(preview.counts.removed)}
                      warning={preview.counts.removed > 0}
                    />
                    <Mini
                      label="Conflicts"
                      value={String(preview.counts.conflicts)}
                      warning={preview.counts.conflicts > 0}
                    />
                    <Mini
                      label="Generated"
                      value={new Date(preview.generatedAt).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    />
                  </div>
                  <div className="max-h-[420px] overflow-y-auto rounded-md border border-border">
                    {preview.operations.map((operation) => (
                      <div
                        key={`${operation.internalId}-${operation.operation}`}
                        className="flex items-center justify-between gap-3 border-b border-border px-3 py-2 last:border-0"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-[12px] font-semibold">{operation.name}</div>
                          <div className="truncate text-[10px] text-muted-foreground">
                            {operation.externalId ?? "—"}
                          </div>
                        </div>
                        <Status>{operation.operation.replaceAll("_", " ")}</Status>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <Empty text="Select a store and review its online menu." />
              )}
            </div>
          </Panel>
        </div>
      )}
      {tab === "STORES" && (
        <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <Panel>
            <PanelHead title="Your online stores" sub="Select a store to manage its availability" />
            <div className="divide-y divide-border">
              {connections.map((connection) => {
                const mapping = diagnostics.mappings.find(
                  (row) => row.connectionId === connection.id && row.resourceType === "STORE",
                );
                const provider = providers.find((row) => row.id === connection.providerId);
                const confirmed = mapping?.metadata["confirmedStoreStatus"];
                const label =
                  mapping?.syncStatus === "FAILED"
                    ? "Needs attention"
                    : mapping?.syncStatus === "PENDING"
                      ? "Updating store"
                      : typeof confirmed === "string"
                        ? `Confirmed: ${confirmed.toLowerCase()}`
                        : "Status not verified";
                return (
                  <div key={connection.id} className="space-y-3 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="break-words font-semibold">{connection.displayName}</div>
                        <div className="text-xs text-muted-foreground">
                          {provider?.displayName ?? "Delivery app"}
                        </div>
                        <ProviderStoreStatusLine
                          status={mapping?.metadata["providerStoreStatus"]}
                          app={provider?.displayName ?? "the app"}
                          timeZone={timeZone}
                        />
                      </div>
                      <Status>{label}</Status>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Btn
                        variant={connection.id === selectedConnectionId ? "primary" : "default"}
                        onClick={() => {
                          setSelectedConnectionId(connection.id);
                          setPreview(null);
                          setPreviewMenu(null);
                          setSelectedItems([]);
                        }}
                      >
                        Manage store
                      </Btn>
                      <Btn
                        onClick={() => {
                          setSelectedConnectionId(connection.id);
                          setPreview(null);
                          setPreviewMenu(null);
                          setSelectedItems([]);
                          setTab("MENU_SYNC");
                        }}
                      >
                        Store menu
                      </Btn>
                    </div>
                  </div>
                );
              })}
              {!connections.length && <Empty text="No online stores linked to this branch." />}
            </div>
          </Panel>
          <Panel>
            <PanelHead
              title="Store availability"
              sub={selectedConnection?.displayName ?? "Select a store"}
            />
            <div className="space-y-4 p-4">
              <Select
                value={selectedConnectionId}
                onChange={(value) => {
                  setSelectedConnectionId(value);
                  setPreview(null);
                  setPreviewMenu(null);
                  setSelectedItems([]);
                }}
                options={connections.map((connection) => ({
                  value: connection.id,
                  label: connection.displayName,
                }))}
              />
              <div className="text-sm" role="status">
                {(() => {
                  const mapping = selectedMappings.find((row) => row.resourceType === "STORE");
                  const desired = mapping?.metadata["storeOverride"] as
                    { status?: string; startsAt?: string; resumeAt?: string } | undefined;
                  return (
                    <>
                      <strong>
                        {desired?.startsAt && Date.parse(desired.startsAt) > Date.now()
                          ? "Pause scheduled"
                          : mapping?.syncStatus === "PENDING"
                            ? "Updating store"
                            : mapping?.syncStatus === "FAILED"
                              ? "Store update failed"
                              : mapping?.metadata["confirmedStoreStatus"]
                                ? `Confirmed: ${String(mapping.metadata["confirmedStoreStatus"]).toLowerCase()}`
                                : "Store status not verified"}
                      </strong>
                      {desired?.startsAt && Date.parse(desired.startsAt) > Date.now() && (
                        <p>
                          Starts{" "}
                          {new Date(desired.startsAt).toLocaleString(undefined, { timeZone })} (
                          {timeZone})
                        </p>
                      )}
                      {desired?.resumeAt && (
                        <p>
                          Reopens{" "}
                          {new Date(desired.resumeAt).toLocaleString(undefined, { timeZone })} (
                          {timeZone})
                        </p>
                      )}
                      <ProviderStoreStatusLine
                        status={mapping?.metadata["providerStoreStatus"]}
                        app={
                          providers.find((row) => row.id === selectedConnection?.providerId)
                            ?.displayName ?? "the app"
                        }
                        timeZone={timeZone}
                      />
                      {mapping?.lastError && <p className="text-warning">{mapping.lastError}</p>}
                    </>
                  );
                })()}
              </div>
              <label className="block text-sm">
                Pause delay (minutes)
                <input
                  aria-label="Pause delay minutes"
                  type="number"
                  min={0}
                  max={10080}
                  step={1}
                  value={pauseDelay}
                  onChange={(event) => setPauseDelay(event.target.value)}
                  className="mt-1 h-10 w-full rounded-md border border-border bg-card px-2"
                />
              </label>
              <MarketplaceDuration
                label="Pause duration"
                value={pauseDuration}
                onChange={setPauseDuration}
                timeZone={timeZone}
              />
              {selectedConnection && hasPermission(permissions.settingsIntegrationManage) && (
                <MarketplacePolicyEditor
                  key={`${scope}:${selectedConnectionId}`}
                  connectionId={selectedConnectionId}
                  headers={headers}
                  timeZone={timeZone}
                  onSaved={async () => {
                    if (currentScope.current === scope) await refreshConfiguration();
                  }}
                />
              )}
              <details className="rounded-md border border-border p-3">
                <summary className="cursor-pointer text-sm font-medium">
                  Store update details
                </summary>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <Mini
                    label="Linked stores"
                    value={String(
                      selectedMappings.filter((mapping) => mapping.resourceType === "STORE").length,
                    )}
                  />
                  <Mini
                    label="Linked products"
                    value={String(
                      selectedMappings.filter((mapping) => mapping.resourceType === "ITEM").length,
                    )}
                  />
                  <Mini
                    label="Unlinked products"
                    value={String(
                      selectedMappings.filter((mapping) =>
                        ["UNMAPPED", "CONFLICT"].includes(mapping.status),
                      ).length,
                    )}
                  />
                  <Mini
                    label="Updates pending"
                    value={String(
                      selectedMappings.filter((mapping) => mapping.syncStatus === "PENDING").length,
                    )}
                  />
                </div>
              </details>
              <div className="grid grid-cols-3 gap-2">
                <Btn
                  onClick={() => void setStoreStatus("OPEN")}
                  disabled={
                    !selectedConnectionId ||
                    working ||
                    !canUpdateStore ||
                    !hasPermission(permissions.integrationsStoreManage)
                  }
                >
                  Open
                </Btn>
                <Btn
                  onClick={() => void setStoreStatus("PAUSED")}
                  disabled={
                    !selectedConnectionId ||
                    working ||
                    !canUpdateStore ||
                    !hasPermission(permissions.integrationsStoreManage)
                  }
                >
                  Pause
                </Btn>
                <Btn
                  onClick={() => void setStoreStatus("CLOSED_TEMPORARILY")}
                  disabled={
                    !selectedConnectionId ||
                    working ||
                    !canUpdateStore ||
                    !hasPermission(permissions.integrationsStoreManage)
                  }
                >
                  Close
                </Btn>
              </div>
              {!canUpdateStore && (
                <p className="text-sm text-muted-foreground">
                  Store availability updates are disabled or unsupported on this connection.
                </p>
              )}
              {canUpdateStore && hasPermission(permissions.integrationsStoreManage) && (
                <BusyModeControls
                  mapping={selectedMappings.find((row) => row.resourceType === "STORE")}
                  extra={busyExtra}
                  onExtra={setBusyExtra}
                  duration={busyFor}
                  onDuration={setBusyFor}
                  disabled={!selectedConnectionId || working}
                  onSet={(on) => void setBusyMode(on)}
                  timeZone={timeZone}
                />
              )}
              {supports("RECOVER_ACTIVE_ORDERS") &&
                hasPermission(permissions.integrationsOrdersManage) && (
                  <Btn
                    className="w-full"
                    onClick={() => void recoverOrders()}
                    disabled={!selectedConnectionId || working}
                  >
                    <RefreshCw className="h-4 w-4" /> Check for missing orders
                  </Btn>
                )}
              <a
                href="/integrations?section=delivery"
                className="block rounded-md border border-border px-3 py-2 text-center text-[12px] font-semibold text-primary hover:bg-secondary"
              >
                Manage store connection in Settings
              </a>
            </div>
          </Panel>
        </div>
      )}

      {tab === "EXCEPTIONS" && (
        <Panel className="mt-4">
          <PanelHead
            title="Needs attention"
            right={<Btn onClick={() => setTab("ORDERS")}>Back to orders</Btn>}
          />
          <div className="divide-y divide-border">
            {branchOrders
              .filter((order) => order.slaWarning)
              .map((order) => (
                <ExceptionRow
                  key={`sla-${order.id}`}
                  title={`${order.source.providerDisplayReference ?? order.source.externalOrderId} needs attention`}
                  detail={`${order.provider?.displayName ?? "Marketplace"} · Received ${receivedLabel(order)}`}
                  kind="warning"
                  action={
                    <Btn
                      onClick={() => {
                        setTab("ORDERS");
                        setSelectedOrderId(order.id);
                      }}
                    >
                      Review order
                    </Btn>
                  }
                />
              ))}
            {openExceptions.map((letter) => (
              <ExceptionRow
                key={letter.id}
                title={`${connections.find((connection) => connection.id === letter.connectionId)?.displayName ?? "Marketplace"}: update needs review`}
                detail="The delivery app update could not be confirmed."
                kind="danger"
                action={
                  <a href="/integrations?section=delivery" className="text-primary text-sm">
                    Review in Settings
                  </a>
                }
              />
            ))}
            {!openExceptions.length && !branchOrders.some((order) => order.slaWarning) && (
              <Empty text="No problems." />
            )}
          </div>
        </Panel>
      )}
    </AppShell>
  );
}

function Select({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <select
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className="h-9 min-w-0 rounded-md border border-border bg-card px-3 text-[12px] text-foreground"
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
function Mini({
  label,
  value,
  warning = false,
}: {
  label: string;
  value: string;
  warning?: boolean;
}) {
  return (
    <div
      className={`min-w-0 rounded-md border px-2.5 py-2 ${warning ? "border-warning/40 bg-warning-soft" : "border-border bg-secondary/40"}`}
    >
      <div className="text-[10px] text-muted-foreground">{label}</div>
      <div
        className={`mt-0.5 break-words text-[11px] font-semibold ${warning ? "text-warning" : ""}`}
      >
        {value}
      </div>
    </div>
  );
}
function Empty({ text }: { text: string }) {
  return <div className="p-8 text-center text-[12px] text-muted-foreground">{text}</div>;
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

/**
 * Busy mode: the app adds preparation time for a while and the store stays online. The app
 * ends it by itself when the time is up.
 */
function BusyModeControls({
  mapping,
  extra,
  onExtra,
  duration,
  onDuration,
  disabled,
  onSet,
  timeZone,
}: {
  mapping: { metadata: Record<string, unknown> } | undefined;
  extra: string;
  onExtra: (value: string) => void;
  duration: string;
  onDuration: (value: string) => void;
  disabled: boolean;
  onSet: (on: boolean) => void;
  timeZone: string;
}) {
  const busy = mapping?.metadata["busyMode"] as
    { extraMinutes?: number; until?: string } | undefined;
  const active = Boolean(busy?.until && Date.parse(busy.until) > Date.now());
  const until = busy?.until
    ? new Date(busy.until).toLocaleTimeString(undefined, {
        timeZone,
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
  const minutes = (values: number[]) =>
    values.map((value) => ({ value: String(value), label: `${value} minutes` }));
  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      <div className="text-sm font-semibold">Busy mode</div>
      <p className="text-xs text-muted-foreground">
        {active
          ? `On: ${busy?.extraMinutes ?? "?"} extra minutes until ${until}.`
          : "Adds preparation time on the app for a while. The store stays online."}
      </p>
      <div className="grid grid-cols-2 gap-2">
        <label className="grid gap-1 text-xs">
          Extra time
          <Select value={extra} onChange={onExtra} options={minutes([10, 15, 20, 30, 45])} />
        </label>
        <label className="grid gap-1 text-xs">
          For
          <Select value={duration} onChange={onDuration} options={minutes([30, 60, 90, 120])} />
        </label>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Btn onClick={() => onSet(true)} disabled={disabled}>
          {active ? "Change busy mode" : "Turn on busy mode"}
        </Btn>
        <Btn onClick={() => onSet(false)} disabled={disabled || !active}>
          End busy mode
        </Btn>
      </div>
    </div>
  );
}

/**
 * The delivery app's own status for a store, read every few minutes, so staff see when the app
 * has taken the store offline, whoever did it.
 */
function ProviderStoreStatusLine({
  status,
  app,
  timeZone,
}: {
  status: unknown;
  app: string;
  timeZone: string;
}) {
  const read = status as
    | {
        online?: boolean;
        reason?: string;
        offlineUntil?: string;
        checkedAt?: string;
        lastCheckError?: string;
      }
    | undefined;
  if (!read || typeof read.online !== "boolean") return null;
  const at = (value: string) =>
    new Date(value).toLocaleString(undefined, { timeZone, hour: "2-digit", minute: "2-digit" });
  return (
    <p className={`text-xs ${read.online ? "text-muted-foreground" : "text-warning"}`}>
      {read.online
        ? `Online on ${app}`
        : `Offline on ${app}: ${read.reason ?? "no reason given"}${
            read.offlineUntil ? `, back at ${at(read.offlineUntil)}` : ""
          }`}
      {read.checkedAt ? ` (checked ${at(read.checkedAt)})` : ""}
    </p>
  );
}
