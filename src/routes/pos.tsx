import { plainStatus } from "@/lib/plain-status";
import { ServiceTimer } from "@/components/app/ServiceTimer";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { deliverySettings, type DeliveryCharge } from "@/delivery/delivery-charge";
import { DeliveryChargeFields } from "@/delivery/DeliveryChargeFields";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Clock,
  Flame,
  Minus,
  Plus,
  Printer,
  Search,
  Wifi,
  WifiOff,
  RefreshCcw,
  Trash2,
  X,
} from "lucide-react";
import { AppShell } from "@/components/app/AppShell";
import { OrderIsland, type OrderIslandNotice } from "@/components/app/OrderIsland";
import { PanelResizeHandle } from "@/components/app/PanelResizeHandle";
import { usePanelWidth } from "@/hooks/use-panel-width";
import { PosCustomerPicker } from "@/components/app/PosCustomerPicker";
import { DeliveryCustomerSuggestions } from "@/components/app/DeliveryCustomerSuggestions";
import {
  describesCustomer,
  fillFromCustomer,
  savedDeliveryCharge,
  type DeliveryFields,
} from "@/crm/delivery-autofill";
import { VoidOrderDialog } from "@/components/app/VoidOrderDialog";
import { orderChannelDispatchError } from "@/orders/order-channel-service";
import { UpcomingScheduledOrders } from "@/components/app/UpcomingScheduledOrders";
import { branchLocalTimeToIso } from "@/orders/scheduled-orders";
import {
  linkedOrderCustomer,
  resolvePosCustomer,
  type PosCustomerIdentity,
  type PosCustomerSelection,
} from "@/crm/pos-customer-link";
import { Btn, Status } from "@/components/app/ui";
import { activeLocale, formatMoney } from "@/lib/currency";
import {
  acknowledgedKitchenDispatch,
  formatPosClock,
  filterPosOrdersByChannel,
  mayRecallPosOrder,
  pendingPosOrders,
  resolvePosOrderChannel,
  resolvePosTimeZone,
} from "@/lib/pos-workflow";
import { activeKitchenPrintBypass } from "@/lib/kitchen-print-bypass";
import { permissions } from "@/platform/permissions";
import { connectionPresentation, syncActivityLabel } from "@/lib/pos-sync-status";
import { shouldHydratePosOrder } from "@/lib/transaction-refresh-coordinator";
import {
  posDraftKey,
  readPosDeliveryContact,
  readPosDraft,
  writePosDeliveryContact,
  writePosDraft,
} from "@/lib/pos-draft";
import { tracePos } from "@/lib/pos-lifecycle-trace";
import { useCrmApi } from "@/crm/use-crm";
import type { CustomerProfile } from "@/crm/types";
import { useOperationalMenu } from "@/hooks/use-operational-menu";
import { posMenuPrice } from "@/lib/pos-menu-pricing";
import { ruleAmountMinor, vatTotals } from "@/lib/vat-rules";
import {
  INITIAL_POS_MENU_ITEMS,
  POS_MENU_PAGE_SIZE,
  shouldLoadNextPosMenuPage,
  visiblePosMenuItems,
} from "@/lib/pos-menu-view";
import { useSerametPrintQueue } from "@/hooks/use-seramet-print-queue";
import { useItemCounts } from "@/item-counts/use-item-counts";
import { afterOrder, isRunningLow, sellableOf } from "@/item-counts/types";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { ReadyCheckPrompt } from "@/components/app/ReadyCheckPrompt";
import { useAppContext } from "@/lib/app-context";
import {
  nextTransactionRecordId,
  TransactionEngine,
  type OrderDraft,
  type TransactionLine,
  type TransactionOrder,
} from "@/lib/transaction-engine";
import { payoutApproverLabel } from "@/payments/cash-controls";
import { similarAppOrder } from "@/payments/manual-app-order";
import { clockTimeBefore } from "@/lib/order-time";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import { posInvoicePricing } from "@/payments/pos-invoice-components";
import { majorFromMinor, parseMajorAmount } from "@/payments/money";
import { SerametPrintService, type OrderForPrint } from "@/lib/seramet-print-service";
import { bridgeConfigReady } from "@/lib/print-bridge-client-config";
import { billingRecordToPrintOrder } from "@/lib/print-order-adapter";
import { AddTableDialog } from "@/components/app/AddTableDialog";
import { TillCash } from "@/components/app/TillCash";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/** Stock worked out from recipes keeps its own small limit; counted items have their setting. */
const lowRecipePortions = (portions: number | undefined) =>
  portions !== undefined && portions <= 5 ? portions : undefined;

export const Route = createFileRoute("/pos")({
  // An app order opened from its alert, and whether to send it to the kitchen at once.
  validateSearch: (search: Record<string, unknown>): { order?: string; send?: boolean } => ({
    ...(typeof search["order"] === "string" ? { order: search["order"] } : {}),
    ...(search["send"] === true ? { send: true } : {}),
  }),
  head: () => ({
    meta: [
      { title: "Seramet POS - Fast counter & table service" },
      {
        name: "description",
        content: "Touch-optimised point of sale for dine-in, take away and delivery orders.",
      },
      { property: "og:title", content: "Seramet POS" },
      { property: "og:description", content: "Touch-optimised point of sale built for speed." },
    ],
  }),
  component: ScopedPOS,
});

const productFallbackTones = [
  "bg-accent/60 text-primary",
  "bg-success-soft text-success",
  "bg-warning-soft text-warning",
  "bg-danger-soft text-danger",
  "bg-secondary text-foreground",
];

const tableStateStyle: Record<string, string> = {
  Available: "border-border bg-card",
  Occupied: "border-primary/40 bg-accent/50",
  Reserved: "border-info/30 bg-info-soft",
  "Needs Cleaning": "border-warning/30 bg-warning-soft",
  Unavailable: "border-border bg-secondary opacity-60",
};

function productFallbackTone(category: string) {
  const index =
    Math.abs(category.split("").reduce((sum, char) => sum + char.charCodeAt(0), 0)) %
    productFallbackTones.length;
  return productFallbackTones[index];
}

function productInitials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();
}

function productImageSource(product: { imageUrl?: string }) {
  return product.imageUrl?.trim() ?? "";
}

async function digestOrder(order: TransactionOrder) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(order))),
    ),
  )
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function ScopedPOS() {
  const {
    activeTenantId,
    branchId,
    currentUser,
    isAllBranches,
    switchableBranchRecords,
    setBranchScope,
  } = useAppContext();
  if (isAllBranches) {
    return (
      <AppShell title="Point of sale">
        <section className="mx-auto max-w-lg space-y-4 p-6">
          <h1 className="text-lg font-semibold">Choose the branch for this sale</h1>
          <p className="text-sm text-muted-foreground">
            All Branches is for oversight. Select a restaurant branch before opening the till. Any
            saved cart stays with its original branch.
          </p>
          <div className="grid gap-2">
            {switchableBranchRecords.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                className="rounded-md border border-border bg-card px-4 py-3 text-left font-medium hover:bg-secondary"
                onClick={() => setBranchScope({ type: "BRANCH", branchId: candidate.id })}
              >
                {candidate.name}
              </button>
            ))}
          </div>
        </section>
      </AppShell>
    );
  }
  return (
    <POS
      key={`${activeTenantId}:${branchId}:${currentUser.id}:${currentUser.deviceId ?? "account"}`}
    />
  );
}

function POS() {
  const navigate = useNavigate();
  const {
    activeTenantId,
    branch,
    branchId,
    branchLabel,
    currentUser,
    platformState,
    role,
    roleRecords,
    hasPermission,
  } = useAppContext();
  const tenant = platformState.tenants.find((item) => item.id === activeTenantId)!;
  const lifetime = useRef(crypto.randomUUID());
  const draftKey = posDraftKey(
    activeTenantId,
    branchId,
    currentUser.id,
    currentUser.deviceId ?? "account",
  );
  const [recoveredDraft] = useState(() => readPosDraft(draftKey));
  // Delivery details typed for this cart come back when staff return from another page.
  const [recoveredContact] = useState(() => {
    const contact = readPosDeliveryContact(draftKey);
    return contact && contact.orderId === (recoveredDraft?.activeOrderId ?? null) ? contact : null;
  });
  const recoveredApp = recoveredDraft?.appDetails;
  const orderBaseline = useRef(recoveredDraft?.orderBaseline);
  const [baselineEpoch, setBaselineEpoch] = useState(0);
  const [recoverCustomerId, setRecoverCustomerId] = useState(recoveredDraft?.customerId ?? null);
  const { request: customerRequest, command: customerCommand } = useCrmApi();
  useEffect(() => {
    const id = lifetime.current;
    tracePos("POS_MOUNT", id);
    return () => tracePos("POS_UNMOUNT", id);
  }, []);
  const branchRecord = platformState.branches.find((item) => item.id === branchId)!;
  // Set by a manager in Printers; the server decides when it ends.
  const printBypass = activeKitchenPrintBypass(branchRecord.metadata);
  const orderChannels = useMemo(
    () =>
      platformState.orderChannels
        .filter((channel) => channel.tenantId === activeTenantId && channel.enabled)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [activeTenantId, platformState.orderChannels],
  );
  const operationalMenu = useOperationalMenu({
    tenantId: activeTenantId,
    branchId,
    userId: currentUser.id,
    userName: currentUser.name,
    role,
  });
  const [cat, setCat] = useState("All items");
  const [mobileWorkspace, setMobileWorkspace] = useState<"menu" | "order">("menu");
  const [searchQuery, setSearchQuery] = useState("");
  const [menuLimit, setMenuLimit] = useState(INITIAL_POS_MENU_ITEMS);
  const channelPreferenceKey = `seramet.pos.channel:${activeTenantId}:${branchId}:${currentUser.id}`;
  const [preferredChannelId, setPreferredChannelId] = useState<string>(() =>
    typeof window !== "undefined"
      ? (window.sessionStorage.getItem(channelPreferenceKey) ?? "")
      : "",
  );
  const [orderSource, setOrderSource] = useState(
    () => recoveredDraft?.orderSource || preferredChannelId || orderChannels[0]?.id || "",
  );
  const hydratedOrderIdRef = useRef<string | null>(null);
  const orderActionRef = useRef(false);
  /** The look-alike app order the cashier was already asked about. */
  const similarAskedRef = useRef("");
  // Desktop panel widths: the category rail and the order panel can be dragged wider or narrower.
  const categoryPanel = usePanelWidth("seramet.pos.categoryWidth", 132, 96, 320);
  const orderPanel = usePanelWidth("seramet.pos.orderWidth", 360, 300, 640);
  // True once the server has accepted the kitchen order, so a later print failure is
  // reported as "saved, not printed" rather than "not placed" (which invites a duplicate).
  const kitchenOrderAcceptedRef = useRef(false);
  const [orderIsland, setOrderIsland] = useState<OrderIslandNotice | null>(null);
  const dismissOrderIsland = useCallback(() => setOrderIsland(null), []);
  const showOrderIsland = (
    kind: OrderIslandNotice["kind"],
    detail?: string,
    linkToPrinters = kind !== "placed",
  ) =>
    setOrderIsland((current) => ({
      id: (current?.id ?? 0) + 1,
      kind,
      linkToPrinters,
      ...(detail ? { detail } : {}),
    }));
  // Bridge callbacks may complete out of order. Persist their acknowledgements
  // sequentially; failure leaves an inspectable CLAIMED obligation on the server.
  const kotAcknowledgeRef = useRef<Promise<void>>(Promise.resolve());
  const [orderActionBusy, setOrderActionBusy] = useState(false);
  const [billConfirmOpen, setBillConfirmOpen] = useState(false);
  const [posVoidTarget, setPosVoidTarget] = useState<{
    id: string;
    label: string;
    lines: TransactionLine[];
    revision: number;
    scope: string;
  } | null>(null);
  const [lines, setLines] = useState<Record<string, number>>(recoveredDraft?.lines ?? {});
  const [recipientName, setRecipientName] = useState(recoveredContact?.recipientName ?? "");
  const [deliveryAddress, setDeliveryAddress] = useState(recoveredContact?.address ?? "");
  const [deliveryPhone, setDeliveryPhone] = useState(recoveredContact?.phone ?? "");
  const [doorNumber, setDoorNumber] = useState(recoveredContact?.doorNumber ?? "");
  const [deliveryCharge, setDeliveryCharge] = useState<DeliveryCharge | undefined>(
    recoveredApp?.deliveryCharge,
  );
  const deliveryAmountInput = useRef<HTMLInputElement>(null);
  // What the last picked customer filled in, to tell it from what the cashier typed.
  const lastDeliveryFill = useRef<DeliveryFields | null>(null);
  // The delivery field being typed in, which suggests saved customers.
  const [deliverySearch, setDeliverySearch] = useState<"name" | "phone" | null>(null);
  const [customerSaveFailure, setCustomerSaveFailure] = useState("");
  // A delivery-app order typed in by hand: the app's number and any part due on delivery.
  const [appOrderNumber, setAppOrderNumber] = useState(recoveredApp?.appOrderNumber ?? "");
  const [dueOnDelivery, setDueOnDelivery] = useState(recoveredApp?.dueOnDelivery ?? "");
  // Scheduled app order: when the app's rider collects it (empty: cook now).
  const [appReadyBy, setAppReadyBy] = useState(recoveredApp?.appReadyBy ?? "");
  // Food that went out before anyone entered it: when the customer ordered, as a clock time.
  const [alreadyServed, setAlreadyServed] = useState(false);
  const [orderedClock, setOrderedClock] = useState("");
  const deliveryHydratedOrderRef = useRef<string | null>(null);
  const [printNotice, setPrintNotice] = useState(IDLE_PRINT_NOTICE);
  const [printNoticeType, setPrintNoticeType] = useState<"idle" | "success" | "warning">("idle");
  // Set when an order finishes (held, billed, cleared): that outcome must replace the last notice.
  const orderOutcomeNoticeRef = useRef(false);
  useEffect(() => {
    if (printNotice === IDLE_PRINT_NOTICE || printNotice.includes("loaded. Print routing")) return;
    const kind = printNoticeType === "idle" ? "info" : printNoticeType;
    const outcome = orderOutcomeNoticeRef.current;
    orderOutcomeNoticeRef.current = false;
    setOrderIsland((current) => {
      // Keep the definitive order outcome rather than replacing it with routine print progress.
      // A new operational warning must still be visible.
      if (
        !outcome &&
        kind !== "warning" &&
        current &&
        ["placed", "saved", "failed", "uncertain"].includes(current.kind)
      ) {
        return current;
      }
      if (printNotice === ORDER_RECEIVED)
        return { id: (current?.id ?? 0) + 1, kind, title: ORDER_RECEIVED };
      return {
        id: (current?.id ?? 0) + 1,
        kind,
        detail: printNotice,
        linkToPrinters:
          kind === "warning" && /printer|print routing|bridge|ticket/i.test(printNotice),
      };
    });
  }, [printNotice, printNoticeType]);
  const [kitchenNote, setKitchenNote] = useState(recoveredDraft?.kitchenNote ?? "");
  const [itemNotes, setItemNotes] = useState<Record<string, string>>(
    recoveredDraft?.itemNotes ?? {},
  );
  const [activeOrderId, setActiveOrderId] = useState<string | null>(
    recoveredDraft?.activeOrderId ?? null,
  );
  const [customerSelection, setCustomerSelection] = useState<PosCustomerSelection | null>(null);
  const [activeOrdersOpen, setActiveOrdersOpen] = useState(false);
  const [showAllActiveOrders, setShowAllActiveOrders] = useState(false);
  const [activeOrderFilterNotice, setActiveOrderFilterNotice] = useState("");
  const [tablePickerOpen, setTablePickerOpen] = useState(false);
  const [selectedTableNo, setSelectedTableNo] = useState<string | null>(
    recoveredDraft?.selectedTableNo ?? null,
  );
  useEffect(() => {
    if (recoveredDraft?.activeOrderId)
      hydratedOrderIdRef.current = `${activeTenantId}:${branchId}:${recoveredDraft.activeOrderId}`;
  }, [activeTenantId, branchId, recoveredDraft]);
  useEffect(() => {
    writePosDraft(draftKey, {
      lines,
      itemNotes,
      kitchenNote,
      activeOrderId,
      selectedTableNo,
      orderSource,
      customerId: customerSelection?.customer?.id ?? recoverCustomerId,
      savedAt: Date.now(),
      ...(orderBaseline.current ? { orderBaseline: orderBaseline.current } : {}),
      appDetails: {
        appOrderNumber,
        dueOnDelivery,
        appReadyBy,
        ...(deliveryCharge ? { deliveryCharge } : {}),
      },
    });
  }, [
    appOrderNumber,
    dueOnDelivery,
    appReadyBy,
    deliveryCharge,
    draftKey,
    lines,
    itemNotes,
    kitchenNote,
    activeOrderId,
    selectedTableNo,
    orderSource,
    customerSelection,
    recoverCustomerId,
    baselineEpoch,
  ]);
  useEffect(() => {
    if (!recoverCustomerId) return;
    const controller = new AbortController();
    void customerRequest<{ customer: CustomerProfile }>(
      `/api/seramet/crm/customers/${encodeURIComponent(recoverCustomerId)}`,
      { signal: controller.signal },
    )
      .then(({ customer }) => {
        if (controller.signal.aborted) return;
        setCustomerSelection({
          tenantId: activeTenantId,
          branchId,
          orderId: recoveredDraft?.activeOrderId ?? null,
          customer: {
            id: customer.id,
            customerCode: customer.customerCode,
            displayName: customer.displayName,
          },
        });
        setRecoverCustomerId(null);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPrintNotice("Choose the customer again before saving.");
          setPrintNoticeType("warning");
        }
      });
    return () => controller.abort();
  }, [recoverCustomerId, customerRequest, activeTenantId, branchId, recoveredDraft]);
  const [trackedPrint, setTrackedPrint] = useState<{
    jobIds: string[];
    label: string;
  } | null>(null);
  const {
    state: transactionState,
    mutate: mutateBackendTransaction,
    decidePayoutWithSupervisorPin,
    revision: transactionRevision,
    backendStatus,
    pendingSyncCount,
    activeMutationCount,
    offlineReplayInProgress,
    offlineStorageAvailable,
    pendingPosCommand,
    checkPendingPosCommand,
    acknowledgePendingPosCommand,
    completePendingPosCommand,
    executionMode,
  } = useTransactionEngine({ records: "open" });
  const [recoveryMessage, setRecoveryMessage] = useState("");
  const [confirmedCommand, setConfirmedCommand] = useState<string | null>(null);
  const [checkingCommand, setCheckingCommand] = useState(false);
  const {
    profile,
    configurationError,
    jobs: printJobs,
    bridgeConfig,
    sendKitchenTickets,
    printCustomerDocument,
    followHubKitchenTickets,
  } = useSerametPrintQueue(branchId);

  const selectedChannel =
    orderChannels.find((channel) => channel.id === orderSource) ?? orderChannels[0];
  const connectivity = connectionPresentation(backendStatus, executionMode);
  const syncActivity =
    syncActivityLabel(
      backendStatus,
      activeMutationCount,
      pendingSyncCount,
      offlineReplayInProgress,
    ) ?? (offlineStorageAvailable ? null : "Offline storage unavailable");
  const isOnlineSource =
    selectedChannel?.channelType === "MARKETPLACE" || selectedChannel?.channelType === "WEB";
  const terminalId = `${branchRecord.code}-POS-01`;
  const branchServiceAreas = useMemo(
    () =>
      platformState.serviceAreas.filter(
        (area) => area.tenantId === activeTenantId && area.branchId === branchId && area.active,
      ),
    [activeTenantId, branchId, platformState.serviceAreas],
  );
  const billedOrderIds = useMemo(
    () => new Set(transactionState.bills.flatMap((bill) => bill.orderIds)),
    [transactionState.bills],
  );
  const branchOrders = useMemo(
    () =>
      transactionState.orders.filter(
        (order) =>
          (order.tenantId ?? activeTenantId) === activeTenantId &&
          (order.branchId ?? branchId) === branchId,
      ),
    [activeTenantId, branchId, transactionState.orders],
  );
  const activePosOrders = useMemo(
    () => pendingPosOrders(branchOrders, transactionState.bills),
    [branchOrders, transactionState.bills],
  );
  const channelActiveOrders = useMemo(
    () => filterPosOrdersByChannel(activePosOrders, orderChannels, selectedChannel?.id, false),
    [activePosOrders, orderChannels, selectedChannel?.id],
  );
  const visibleActiveOrders = showAllActiveOrders ? activePosOrders : channelActiveOrders;
  const openTableOrders = useMemo(
    () =>
      branchOrders.filter(
        (order) =>
          Boolean(order.table) &&
          !order.tableReleasedAt &&
          [
            "HELD",
            "OPEN",
            "SENT_TO_KITCHEN",
            "IN_PROGRESS",
            "READY",
            "SERVED",
            "BILL_REQUESTED",
          ].includes(order.status),
      ),
    [branchOrders],
  );
  const activeOrder = branchOrders.find((order) => order.id === activeOrderId) ?? null;
  useEffect(() => {
    if (!activeOrderId) {
      deliveryHydratedOrderRef.current = null;
      return;
    }
    if (activeOrder?.id !== activeOrderId) return;
    const key = `${activeTenantId}:${branchId}:${activeOrderId}`;
    if (deliveryHydratedOrderRef.current === key) return;
    // Contact details come from the saved order, unless staff were part-way through changing
    // this same order on another page visit: then what they typed comes back.
    deliveryHydratedOrderRef.current = key;
    const kept = readPosDeliveryContact(draftKey);
    if (kept && kept.orderId === activeOrderId) {
      setRecipientName(kept.recipientName);
      setDeliveryAddress(kept.address);
      setDeliveryPhone(kept.phone);
      setDoorNumber(kept.doorNumber);
      setDeliveryCharge(
        readPosDraft(draftKey)?.appDetails?.deliveryCharge ?? activeOrder.delivery?.charge,
      );
      return;
    }
    setRecipientName(activeOrder.delivery?.recipientName ?? "");
    setDeliveryAddress(activeOrder.delivery?.address ?? "");
    setDeliveryPhone(activeOrder.delivery?.phone ?? "");
    setDoorNumber(activeOrder.delivery?.doorNumber ?? "");
    setDeliveryCharge(activeOrder.delivery?.charge);
  }, [activeOrder, activeOrderId, activeTenantId, branchId, draftKey]);
  // Runs after the effect above, so switching orders never carries one order's details to another.
  useEffect(() => {
    // Until a saved order's details have loaded, the fields are blank placeholders, not edits:
    // keeping them would hide the order's real details after a reload.
    if (
      activeOrderId &&
      deliveryHydratedOrderRef.current !== `${activeTenantId}:${branchId}:${activeOrderId}`
    )
      return;
    writePosDeliveryContact(draftKey, {
      orderId: activeOrderId,
      recipientName,
      address: deliveryAddress,
      phone: deliveryPhone,
      doorNumber,
    });
  }, [
    draftKey,
    activeTenantId,
    branchId,
    activeOrderId,
    recipientName,
    deliveryAddress,
    deliveryPhone,
    doorNumber,
  ]);
  const selectedOrderUnavailable = Boolean(activeOrderId && !activeOrder);
  /** A picked customer fills in the delivery form; see fillFromCustomer for what is kept. */
  const fillDeliveryFrom = (customer: PosCustomerIdentity) => {
    if (channelLocked || activeOrder?.externalSource) return;
    const next = fillFromCustomer(
      {
        name: recipientName,
        phone: deliveryPhone,
        address: deliveryAddress,
        doorNumber,
        charge: deliveryCharge,
      },
      lastDeliveryFill.current,
      customer,
      deliverySettings(selectedChannel),
      branchId,
    );
    lastDeliveryFill.current = next;
    setRecipientName(next.name);
    setDeliveryPhone(next.phone);
    setDeliveryAddress(next.address);
    setDoorNumber(next.doorNumber);
    setDeliveryCharge(next.charge);
  };
  const selectCustomer = (customer: PosCustomerIdentity | null) => {
    setRecoverCustomerId(null);
    setCustomerSelection({
      tenantId: activeTenantId,
      branchId,
      orderId: activeOrder?.id ?? null,
      customer,
    });
    setDeliverySearch(null);
    if (customer) fillDeliveryFrom(customer);
  };
  /**
   * Keeps a delivery customer's details once their order is placed, so the next order can be
   * filled in from a search. Needs a name with a phone or an address, or a picked customer. A
   * failure never affects the order; it is shown beside the next one. Delivery-app orders are
   * left out: their phone is often the app's, shared between customers.
   */
  const rememberDeliveryCustomer = () => {
    if (!showDelivery || activeOrder?.externalSource) return;
    if (!hasPermission(permissions.crmCustomerManage)) return;
    const phone = deliveryPhone.trim();
    const address = deliveryAddress.trim();
    const door = doorNumber.trim();
    // Typed over with somebody else: save that person, not the picked customer.
    const picked =
      linkedCustomer && describesCustomer(linkedCustomer, { name: recipientName, phone })
        ? linkedCustomer
        : null;
    const name = recipientName.trim() || picked?.displayName || "";
    if (!name || (!phone && !address && !(picked && (door || deliveryCharge)))) return;
    setCustomerSaveFailure("");
    void customerCommand("/api/seramet/crm/customers/delivery-details", {
      ...(picked ? { customerId: picked.id } : {}),
      displayName: name,
      ...(phone ? { phone } : {}),
      ...(address ? { address } : {}),
      ...(door ? { doorNumber: door } : {}),
      ...(deliveryCharge ? { deliveryAmountMinor: deliveryCharge.amountMinor } : {}),
    }).catch(() =>
      setCustomerSaveFailure(
        `${name}'s details weren't saved for next time. Their order isn't affected.`,
      ),
    );
  };
  const mutateTransaction: typeof mutateBackendTransaction = async (
    action,
    payload,
    optimistic,
    effects,
  ) => {
    const editsDraft = [
      "upsertOrderDraft",
      "upsertAndSendKitchen",
      "requestBillWithDraft",
    ].includes(action);
    let expectedRevision: number | undefined;
    if (editsDraft && activeOrder) {
      const baseline = orderBaseline.current;
      if (!baseline)
        throw new Error("Wait for the selected order to finish loading before saving.");
      // A draft older than the saved order pins the revision it was based on, so the save is
      // refused. An up-to-date draft leaves it unpinned: a change elsewhere in the restaurant
      // then doesn't block it (the engine resends when this order is unchanged).
      expectedRevision =
        (await digestOrder(activeOrder)) === baseline.digest ? undefined : baseline.revision;
    }
    const result = await mutateBackendTransaction(
      action,
      payload,
      optimistic,
      effects,
      expectedRevision,
    );
    if (editsDraft && activeOrder && result && !("offline" in result)) {
      const saved = result.state.orders.find((order) => order.id === activeOrder.id);
      if (saved) {
        orderBaseline.current = {
          revision: result.revision ?? transactionRevision,
          digest: await digestOrder(saved),
        };
        setBaselineEpoch((value) => value + 1);
      }
    }
    return result;
  };
  const linkedCustomer = resolvePosCustomer(
    { tenantId: activeTenantId, branchId },
    activeOrder,
    customerSelection,
  );
  const canPrintBill =
    activeOrder !== null &&
    ["SENT_TO_KITCHEN", "IN_PROGRESS", "READY", "SERVED"].includes(activeOrder.status);
  const itemCounts = useItemCounts();
  const stopAtZero = itemCounts.settings.stopAtZero;
  const branchMenu = useMemo(
    () =>
      operationalMenu.items
        .filter((product) => product.branchAvailability?.[branch] !== false)
        .map((product) => {
          const availability = TransactionEngine.getProductAvailability(
            transactionState,
            branchId,
            product.id,
          );
          const left = sellableOf(itemCounts.counts, product.id);
          const low = isRunningLow(itemCounts.counts, product.id);
          return {
            ...product,
            ...posMenuPrice(product, selectedChannel, branch, tenant.defaultCurrency),
            out: product.out === true || !availability.available || (stopAtZero && left === 0),
            // Shown on the dish once it is low; its own counted number comes before recipe stock.
            left:
              left === undefined
                ? lowRecipePortions(availability.portions)
                : low
                  ? left
                  : undefined,
          };
        }),
    [
      branch,
      branchId,
      itemCounts.counts,
      stopAtZero,
      selectedChannel,
      operationalMenu.items,
      tenant.defaultCurrency,
      transactionState,
    ],
  );
  const floorTables = useMemo(() => {
    const serviceAreaNames = new Map(branchServiceAreas.map((area) => [area.id, area.name]));
    return platformState.tables
      .filter(
        (table) => table.tenantId === activeTenantId && table.branchId === branchId && table.active,
      )
      .map((table) => {
        const activeTableOrder = openTableOrders.find((order) => order.table === table.code);
        const activeBill = activeTableOrder
          ? transactionState.bills.find(
              (bill) =>
                bill.orderIds.includes(activeTableOrder.id) &&
                ["OPEN", "PARTIAL", "PENDING"].includes(bill.status),
            )
          : undefined;
        return {
          no: table.code,
          seats: table.seats,
          area: table.serviceAreaId
            ? (serviceAreaNames.get(table.serviceAreaId) ?? "Dining")
            : "Dining",
          state: activeTableOrder ? "Occupied" : "Available",
          guests: Number(activeTableOrder?.customer.match(/(\d+)\s+guest/i)?.[1] ?? 0),
          amount: activeBill
            ? Math.max(0, activeBill.total - activeBill.paid)
            : activeTableOrder?.total,
          orderId: activeTableOrder?.id,
          orderStatus: activeTableOrder?.status,
        };
      });
  }, [
    activeTenantId,
    branchId,
    branchServiceAreas,
    openTableOrders,
    platformState.tables,
    transactionState.bills,
  ]);

  const posCategories = useMemo(() => {
    const importedCategories = Array.from(new Set(branchMenu.map((product) => product.category)));
    return ["All items", ...importedCategories];
  }, [branchMenu]);

  useEffect(() => {
    if (!posCategories.includes(cat)) setCat("All items");
  }, [cat, posCategories]);

  useEffect(() => {
    const stored = window.sessionStorage.getItem(channelPreferenceKey);
    if (stored && orderChannels.some((channel) => channel.id === stored)) {
      setPreferredChannelId(stored);
      if (!activeOrderId && !recoveredDraft?.orderSource) setOrderSource(stored);
    } else if (!activeOrderId && !orderChannels.some((channel) => channel.id === orderSource)) {
      setPreferredChannelId("");
      setOrderSource(orderChannels[0]?.id ?? "");
    }
  }, [activeOrderId, channelPreferenceKey, orderChannels, orderSource, recoveredDraft]);

  const chooseChannel = (id: string) => {
    if (activeOrderId || channelLocked || id === orderSource) return;
    setShowAllActiveOrders(false);
    setActiveOrderFilterNotice("");
    // A customer picked before the channel still brings their saved delivery amount.
    const filled = lastDeliveryFill.current;
    const charge =
      filled && linkedCustomer && filled.address === deliveryAddress.trim()
        ? savedDeliveryCharge(
            deliverySettings(orderChannels.find((channel) => channel.id === id)),
            branchId,
            linkedCustomer.delivery?.deliveryAmountMinor,
          )
        : undefined;
    if (filled) lastDeliveryFill.current = { ...filled, charge };
    setDeliveryCharge(charge);
    setAppOrderNumber("");
    setDueOnDelivery("");
    setAppReadyBy("");
    setPreferredChannelId(id);
    setOrderSource(id);
    window.sessionStorage.setItem(channelPreferenceKey, id);
  };

  const runOrderAction = async (action: () => Promise<void>) => {
    if (orderActionRef.current) return;
    if (selectedOrderUnavailable) {
      setPrintNotice("This order hasn't loaded yet. Wait a moment or check it in Orders.");
      setPrintNoticeType("warning");
      return;
    }
    if (recoverCustomerId) {
      setPrintNotice("Check the customer before saving.");
      setPrintNoticeType("warning");
      return;
    }
    orderActionRef.current = true;
    setOrderActionBusy(true);
    try {
      await action();
    } finally {
      orderActionRef.current = false;
      setOrderActionBusy(false);
    }
  };

  useEffect(() => {
    if (!trackedPrint?.jobIds.length) return;
    const tracked = printJobs.filter((job) => trackedPrint.jobIds.includes(job.id));
    if (!tracked.length) return;
    const failed = tracked.find((job) => job.status === "Failed");
    if (failed) {
      setPrintNotice(
        `${trackedPrint.label} delivery failed${failed.failureReason ? `: ${failed.failureReason}` : "."} Open Printers, correct the route, then retry.`,
      );
      setPrintNoticeType("warning");
      return;
    }
    const delivered = tracked.every((job) => ["Bridge accepted", "Displayed"].includes(job.status));
    if (delivered) {
      // The kitchen's printer or screen has the ticket: staff only need to know it got there.
      setPrintNotice(ORDER_RECEIVED);
      setPrintNoticeType("success");
      return;
    }
    const active = tracked.find((job) => ["Queued", "Sending", "Retrying"].includes(job.status));
    if (active) {
      setPrintNotice(
        `${trackedPrint.label} ${active.status.toLowerCase()} — delivery is not yet confirmed.`,
      );
      setPrintNoticeType("idle");
    }
  }, [printJobs, trackedPrint]);

  useEffect(() => {
    // A transiently missing row during remote refresh is NOT an explicit order
    // change. Preserve the hydration key and the cashier's local quantities/notes.
    if (!activeOrderId) {
      hydratedOrderIdRef.current = null;
      return;
    }
    if (
      !activeOrder ||
      !shouldHydratePosOrder({
        selectedOrderId: activeOrderId,
        availableOrderId: activeOrder?.id ?? null,
        hydratedScopeOrderKey: hydratedOrderIdRef.current,
        currentScope: `${activeTenantId}:${branchId}`,
      }) ||
      orderChannels.length === 0
    ) {
      return;
    }
    hydratedOrderIdRef.current = `${activeTenantId}:${branchId}:${activeOrderId}`;
    const selected = activeOrderId;
    void digestOrder(activeOrder).then((digest) => {
      if (hydratedOrderIdRef.current === `${activeTenantId}:${branchId}:${selected}`) {
        orderBaseline.current = { revision: transactionRevision, digest };
        setBaselineEpoch((value) => value + 1);
      }
    });
    const channel = resolvePosOrderChannel(activeOrder, orderChannels);
    if (channel) setOrderSource(channel.id);
    setSelectedTableNo(activeOrder.table ?? null);
    setKitchenNote(activeOrder.kitchenNote ?? "");
    setLines(
      activeOrder.lines.reduce<Record<string, number>>((quantities, line) => {
        if (!line.productId || line.productionStatus === "CANCELLED") return quantities;
        quantities[line.productId] = (quantities[line.productId] ?? 0) + line.quantity;
        return quantities;
      }, {}),
    );
    setItemNotes(
      Object.fromEntries(
        activeOrder.lines
          .filter((line) => line.productId && line.itemNote)
          .map((line) => [line.productId!, line.itemNote!]),
      ),
    );
    setPrintNotice(`${activeOrder.id} loaded. Print routing is running in the background.`);
    setPrintNoticeType("idle");
  }, [activeOrder, activeOrderId, activeTenantId, branchId, orderChannels, transactionRevision]);

  const sentQuantities = useMemo(
    () =>
      activeOrder?.lines.reduce<Record<string, number>>((quantities, line) => {
        if (!line.productId || !line.sentAt || line.productionStatus === "CANCELLED") {
          return quantities;
        }
        quantities[line.productId] = (quantities[line.productId] ?? 0) + line.quantity;
        return quantities;
      }, {}) ?? {},
    [activeOrder],
  );

  // What each count still has once this order is sent. Dishes from one pot share its number.
  const countsAfterOrder = useMemo(
    () =>
      afterOrder(
        itemCounts.counts,
        Object.fromEntries(
          Object.entries(lines).map(([id, qty]) => [id, qty - (sentQuantities[id] ?? 0)]),
        ),
      ),
    [itemCounts.counts, lines, sentQuantities],
  );
  const mayAdd = (product: { id: string; out?: boolean }) =>
    !product.out && !(stopAtZero && sellableOf(countsAfterOrder, product.id) === 0);

  const visible = useMemo(() => {
    const normalizedSearch = searchQuery.trim().toLocaleLowerCase();
    return branchMenu.filter((product) => {
      const categoryMatches = cat === "All items" ? true : product.category === cat;
      if (!categoryMatches) return false;
      if (!normalizedSearch) return true;
      return [product.name, product.category, product.itemCode, product.sku, product.barcode].some(
        (value) => value?.toLocaleLowerCase().includes(normalizedSearch),
      );
    });
  }, [branchMenu, cat, searchQuery]);
  const renderedMenu = visiblePosMenuItems(visible, menuLimit);
  const items = Object.entries(lines)
    .map(([id, qty]) => ({ p: branchMenu.find((x) => x.id === id)!, qty }))
    .filter((l) => l.p && l.qty > 0);
  const orderTable = activeOrder?.table ?? selectedTableNo ?? undefined;
  const activeOrderHasSentLines = Boolean(activeOrder?.lines.some((line) => line.sentAt));
  const channelLocked = activeOrderHasSentLines;
  // A connected app's order carries the app's own times; the kitchen's orders are past this.
  const mayEnterServed =
    hasPermission(permissions.ordersServe) &&
    !activeOrderHasSentLines &&
    !activeOrder?.externalSource;
  useEffect(() => {
    setAlreadyServed(false);
    setOrderedClock("");
  }, [activeOrderId, branchId]);
  const hasUnsentItems = items.some((line) => line.qty > (sentQuantities[line.p.id] ?? 0));
  const mayVoidSentItems = Boolean(
    activeOrder &&
    activeOrder.paymentStatus === "UNPAID" &&
    !activeOrder.externalSource &&
    !billedOrderIds.has(activeOrder.id) &&
    hasPermission(permissions.ordersCancel) &&
    backendStatus === "synced" &&
    activeOrder.lines.every((line) => line.sentAt || line.productionStatus === "CANCELLED") &&
    !orderActionBusy &&
    activeMutationCount === 0 &&
    pendingSyncCount === 0 &&
    !offlineReplayInProgress,
  );

  const cancellableSentLines = (productId: string) => {
    if (!activeOrder || !mayVoidSentItems) return [];
    // Any sent item can come off with a reason, also once the kitchen has started it (the
    // kitchen gets a cancellation ticket). Removing the last item cancels the whole order,
    // which the removal dialog says before it is confirmed.
    return activeOrder.lines.filter(
      (line) =>
        line.productId === productId && line.sentAt && line.productionStatus !== "CANCELLED",
    );
  };
  // An order is billed once it has been to the kitchen and nothing new is waiting to go.
  const appBooked = activeOrder?.paymentStatus === "PROVIDER_RECEIVABLE";
  const billReady = canPrintBill && !hasUnsentItems && !appBooked;
  const takesAppOrderNumber =
    selectedChannel?.channelType === "MARKETPLACE" && !activeOrder?.externalSource;
  const subtotalMinor = items.reduce((sum, line) => sum + (line.p.priceMinor ?? 0) * line.qty, 0);
  // A saved menu shows at once, but orders wait for the current one so no old price is charged.
  const checkingPrices = !operationalMenu.fresh;
  const menuUnavailable = operationalMenu.status === "error";
  // Items added from a saved menu that the current menu no longer has: kept visible and
  // flagged, never silently dropped, and nothing is sent until the cashier removes them.
  const knownNames = useRef(new Map<string, string>());
  for (const product of operationalMenu.items) knownNames.current.set(product.id, product.name);
  const missingLines = operationalMenu.fresh
    ? Object.entries(lines)
        .filter(
          ([id, qty]) =>
            qty > (sentQuantities[id] ?? 0) && !branchMenu.some((product) => product.id === id),
        )
        .map(([id, qty]) => ({
          id,
          qty: qty - (sentQuantities[id] ?? 0),
          name: knownNames.current.get(id) ?? "An item",
        }))
    : [];
  const orderBlocked = checkingPrices || missingLines.length > 0;
  // Checked again when an action runs, since a dialog may have been opened before.
  const orderBlockedReason = () =>
    deliveryAmountInput.current && !deliveryAmountInput.current.checkValidity()
      ? "Enter a valid delivery amount before saving the order."
      : checkingPrices
        ? menuUnavailable
          ? "Couldn't check the latest prices. Reconnect to place orders."
          : "Checking the latest prices. Try again in a moment."
        : missingLines.length
          ? `${missingLines.map((line) => line.name).join(", ")} is no longer on the menu. Remove it first.`
          : null;
  // Items with no VAT rule of their own use the business's VAT rule.
  const vat = vatTotals(
    items.map((line) => ({
      taxRuleId: line.p.taxRuleId,
      amountMinor: (line.p.priceMinor ?? 0) * line.qty,
    })),
    operationalMenu.pricingRules,
  );
  const taxTotals = { reported: vat.reportedMinor, added: vat.addedMinor };
  const serviceBasisMinor = items.reduce(
    (sum, line) =>
      line.p.serviceChargeApplicable ? sum + (line.p.priceMinor ?? 0) * line.qty : sum,
    0,
  );
  const serviceTotals = operationalMenu.pricingRules
    .filter((rule) => rule.rule_type === "SERVICE_CHARGE")
    .reduce(
      (totals, rule) => {
        const amount = ruleAmountMinor(serviceBasisMinor, rule);
        totals.reported += amount;
        if (rule.calculation_mode === "EXCLUSIVE") totals.added += amount;
        return totals;
      },
      { reported: 0, added: 0 },
    );
  const configuredDelivery = deliverySettings(selectedChannel);
  const showDelivery =
    configuredDelivery?.fulfilment === "RESTAURANT" ||
    configuredDelivery?.fulfilment === "PROVIDER" ||
    selectedChannel?.channelType === "OWN_DELIVERY" ||
    selectedChannel?.requiresAddress;
  const suggestCustomers =
    Boolean(showDelivery) &&
    !channelLocked &&
    !activeOrder?.externalSource &&
    backendStatus === "synced" &&
    hasPermission(permissions.crmCustomerView);
  const deliverySaveHint = customerSaveFailure
    ? customerSaveFailure
    : channelLocked || activeOrder?.externalSource || !recipientName.trim()
      ? ""
      : !hasPermission(permissions.crmCustomerManage)
        ? "Your role can't save customers for next time. Ask a manager for access to Customers."
        : !linkedCustomer && !deliveryPhone.trim() && !deliveryAddress.trim()
          ? "Add a phone number or address to save this customer for next time."
          : "";
  const deliveryAmountMinor = deliveryCharge?.amountMinor ?? 0;
  const invoicePricing = posInvoicePricing({
    currency: tenant.defaultCurrency,
    itemsMinor: subtotalMinor,
    taxMinor: taxTotals.reported,
    serviceMinor: serviceTotals.reported,
    exclusiveChargesMinor: taxTotals.added + serviceTotals.added,
    ...(deliveryCharge
      ? {
          deliveryChargeMinor: deliveryAmountMinor,
          deliveryPayableMinor: deliveryCharge.beneficiary === "RIDER" ? deliveryAmountMinor : 0,
        }
      : {}),
  });
  const tax = majorFromMinor(taxTotals.reported + serviceTotals.reported, tenant.defaultCurrency);
  // Prices that already include VAT and service show them as "included", not as an add-on.
  const chargesIncluded =
    taxTotals.reported + serviceTotals.reported > 0 && taxTotals.added + serviceTotals.added === 0;
  // What the items above it add up to, so the cashier can check it against the cart.
  const subtotal = majorFromMinor(subtotalMinor, tenant.defaultCurrency);
  const taxLabel = chargesIncluded ? "Included tax and service" : "Tax and service";
  const total = majorFromMinor(
    subtotalMinor + taxTotals.added + serviceTotals.added + deliveryAmountMinor,
    tenant.defaultCurrency,
  );
  const typedDue = Number(dueOnDelivery.trim() || 0);
  // Apps often ask for more cash than the order's total; the difference is the restaurant's.
  const appExtraAmount = (() => {
    if (!Number.isFinite(typedDue) || typedDue <= total) return 0;
    try {
      return majorFromMinor(
        parseMajorAmount(typedDue, tenant.defaultCurrency) -
          parseMajorAmount(total, tenant.defaultCurrency),
        tenant.defaultCurrency,
      );
    } catch {
      return 0;
    }
  })();
  const predictedNextOrderId = () => nextTransactionRecordId("ORD", transactionState.orders);
  const predictedNextInvoiceId = () => nextTransactionRecordId("INV", transactionState.bills);
  const predictedNextReceiptId = () => nextTransactionRecordId("RCP", transactionState.receipts);
  const currentOrderNumber = activeOrder?.id ?? predictedNextOrderId();
  const clockTimeZone = resolvePosTimeZone(
    branchRecord.timezone,
    tenant.timezone,
    tenant.countryCode,
    tenant.defaultCurrency,
  );
  const orderContextLabel = activeOrder
    ? `${plainStatus(activeOrder.status)} - ${activeOrder.customer}`
    : isOnlineSource
      ? `${selectedChannel?.displayName ?? "Online"} channel order`
      : selectedChannel?.channelType === "TAKEAWAY"
        ? "Take away order"
        : !selectedChannel?.requiresTable
          ? `${selectedChannel?.displayName ?? "Configured channel"} order`
          : selectedTableNo
            ? `Table ${selectedTableNo} selected`
            : "Select table when sending to kitchen";

  const buildPrintOrder = (tableNo = orderTable): OrderForPrint => ({
    orderId: currentOrderNumber,
    branch,
    terminalId,
    ...(tableNo ? { table: tableNo } : {}),
    orderType: selectedChannel?.displayName ?? "Configured channel",
    requestedBy: currentUser.name,
    cashier: currentUser.name,
    waiter: currentUser.name,
    createdAt: activeOrder?.createdAt ?? new Date().toISOString(),
    taxRatesBps: operationalMenu.pricingRules
      .filter((rule) => rule.rule_type === "TAX")
      .map((rule) => rule.rate_bps),
    customer:
      linkedCustomer?.displayName ??
      (isOnlineSource
        ? (selectedChannel?.displayName ?? "Online customer")
        : tableNo
          ? `Table ${tableNo}`
          : "Walk-in Customer"),
    ...(kitchenNote.trim() ? { kitchenNote: kitchenNote.trim() } : {}),
    ...(profile?.printIdentity.tillNumber ? { tillNumber: profile.printIdentity.tillNumber } : {}),
    receiptNumber: predictedNextReceiptId(),
    invoiceNumber: predictedNextInvoiceId(),
    lines: items.map((line) => ({
      id: line.p.id,
      name: line.p.name,
      category: line.p.category,
      quantity: line.qty,
      unitPrice: line.p.price,
      productionStation: line.p.productionStation ?? "NONE",
      ...(itemNotes[line.p.id]?.trim() ? { itemNote: itemNotes[line.p.id]!.trim() } : {}),
    })),
    subtotal: invoicePricing.subtotal,
    deliveryCharge: majorFromMinor(deliveryAmountMinor, tenant.defaultCurrency),
    deliveryDetails: showDelivery
      ? [{ recipientName, phone: deliveryPhone, address: deliveryAddress, doorNumber }]
      : [],
    tax: invoicePricing.tax,
    total,
  });

  const buildTransactionDraft = (tableNo = orderTable): OrderDraft => {
    const draftLines = activeOrder
      ? [
          ...activeOrder.lines.filter((line) => line.sentAt).map((line) => ({ ...line })),
          ...items.flatMap((line) => {
            const sentQuantity = activeOrder.lines
              .filter(
                (candidate) =>
                  candidate.productId === line.p.id &&
                  candidate.sentAt &&
                  candidate.productionStatus !== "CANCELLED",
              )
              .reduce((sum, candidate) => sum + candidate.quantity, 0);
            if (line.qty < sentQuantity) {
              throw new Error(
                `${line.p.name} has already been sent to production. Use the authorized cancellation workflow to reduce it.`,
              );
            }
            const remainingQuantity = line.qty - sentQuantity;
            if (remainingQuantity === 0) return [];
            const existingUnsent = activeOrder.lines.find(
              (candidate) => candidate.productId === line.p.id && !candidate.sentAt,
            );
            return [
              {
                ...(existingUnsent ?? {}),
                id: existingUnsent?.id ?? `${line.p.id}-${crypto.randomUUID()}`,
                productId: line.p.id,
                name: line.p.name,
                category: line.p.category,
                quantity: remainingQuantity,
                // A delivery-app order keeps the app's price for the items it came with.
                unitPrice:
                  activeOrder.externalSource && existingUnsent
                    ? existingUnsent.unitPrice
                    : line.p.price,
                productionStation: line.p.productionStation ?? "NONE",
                ...(itemNotes[line.p.id]?.trim() ? { itemNote: itemNotes[line.p.id]!.trim() } : {}),
              },
            ];
          }),
        ]
      : items.map((line) => ({
          id: `${line.p.id}-${crypto.randomUUID()}`,
          productId: line.p.id,
          name: line.p.name,
          category: line.p.category,
          quantity: line.qty,
          unitPrice: line.p.price,
          productionStation: line.p.productionStation ?? "NONE",
          ...(itemNotes[line.p.id]?.trim() ? { itemNote: itemNotes[line.p.id]!.trim() } : {}),
        }));

    // A delivery-app order sent unchanged keeps the app's own totals; a changed one is
    // priced from its lines, which keep the app's prices for the items it came with.
    const appOrderUnchanged =
      !!activeOrder?.externalSource &&
      draftLines.length === activeOrder.lines.length &&
      draftLines.every((line) =>
        activeOrder.lines.some(
          (existing) =>
            existing.productId === line.productId &&
            existing.quantity === line.quantity &&
            existing.unitPrice === line.unitPrice,
        ),
      );
    return {
      tenantId: activeTenantId,
      branchId,
      branch: branchRecord.name,
      ...(tableNo ? { table: tableNo } : {}),
      ...linkedOrderCustomer(
        linkedCustomer,
        channelLocked && activeOrder
          ? activeOrder.customer
          : isOnlineSource
            ? (selectedChannel?.displayName ?? "Online customer")
            : selectedChannel?.channelType === "TAKEAWAY"
              ? "Walk-in"
              : tableNo
                ? `Table ${tableNo}`
                : "Unassigned table",
      ),
      ...(showDelivery || selectedChannel?.requiresCustomer
        ? {
            delivery: {
              ...(activeOrder?.delivery ?? { status: "UNASSIGNED" as const }),
              recipientName: recipientName.trim(),
              address: deliveryAddress.trim(),
              phone: deliveryPhone.trim(),
              doorNumber: doorNumber.trim(),
              charge: deliveryCharge,
            },
            ...(!linkedCustomer && recipientName.trim() ? { customer: recipientName.trim() } : {}),
          }
        : {}),
      channel:
        channelLocked && activeOrder
          ? activeOrder.channel
          : (selectedChannel?.code ?? selectedChannel?.id ?? "UNCONFIGURED"),
      cashier: currentUser.name,
      waiter: currentUser.name,
      ...(kitchenNote.trim() ? { kitchenNote: kitchenNote.trim() } : {}),
      ...(activeOrder?.externalSource
        ? appOrderUnchanged
          ? {
              financialOverride: {
                subtotal: activeOrder.subtotal,
                tax: activeOrder.tax,
                total: activeOrder.total,
                ...(activeOrder.financialComponents
                  ? { financialComponents: activeOrder.financialComponents }
                  : {}),
              },
            }
          : {}
        : {
            financialOverride:
              activeOrder && !activeOrder.financialComponents
                ? { subtotal: invoicePricing.subtotal, tax: invoicePricing.tax, total }
                : invoicePricing,
          }),
      lines: draftLines,
    };
  };

  const [confirmClearCart, setConfirmClearCart] = useState(false);
  const bump = (id: string, d: number) =>
    setLines((current) => ({
      ...current,
      [id]: Math.max(sentQuantities[id] ?? 0, (current[id] ?? 0) + d),
    }));

  const clearCurrentOrder = (
    message = "Ready for the next POS order.",
    noticeType: "idle" | "success" | "warning" = "idle",
  ) => {
    // Retire a confirmed command only after its old draft cannot be restored on reload.
    const cleared = writePosDraft(draftKey, {
      lines: {},
      itemNotes: {},
      kitchenNote: "",
      activeOrderId: null,
      selectedTableNo: null,
      orderSource: preferredChannelId || orderSource,
      customerId: null,
      savedAt: Date.now(),
    });
    if (cleared) completePendingPosCommand();
    setActiveOrderId(null);
    setShowAllActiveOrders(false);
    setActiveOrderFilterNotice("");
    hydratedOrderIdRef.current = null;
    orderBaseline.current = undefined;
    if (preferredChannelId && orderChannels.some((channel) => channel.id === preferredChannelId)) {
      setOrderSource(preferredChannelId);
    }
    setCustomerSelection(null);
    setRecoverCustomerId(null);
    setLines({});
    setKitchenNote("");
    setItemNotes({});
    setSelectedTableNo(null);
    setRecipientName("");
    setDeliveryAddress("");
    setDeliveryPhone("");
    setDoorNumber("");
    setDeliveryCharge(undefined);
    lastDeliveryFill.current = null;
    setDeliverySearch(null);
    setAppOrderNumber("");
    setDueOnDelivery("");
    setAppReadyBy("");
    setAlreadyServed(false);
    setOrderedClock("");
    orderOutcomeNoticeRef.current = true;
    setPrintNotice(message);
    setPrintNoticeType(noticeType);
  };

  const createOrUpdateActiveOrder = async (targetStatus: "HELD" | "OPEN", tableNo = orderTable) => {
    const knownOrderIds = new Set(transactionState.orders.map((order) => order.id));
    const draft = buildTransactionDraft(tableNo);
    const result = await mutateTransaction("upsertOrderDraft", {
      ...(activeOrder?.id ? { orderId: activeOrder.id } : {}),
      draft,
      targetStatus,
    });
    const returnedId =
      result && "orderId" in result && typeof result.orderId === "string"
        ? result.orderId
        : activeOrder?.id;
    const order = returnedId
      ? result?.state.orders.find((candidate) => candidate.id === returnedId)
      : result?.state.orders.find((candidate) => !knownOrderIds.has(candidate.id));
    if (!order) throw new Error("Server did not return the active order");
    return order.id;
  };

  const holdOrder = () =>
    void runOrderAction(async () => {
      if (!items.length) return;
      const blocked = orderBlockedReason();
      if (blocked) {
        setPrintNotice(blocked);
        setPrintNoticeType("warning");
        return;
      }
      try {
        await createOrUpdateActiveOrder("HELD");
        clearCurrentOrder("Order held.");
      } catch (error) {
        setPrintNotice(error instanceof Error ? error.message : "The order could not be held.");
        setPrintNoticeType("warning");
      }
    });

  const queueKitchenTicketsForTable = async (tableNo = orderTable) => {
    kitchenOrderAcceptedRef.current = false;
    if (!items.length) return null;
    const blocked = orderBlockedReason();
    if (blocked) throw new Error(blocked);
    if (selectedChannel?.requiresTable && !tableNo) {
      throw new Error("Choose a table before sending this order to the kitchen.");
    }
    const knownOrderIds = new Set(transactionState.orders.map((order) => order.id));
    const sentLineIds = new Set(
      activeOrder?.lines.filter((line) => line.sentAt).map((line) => line.id) ?? [],
    );
    const amendmentType = sentLineIds.size > 0 ? "ADDITION" : "NEW";
    const draft = buildTransactionDraft(tableNo);
    const channelError = orderChannelDispatchError(selectedChannel, draft);
    if (channelError) throw new Error(channelError);
    let appOrder:
      { externalOrderId: string; dueOnDeliveryMinor: number; readyBy?: string } | undefined;
    if (takesAppOrderNumber) {
      const due = dueOnDelivery.trim() ? Number(dueOnDelivery) : 0;
      if (!appOrderNumber.trim())
        throw new Error(`Enter the ${selectedChannel?.displayName} order number first.`);
      if (!Number.isFinite(due) || due < 0)
        throw new Error("The amount due on delivery must be zero or more.");
      // Typed in the branch's time, whatever time zone this device is set to.
      const readyBy = appReadyBy
        ? new Date(branchLocalTimeToIso(appReadyBy, clockTimeZone))
        : undefined;
      if (readyBy && !(readyBy.getTime() > Date.now()))
        throw new Error("The ready-by time must be later than now.");
      appOrder = {
        externalOrderId: appOrderNumber.trim(),
        dueOnDeliveryMinor: parseMajorAmount(due, tenant.defaultCurrency),
        ...(readyBy ? { readyBy: readyBy.toISOString() } : {}),
      };
      // One app order typed twice sells it twice. It may be real, so placing it again goes on.
      const twin = similarAppOrder(transactionState.orders, {
        branchId,
        channel: draft.channel,
        externalOrderId: appOrder.externalOrderId,
        lines: draft.lines,
      });
      const asked = twin ? `${twin.id}/${appOrder.externalOrderId}` : "";
      if (twin && similarAskedRef.current !== asked) {
        similarAskedRef.current = asked;
        throw new Error(
          `Same food as ${selectedChannel?.displayName} ${twin.externalSource!.externalOrderId}, just entered. If it's a new order, place it again.`,
        );
      }
    }
    const previewLines = items.flatMap((line) => {
      const unsentQuantity = line.qty - (sentQuantities[line.p.id] ?? 0);
      if (unsentQuantity <= 0) return [];
      return [
        {
          id: `preview-${line.p.id}`,
          name: line.p.name,
          category: line.p.category,
          quantity: unsentQuantity,
          unitPrice: line.p.price,
          productionStation: line.p.productionStation ?? "NONE",
          ...(itemNotes[line.p.id]?.trim() ? { itemNote: itemNotes[line.p.id]!.trim() } : {}),
        },
      ];
    });
    if (!previewLines.length && activeOrder) {
      setPrintNotice("Nothing new to send to the kitchen.");
      setPrintNoticeType("idle");
      return {
        order: activeOrder,
        state: transactionState,
        printResult: null,
      };
    }
    const enteringServed = mayEnterServed && alreadyServed;
    if (enteringServed && appOrder?.readyBy)
      throw new Error("Clear the ready-by time first: this order is already served.");
    const served = enteringServed
      ? { orderedAt: clockTimeBefore(orderedClock, clockTimeZone) }
      : undefined;
    const resultState = await mutateTransaction("upsertAndSendKitchen", {
      ...(activeOrder?.id ? { orderId: activeOrder.id } : {}),
      draft,
      ...(appOrder ? { appOrder } : {}),
      ...(served ? { alreadyServed: served } : {}),
    });
    if (resultState && "offline" in resultState && resultState.offline) {
      clearCurrentOrder(
        "Order queued offline. Do not ring it again; check synchronization.",
        "warning",
      );
      showOrderIsland("warning", "Queued offline · kitchen not confirmed");
      return null;
    }
    kitchenOrderAcceptedRef.current = true;
    const returnedId =
      resultState && "orderId" in resultState && typeof resultState.orderId === "string"
        ? resultState.orderId
        : activeOrder?.id;
    const authoritativeOrder = returnedId
      ? resultState?.state.orders.find((candidate) => candidate.id === returnedId)
      : resultState?.state.orders.find((candidate) => !knownOrderIds.has(candidate.id));
    if (!authoritativeOrder || !resultState?.state) {
      throw new Error(
        "The kitchen didn't confirm this order. Check Orders before sending it again.",
      );
    }
    if (served)
      return {
        order: authoritativeOrder,
        state: resultState.state,
        printResult: null,
        served: true,
      };
    const ticketLines = authoritativeOrder.lines.filter(
      (line) => line.sentAt && !sentLineIds.has(line.id),
    );
    if (ticketLines.length === 0) {
      setActiveOrderId(authoritativeOrder.id);
      setSelectedTableNo(authoritativeOrder.table ?? tableNo ?? null);
      const releaseAt = authoritativeOrder.externalSource?.scheduledReleaseAt;
      setPrintNotice(
        authoritativeOrder.status === "HELD" && releaseAt
          ? `Scheduled. The kitchen gets it at ${new Date(releaseAt).toLocaleString(undefined, {
              timeZone: clockTimeZone,
              weekday: "short",
              hour: "numeric",
              minute: "2-digit",
            })}.`
          : "Nothing new to send to the kitchen.",
      );
      setPrintNoticeType("idle");
      return {
        order: authoritativeOrder,
        state: resultState.state,
        printResult: null,
      };
    }

    const newTickets = (resultState.state.kitchenPrintObligations ?? []).filter(
      (item) =>
        item.orderId === authoritativeOrder.id &&
        item.branchId === branchId &&
        item.lines.some((line) => ticketLines.some((sent) => sent.id === line.id)),
    );
    const obligations = newTickets.filter((item) => item.status === "PENDING");
    // The server filed these tickets under the printer bypass: nothing to print.
    if (!obligations.length && newTickets.some((item) => item.status === "BYPASSED")) {
      return {
        order: authoritativeOrder,
        state: resultState.state,
        printResult: null,
        bypassed: true,
      };
    }
    const ticketOrder = (obligation: (typeof newTickets)[number]) => ({
      ...buildPrintOrder(tableNo),
      orderId: authoritativeOrder.id,
      lines: obligation.lines.map((line) => ({
        id: line.id,
        name: line.name,
        category: line.category,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        productionStation: line.productionStation ?? "NONE",
        ...(line.itemNote ? { itemNote: line.itemNote } : {}),
      })),
    });
    // The branch's own PC claims, prints and settles its tickets, often before this answer.
    const onHub = printBypass
      ? null
      : followHubKitchenTickets(
          newTickets.map((item) => ({ obligationId: item.id, order: ticketOrder(item) })),
          amendmentType,
        );
    if (onHub) {
      setTrackedPrint({
        jobIds: onHub.jobs.map((job) => job.id),
        label: amendmentType === "ADDITION" ? "Kitchen amendment" : "Kitchen ticket",
      });
      setActiveOrderId(authoritativeOrder.id);
      setSelectedTableNo(authoritativeOrder.table ?? tableNo ?? null);
      return { order: authoritativeOrder, state: resultState.state, printResult: onHub };
    }
    if (!obligations.length) {
      throw new Error("The kitchen ticket wasn't created. Check Printers before sending again.");
    }
    // Printer routing is checked only after authoritative order acceptance.
    // Leave durable obligations pending if no route is ready; do not claim or lose them.
    if (!profile && !printBypass) {
      throw new Error(
        `Kitchen routing is unavailable: ${configurationError ?? "configure a KDS or printer route first"}.`,
      );
    }
    if (profile && !printBypass) {
      const preflight = SerametPrintService.createProductionTicketJobs(
        profile,
        { ...buildPrintOrder(tableNo), lines: previewLines },
        printJobs,
        amendmentType,
      );
      const physicalJobs = preflight.jobs.filter((job) => job.printerId !== "KDS-DISPLAY");
      if (
        !preflight.jobs.length ||
        preflight.jobs.some((job) => job.printerId === "UNASSIGNED") ||
        (physicalJobs.length > 0 && !bridgeConfigReady(bridgeConfig))
      ) {
        throw new Error(
          "Kitchen dispatch requires a configured printer/KDS route and an installed " +
            "print bridge for physical jobs. Check Printers & Devices before dispatching.",
        );
      }
    }

    // Claim the entire multi-station dispatch in one authoritative mutation.
    // A partial claim could strand one station in CLAIMED if another station
    // conflicts before any printer handoff, so this is intentionally all-or-none.
    const claimToken = crypto.randomUUID();
    await mutateTransaction("claimKitchenPrintObligations", {
      obligationIds: obligations.map((obligation) => obligation.id),
      claimToken,
    });
    const claimed = obligations.map((obligation) => ({ obligation, claimToken }));
    let printResult: ReturnType<typeof sendKitchenTickets> | null = null;
    const queuedJobIds: string[] = [];
    const rejected: string[] = [];
    for (const { obligation, claimToken } of claimed) {
      const completed = new Map<string, "BRIDGE_ACCEPTED" | "UNCERTAIN">();
      let expected = 0;
      let reported = false;
      const recordOutcome = (jobId: string, outcome: "BRIDGE_ACCEPTED" | "UNCERTAIN") => {
        completed.set(jobId, outcome);
        if (reported || !expected || completed.size !== expected) return;
        reported = true;
        const finalOutcome = [...completed.values()].every((item) => item === "BRIDGE_ACCEPTED")
          ? "BRIDGE_ACCEPTED"
          : "UNCERTAIN";
        kotAcknowledgeRef.current = kotAcknowledgeRef.current
          .catch(() => undefined)
          .then(async () => {
            // Do not let an asynchronous printer ACK race the cashier's
            // Send Kitchen & Bill invoice write from the same terminal.
            await new Promise<void>((resolve) => {
              const waitForCashier = () => {
                if (!orderActionRef.current) resolve();
                else window.setTimeout(waitForCashier, 40);
              };
              waitForCashier();
            });
            await mutateTransaction("settleKitchenPrintObligation", {
              obligationId: obligation.id,
              claimToken,
              outcome: finalOutcome,
              ...(finalOutcome === "UNCERTAIN"
                ? { failureReason: "One or more bridge routes could not confirm delivery" }
                : {}),
            });
          })
          .catch(() => {
            setPrintNotice("Order sent, but its print status wasn't saved. Check Printers.");
            setPrintNoticeType("warning");
          });
      };
      const next = sendKitchenTickets(
        ticketOrder(obligation),
        obligation.kind === "ORIGINAL" ? "NEW" : "ADDITION",
        (job, outcome) => {
          completed.set(job.id, outcome);
          queueMicrotask(() => recordOutcome(job.id, outcome));
        },
        { obligationId: obligation.id, claimToken },
      );
      expected = next.jobs.length;
      if (!next.jobs.length) {
        rejected.push(...next.skipped);
        // Claimed but no local job: deliberately UNKNOWN. Operator review
        // establishes whether the bridge printed before any later retry.
        recordOutcome(obligation.id, "UNCERTAIN");
        kotAcknowledgeRef.current = kotAcknowledgeRef.current
          .catch(() => undefined)
          .then(async () => {
            await mutateTransaction("settleKitchenPrintObligation", {
              obligationId: obligation.id,
              claimToken,
              outcome: "UNCERTAIN",
              failureReason: "Print route was unavailable after authoritative claim",
            });
          })
          .catch(() => undefined);
        break;
      }
      queuedJobIds.push(...next.jobs.map((job) => job.id));
      printResult = printResult
        ? {
            jobs: [...printResult.jobs, ...next.jobs],
            skipped: [...printResult.skipped, ...next.skipped],
            queue: next.queue,
          }
        : next;
    }
    if (rejected.length) {
      throw new Error("One kitchen ticket wasn't sent. Check Printers. " + rejected.join("; "));
    }
    if (!printResult?.jobs.length) {
      throw new Error("No kitchen ticket was sent. Check Printers.");
    }
    setTrackedPrint({
      jobIds: queuedJobIds,
      label: amendmentType === "ADDITION" ? "Kitchen amendment" : "Kitchen ticket",
    });
    setActiveOrderId(authoritativeOrder.id);
    setSelectedTableNo(authoritativeOrder.table ?? tableNo ?? null);
    if (printResult.jobs.length > 0) {
      setPrintNotice(
        amendmentType === "ADDITION"
          ? "Kitchen update sent — waiting for the printer."
          : "Kitchen ticket sent — waiting for the printer.",
      );
      setPrintNoticeType("idle");
    } else {
      setPrintNotice(
        `Order reached kitchen state, but KOT delivery was not queued: ${printResult.skipped[0] ?? "check printer/KDS routing"}.`,
      );
      setPrintNoticeType("warning");
    }
    return {
      order: authoritativeOrder,
      state: resultState.state,
      printResult,
    };
  };

  const kitchenDispatchHasDelivery = (
    result: NonNullable<Awaited<ReturnType<typeof queueKitchenTicketsForTable>>>,
  ) =>
    Boolean(
      result.printResult?.jobs.length ||
      (result.printResult === null &&
        acknowledgedKitchenDispatch(
          result.order,
          result.state.kitchenPrintObligations ?? [],
          activeTenantId,
          branchId,
        )),
    );

  const queueKitchenTickets = () =>
    void runOrderAction(async () => {
      if (!items.length) return;
      if (selectedChannel?.requiresTable && !orderTable) {
        setTablePickerOpen(true);
        showOrderIsland("failed", "Choose a table first", false);
        return;
      }
      try {
        const result = await queueKitchenTicketsForTable();
        if (!result) return;
        // The order is accepted, whatever happens with its ticket.
        rememberDeliveryCustomer();
        if ("bypassed" in result && result.bypassed) {
          clearCurrentOrder(IDLE_PRINT_NOTICE);
          showOrderIsland("saved", `${result.order.id} · printer bypass is on`);
          return;
        }
        if ("served" in result && result.served) {
          clearCurrentOrder(IDLE_PRINT_NOTICE);
          showOrderIsland("saved", `${result.order.id} · served, no kitchen ticket`);
          return;
        }
        const dispatched = kitchenDispatchHasDelivery(result);
        clearCurrentOrder(IDLE_PRINT_NOTICE);
        if (dispatched) {
          showOrderIsland("placed", result.order.id);
        } else {
          // The order is safe in Orders either way; only the ticket needs checking.
          showOrderIsland("saved", `${result.order.id} · check the ticket in Printers`);
        }
      } catch (error) {
        if (kitchenOrderAcceptedRef.current) {
          rememberDeliveryCustomer();
          // Keep the authoritative saved outcome; a second warning notice would replace it.
          clearCurrentOrder(IDLE_PRINT_NOTICE);
          showOrderIsland("saved", "In Orders · notify the kitchen and check Printers");
        } else {
          const reason = kitchenFailureReason(error);
          showOrderIsland(
            /unconfirmed|previous order|could not be confirmed/i.test(reason.text)
              ? "uncertain"
              : "failed",
            reason.text,
            reason.printer,
          );
        }
      }
    });

  const requested = Route.useSearch();
  const requestedOrder = branchOrders.find((order) => order.id === requested.order);
  const requestedReady =
    Boolean(requestedOrder) &&
    activeOrder?.id === requested.order &&
    hydratedOrderIdRef.current === `${activeTenantId}:${branchId}:${requested.order}` &&
    Boolean(orderBaseline.current) &&
    !orderBlocked &&
    !orderActionBusy &&
    // Every dish is in the cart, so nothing is left behind by a menu still loading.
    requestedOrder!.lines
      .filter((line) => line.productionStatus !== "CANCELLED")
      .every((line) => items.some((item) => item.p.id === line.productId));
  const openRequestedRef = useRef<() => void>(() => undefined);
  openRequestedRef.current = () => {
    const done = () => void navigate({ to: "/pos", search: {}, replace: true });
    if (!requestedOrder) return;
    if (activeOrderId !== requestedOrder.id) {
      if (!mayRecallPosOrder(activeOrderId, requestedOrder.id, hasUnsentItems)) {
        showOrderIsland("failed", "Finish the order in the cart first", false);
        return done();
      }
      hydratedOrderIdRef.current = null;
      orderBaseline.current = undefined;
      setActiveOrderId(requestedOrder.id);
      return;
    }
    if (!requested.send) return done();
    if (!requestedReady) return;
    done();
    queueKitchenTickets();
  };
  useEffect(() => {
    if (requested.order) openRequestedRef.current();
  }, [requested.order, requested.send, requestedOrder, activeOrderId, requestedReady]);
  useEffect(() => {
    if (!requested.order) return;
    // Something keeps it from being sent by itself: leave it to the cashier, and say so.
    const timer = window.setTimeout(() => {
      showOrderIsland("failed", "Check the app order, then tap Place Order", false);
      void navigate({ to: "/pos", search: {}, replace: true });
    }, 15_000);
    return () => window.clearTimeout(timer);
  }, [navigate, requested.order]);

  const moveOrderToInvoice = async (printBill: boolean) => {
    if (orderActionRef.current) return;
    const blocked = orderBlockedReason();
    if (blocked) {
      setPrintNotice(blocked);
      setPrintNoticeType("warning");
      return;
    }
    orderActionRef.current = true;
    setOrderActionBusy(true);
    if (!activeOrder || !canPrintBill) {
      setPrintNotice("Send the order to the kitchen before billing it.");
      setPrintNoticeType("warning");
      orderActionRef.current = false;
      setOrderActionBusy(false);
      return;
    }
    setBillConfirmOpen(false);
    let billAccepted = false;
    try {
      const billed = await mutateTransaction("requestBillWithDraft", {
        orderId: activeOrder.id,
        draft: buildTransactionDraft(),
      });
      if ("offline" in billed && billed.offline) {
        clearCurrentOrder(
          "Billing queued offline. Check synchronization before collecting payment.",
          "warning",
        );
        return;
      }
      billAccepted = true;
      // Details added while billing are kept; an older order billed as it was changes nothing.
      const placed = activeOrder.delivery;
      if (
        recipientName.trim() !== (placed?.recipientName ?? "") ||
        deliveryPhone.trim() !== (placed?.phone ?? "") ||
        deliveryAddress.trim() !== (placed?.address ?? "") ||
        doorNumber.trim() !== (placed?.doorNumber ?? "")
      )
        rememberDeliveryCustomer();
      const invoice = billed.state.bills.find((bill) => bill.orderIds.includes(activeOrder.id));
      if (!invoice) throw new Error("The invoice isn't available yet. Check Invoices.");
      if (printBill) {
        const result = printCustomerDocument(
          billingRecordToPrintOrder(invoice, billed.state.payments, billed.state.orders),
          "BILL",
        );
        clearCurrentOrder(
          result.jobs.length > 0
            ? `${invoice.id} is in Invoices as unpaid. Bill sent to the printer.`
            : `${invoice.id} is in Invoices as unpaid, but the bill didn't print. ${result.skipped[0] ?? "No printer is set up for bills."}`,
          result.jobs.length > 0 ? "idle" : "warning",
        );
        if (result.jobs.length > 0) {
          setTrackedPrint({
            jobIds: result.jobs.map((job) => job.id),
            label: "Customer bill",
          });
        }
        return;
      }
      clearCurrentOrder(`${invoice.id} is in Invoices as unpaid.`, "success");
    } catch (error) {
      if (billAccepted) {
        clearCurrentOrder("Bill saved. Check Invoices before retrying or printing.", "warning");
      } else {
        setPrintNotice(
          cashierErrorMessage(error, "Couldn't confirm billing. Check the previous order."),
        );
        setPrintNoticeType("warning");
      }
    } finally {
      orderActionRef.current = false;
      setOrderActionBusy(false);
    }
  };

  const selectOrOpenTable = (table: (typeof floorTables)[number]) => {
    if (table.orderId) {
      if (table.orderId !== activeOrderId && hasUnsentItems) {
        setPrintNotice(
          `Table ${table.no} already has ${table.orderId}. Send or hold your items before switching.`,
        );
        setPrintNoticeType("warning");
        return;
      }
      setActiveOrderId(table.orderId);
      setSelectedTableNo(table.no);
      setTablePickerOpen(false);
      setPrintNotice(`Opened ${table.orderId} for Table ${table.no}.`);
      setPrintNoticeType("idle");
      return;
    }
    if (channelLocked && activeOrder?.table && activeOrder.table !== table.no) {
      setPrintNotice("The table can't change once the order is in the kitchen.");
      setPrintNoticeType("warning");
      return;
    }
    setSelectedTableNo(table.no);
    setTablePickerOpen(false);
    setPrintNotice(`Table ${table.no} selected.`);
    setPrintNoticeType("idle");
  };

  return (
    <AppShell
      bare
      lockedContext={{
        role: role,
        companyName: tenant.tradingName,
        branch: branch,
        userName: currentUser.name,
      }}
    >
      <ReadyCheckPrompt orders={transactionState.orders} mutate={mutateBackendTransaction} />
      {/* On wide screens the POS fills the space under the top bar exactly, so the order
          panel's buttons stay on screen whatever notices appear above the columns. */}
      <div
        className="seramet-mobile-pos lg:flex lg:h-[calc(100dvh-4rem)] lg:flex-col"
        data-mobile-workspace={mobileWorkspace}
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-card px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="mr-1 text-[15px] font-semibold tracking-tight">Point of sale</h1>
            <button
              type="button"
              disabled={!selectedChannel?.requiresTable}
              onClick={() => setTablePickerOpen(true)}
              className={cn(
                "rounded-md border px-2 py-1 text-[12px] font-semibold transition-colors",
                orderTable
                  ? "border-primary/30 bg-accent text-accent-foreground"
                  : "border-border bg-secondary",
                !selectedChannel?.requiresTable && "cursor-default opacity-70",
              )}
            >
              {selectedChannel?.requiresTable
                ? orderTable
                  ? `Table ${orderTable}`
                  : "Select table"
                : "No table required"}
            </button>
            <span className="rounded-md bg-secondary px-2 py-1 text-[12px] font-semibold">
              {selectedChannel?.displayName ?? "No channel configured"}
            </span>
          </div>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-3">
            <span
              className={cn(
                "inline-flex items-center gap-1 text-[12px] font-medium",
                connectivity.health === "online"
                  ? "text-success"
                  : connectivity.health === "offline"
                    ? "text-danger"
                    : "text-warning",
              )}
              role="status"
              aria-live="polite"
              aria-label={`Connection: ${connectivity.label}`}
              title="Connection and transaction synchronization status"
            >
              {connectivity.health === "online" ? (
                <Wifi className="h-3.5 w-3.5" />
              ) : connectivity.health === "offline" || connectivity.health === "warning" ? (
                <WifiOff className="h-3.5 w-3.5" />
              ) : (
                <RefreshCcw className="h-3.5 w-3.5 animate-spin" />
              )}
              {connectivity.label}
            </span>
            {syncActivity && (
              <span
                className="inline-flex items-center gap-1 text-[11px] text-muted-foreground"
                aria-live="polite"
                title={syncActivity}
              >
                {(offlineReplayInProgress || activeMutationCount > 0) && (
                  <RefreshCcw className="h-3.5 w-3.5 animate-spin" />
                )}
                {syncActivity}
              </span>
            )}
            {configurationError && (
              <Link
                to="/seramet-printers"
                title={configurationError}
                className="inline-flex items-center gap-1 rounded-md bg-warning-soft px-2 py-1 text-[11px] font-semibold text-warning"
              >
                <Printer className="h-3.5 w-3.5" />
                Printing off
              </Link>
            )}
            <TillCash
              state={transactionState}
              tenantId={activeTenantId}
              branchId={branchId}
              currency={tenant.defaultCurrency}
              currentUser={currentUser}
              hasPermission={hasPermission}
              mutate={(action, payload) => mutateBackendTransaction(action, payload)}
              decidePayoutWithSupervisorPin={decidePayoutWithSupervisorPin}
              approvers={payoutApproverLabel(roleRecords)}
              ready={backendStatus === "synced"}
            />
            <span className="inline-flex items-center gap-1 text-[12px] text-muted-foreground">
              <Clock className="h-3.5 w-3.5" />
              <PosClock locale={tenant.locale || activeLocale()} timeZone={clockTimeZone} />
            </span>
          </div>
        </div>

        {/* Only when a save truly got no answer, never while an order is still sending. */}
        {pendingPosCommand &&
          !orderActionBusy &&
          activeMutationCount === 0 &&
          !offlineReplayInProgress && (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-3 border-b border-warning/40 bg-warning-soft px-4 py-2 text-sm"
            >
              <div className="min-w-0 flex-1">
                <strong>Previous order awaiting confirmation.</strong>{" "}
                {recoveryMessage ||
                  "Retry only the identical cart, or check whether it was already saved."}
              </div>
              <button
                type="button"
                disabled={checkingCommand || orderActionBusy}
                className="rounded-md border px-3 py-2 font-semibold"
                onClick={async () => {
                  setCheckingCommand(true);
                  setConfirmedCommand(null);
                  try {
                    const result = await checkPendingPosCommand();
                    if (result.outcome === "COMMITTED" && "key" in result && result.key) {
                      setConfirmedCommand(result.key);
                      setRecoveryMessage(
                        `Order ${result.orderId ?? "reference"} is already saved. Review Orders or Invoices; do not recreate it.`,
                      );
                    } else {
                      setRecoveryMessage(
                        "No committed record confirmed yet. Retry only the identical cart; ask a manager if it has changed.",
                      );
                    }
                  } catch (error) {
                    setRecoveryMessage(
                      cashierErrorMessage(error, "Unable to check the previous order."),
                    );
                  } finally {
                    setCheckingCommand(false);
                  }
                }}
              >
                Check previous order
              </button>
              {confirmedCommand === pendingPosCommand.key && (
                <button
                  type="button"
                  disabled={checkingCommand || orderActionBusy}
                  className="rounded-md bg-primary px-3 py-2 font-semibold text-primary-foreground"
                  onClick={async () => {
                    setCheckingCommand(true);
                    try {
                      await acknowledgePendingPosCommand(pendingPosCommand.key);
                      clearCurrentOrder("Previous order confirmed saved. Cart cleared.", "success");
                      setRecoveryMessage("");
                      setConfirmedCommand(null);
                    } catch (error) {
                      setRecoveryMessage(
                        cashierErrorMessage(error, "Previous order still needs review."),
                      );
                    } finally {
                      setCheckingCommand(false);
                    }
                  }}
                >
                  Acknowledge saved order and clear cart
                </button>
              )}
            </div>
          )}
        {printBypass && (
          <div
            role="status"
            className="flex flex-wrap items-center gap-3 border-b border-warning/40 bg-warning-soft px-4 py-2 text-[12px] text-foreground"
          >
            <Printer className="h-4 w-4 shrink-0 text-warning" />
            <div className="min-w-0 flex-1">
              <span className="font-bold">
                Printer bypass is on until{" "}
                {formatBypassEnd(printBypass.until, tenant.locale, clockTimeZone)}.
              </span>{" "}
              Orders go to the kitchen without printed tickets; tell the kitchen by hand.
            </div>
            {hasPermission(permissions.settingsHardwareView) && (
              <Btn onClick={() => void navigate({ to: "/seramet-printers" })}>Printers</Btn>
            )}
          </div>
        )}
        <div
          className="relative grid gap-0 lg:min-h-0 lg:flex-1 lg:grid-cols-[var(--pos-category-track)_minmax(0,1fr)_var(--pos-order-track)]"
          style={
            {
              "--pos-category-width": `${categoryPanel.width}px`,
              "--pos-order-width": `${orderPanel.width}px`,
              // Whatever the saved widths, the menu keeps at least 280px and the order
              // panel at least 300px, so nothing is pushed off a narrow desktop screen.
              "--pos-category-track":
                "max(96px, min(var(--pos-category-width), calc(100% - 280px - 300px)))",
              "--pos-order-track":
                "max(300px, min(var(--pos-order-width), calc(100% - var(--pos-category-track) - 280px)))",
            } as CSSProperties
          }
        >
          <PanelResizeHandle
            label="Resize categories"
            side="left"
            panel={categoryPanel}
            className="hidden lg:block"
            style={{ left: "var(--pos-category-track)" }}
          />
          <PanelResizeHandle
            label="Resize order panel"
            side="right"
            panel={orderPanel}
            className="hidden lg:block"
            style={{ left: "calc(100% - var(--pos-order-track))" }}
          />
          <nav className="seramet-pos-mobile-menu flex gap-1.5 overflow-x-auto border-b border-border bg-card p-2 lg:h-full lg:flex-col lg:overflow-y-auto lg:border-b-0 lg:border-r">
            {posCategories.map((c) => (
              <button
                key={c}
                onClick={() => {
                  setCat(c);
                  setMenuLimit(INITIAL_POS_MENU_ITEMS);
                }}
                className={cn(
                  "shrink-0 rounded-lg px-3 py-2.5 text-left text-[13px] font-semibold transition-colors lg:w-full",
                  cat === c
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary/60 text-muted-foreground hover:text-foreground",
                )}
              >
                <span className="block truncate">{c}</span>
                <span className="mt-0.5 block text-[10px] font-medium opacity-70">
                  {c === "All items"
                    ? branchMenu.length
                    : branchMenu.filter((item) => item.category === c).length}{" "}
                  items
                </span>
              </button>
            ))}
          </nav>

          <div
            id="seramet-pos-menu"
            className="seramet-pos-mobile-menu min-w-0 p-4 lg:h-full lg:overflow-y-auto"
          >
            <div className="relative mb-2 flex flex-wrap gap-1.5 overflow-visible rounded-lg bg-card p-1.5">
              {orderChannels.map((source) => (
                <button
                  key={source.id}
                  onClick={() => {
                    chooseChannel(source.id);
                  }}
                  disabled={Boolean(activeOrderId || channelLocked) && orderSource !== source.id}
                  title={
                    channelLocked
                      ? "Order channel is locked after kitchen send"
                      : activeOrderId
                        ? "Close or save the active order before changing channels"
                        : undefined
                  }
                  className={cn(
                    "min-h-9 shrink-0 rounded-md px-3 text-[12px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                    orderSource === source.id
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                  )}
                >
                  {source.displayName}
                </button>
              ))}
              <button
                type="button"
                aria-expanded={activeOrdersOpen}
                aria-controls="pos-active-orders"
                onClick={() => {
                  setActiveOrderFilterNotice("");
                  setActiveOrdersOpen((open) => !open);
                }}
                className={cn(
                  "ml-auto inline-flex min-h-9 shrink-0 items-center gap-2 rounded-md px-3 text-[12px] font-bold transition-colors",
                  activeOrdersOpen
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary text-foreground hover:bg-secondary/80",
                )}
              >
                <Plus className="h-4 w-4" />
                Orders
                <span className="rounded bg-primary-foreground/20 px-1.5 py-0.5 text-[10px]">
                  {visibleActiveOrders.length}
                </span>
              </button>
              {activeOrdersOpen && (
                <div
                  id="pos-active-orders"
                  role="region"
                  aria-label="Active orders"
                  className="absolute right-1 top-full z-30 mt-1 w-[min(360px,calc(100vw-2rem))] rounded-lg border border-border bg-card p-2 shadow-xl"
                >
                  <div className="flex items-center justify-between px-2 py-1">
                    <div className="text-[12px] font-bold">Active orders</div>
                    <button
                      type="button"
                      aria-label="Close active orders"
                      onClick={() => setActiveOrdersOpen(false)}
                      className="rounded-md p-1 text-muted-foreground hover:bg-secondary"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  <div className="mb-2 grid grid-cols-2 gap-1 rounded-md bg-secondary p-1">
                    {[
                      {
                        all: false,
                        label: selectedChannel?.displayName ?? "Selected channel",
                        count: channelActiveOrders.length,
                      },
                      { all: true, label: "All orders", count: activePosOrders.length },
                    ].map((filter) => (
                      <button
                        key={String(filter.all)}
                        type="button"
                        aria-pressed={showAllActiveOrders === filter.all}
                        onClick={() => {
                          setShowAllActiveOrders(filter.all);
                          setActiveOrderFilterNotice("");
                        }}
                        className={cn(
                          "min-h-9 rounded-md px-2 py-1 text-[12px] font-semibold",
                          showAllActiveOrders === filter.all
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:bg-card",
                        )}
                      >
                        {filter.label} ({filter.count})
                      </button>
                    ))}
                  </div>
                  <div className="px-2 pb-2 text-[11px] text-muted-foreground">
                    Showing {visibleActiveOrders.length}{" "}
                    {showAllActiveOrders
                      ? "active branch"
                      : (selectedChannel?.displayName ?? "selected channel")}{" "}
                    orders
                  </div>
                  {activeOrderFilterNotice && (
                    <p
                      role="alert"
                      className="mb-2 rounded-md bg-warning-soft p-2 text-xs text-warning"
                    >
                      {activeOrderFilterNotice}
                    </p>
                  )}
                  <div className="max-h-80 space-y-1 overflow-y-auto">
                    {visibleActiveOrders.length === 0 && (
                      <div className="rounded-md border border-dashed border-border px-3 py-4 text-[12px] text-muted-foreground">
                        {showAllActiveOrders
                          ? "No open orders."
                          : "No open orders for this channel."}
                      </div>
                    )}
                    {visibleActiveOrders.map((order) => (
                      <button
                        key={order.id}
                        type="button"
                        onClick={() => {
                          if (order.id === activeOrderId) {
                            setActiveOrdersOpen(false);
                            return;
                          }
                          if (!mayRecallPosOrder(activeOrderId, order.id, hasUnsentItems)) {
                            setActiveOrderFilterNotice(
                              "Send or hold your unsaved items before opening another order.",
                            );
                            return;
                          }
                          if (!resolvePosOrderChannel(order, orderChannels)) {
                            setActiveOrderFilterNotice(
                              "This order's sales channel is not configured. Review it in Orders.",
                            );
                            return;
                          }
                          hydratedOrderIdRef.current = null;
                          setActiveOrderId(order.id);
                          setShowAllActiveOrders(false);
                          setActiveOrderFilterNotice("");
                          setActiveOrdersOpen(false);
                        }}
                        className={cn(
                          "w-full rounded-md border px-3 py-2 text-left transition-colors hover:bg-secondary",
                          activeOrderId === order.id ? "border-primary bg-accent" : "border-border",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="num text-[12px] font-bold">{order.id}</span>
                          <Status>{order.status.replaceAll("_", " ")}</Status>
                        </div>
                        <div className="mt-1 truncate text-[12px] text-muted-foreground">
                          {order.table ? `Table ${order.table}` : order.channel} - {order.customer}{" "}
                          ·{" "}
                          {new Intl.DateTimeFormat(tenant.locale || activeLocale(), {
                            hour: "2-digit",
                            minute: "2-digit",
                            timeZone: clockTimeZone,
                          }).format(new Date(order.createdAt))}
                          {" · "}
                          {order.lines
                            .filter((line) => line.productionStatus !== "CANCELLED")
                            .reduce((count, line) => count + line.quantity, 0)}{" "}
                          items · {formatMoney(order.total)}
                        </div>
                        {showAllActiveOrders && (
                          <div className="mt-1 text-[11px] text-muted-foreground">
                            {resolvePosOrderChannel(order, orderChannels)?.displayName ??
                              order.channel}
                          </div>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="mb-3 flex min-w-0 flex-wrap items-center gap-2">
              <div className="flex h-10 min-w-48 flex-1 items-center gap-2 rounded-lg border border-border bg-card px-3">
                <Search className="h-4 w-4 text-muted-foreground" />
                <input
                  value={searchQuery}
                  onChange={(event) => {
                    setSearchQuery(event.target.value);
                    setMenuLimit(INITIAL_POS_MENU_ITEMS);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    const exact = branchMenu.find((product) =>
                      [product.barcode, product.sku, product.itemCode].some(
                        (value) =>
                          value?.trim().toLocaleLowerCase() ===
                          searchQuery.trim().toLocaleLowerCase(),
                      ),
                    );
                    if (!exact || !mayAdd(exact)) return;
                    event.preventDefault();
                    bump(exact.id, 1);
                    setSearchQuery("");
                    setMenuLimit(INITIAL_POS_MENU_ITEMS);
                  }}
                  placeholder="Search dishes or scan barcode"
                  className="w-full bg-transparent text-[13px] outline-none"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery("");
                      setMenuLimit(INITIAL_POS_MENU_ITEMS);
                    }}
                    className="text-[11px] font-semibold text-muted-foreground hover:text-foreground"
                  >
                    Clear
                  </button>
                )}
              </div>
              <PosCustomerPicker
                compact
                value={linkedCustomer}
                disabled={
                  backendStatus !== "synced" ||
                  Boolean(activeOrder && billedOrderIds.has(activeOrder.id))
                }
                onSelect={selectCustomer}
              />
            </div>
            <UpcomingScheduledOrders
              orders={transactionState.orders}
              branchId={branchId}
              timeZone={clockTimeZone}
            />
            {isOnlineSource && (
              <div className="mb-3 rounded-lg border border-info/30 bg-info-soft px-3 py-2 text-[12px] font-semibold text-info">
                {selectedChannel?.displayName}:{" "}
                {selectedChannel?.metadata["useOnlinePrice"] === true
                  ? "Online pricing where configured"
                  : "Standard pricing"}
                .
              </div>
            )}
            {(showDelivery || selectedChannel?.requiresCustomer) && (
              <div className="mb-3 grid gap-2 sm:grid-cols-2">
                {(showDelivery || selectedChannel?.requiresCustomer) && (
                  <div
                    className="relative"
                    onBlur={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget))
                        setDeliverySearch(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") setDeliverySearch(null);
                    }}
                  >
                    <label className="grid gap-1 text-xs font-semibold">
                      Customer name
                      {showDelivery && !selectedChannel?.requiresCustomer ? " (optional)" : ""}
                      <input
                        value={recipientName}
                        onChange={(event) => {
                          setRecipientName(event.target.value);
                          setDeliverySearch("name");
                        }}
                        maxLength={120}
                        disabled={
                          channelLocked && Boolean(activeOrder?.delivery?.recipientName?.trim())
                        }
                        autoComplete="off"
                        className="h-10 min-w-0 rounded-md border border-border bg-card px-3 font-normal"
                      />
                    </label>
                    {suggestCustomers && deliverySearch === "name" && (
                      <DeliveryCustomerSuggestions
                        term={recipientName}
                        branchId={branchId}
                        currency={tenant.defaultCurrency}
                        onPick={selectCustomer}
                      />
                    )}
                  </div>
                )}
                {showDelivery && (
                  <label className="grid gap-1 text-xs font-semibold">
                    Delivery address{selectedChannel?.requiresAddress ? "" : " (optional)"}
                    <input
                      value={deliveryAddress}
                      onChange={(event) => setDeliveryAddress(event.target.value)}
                      maxLength={500}
                      disabled={channelLocked && Boolean(activeOrder?.delivery?.address?.trim())}
                      autoComplete="off"
                      className="h-10 min-w-0 rounded-md border border-border bg-card px-3 font-normal"
                    />
                  </label>
                )}
                {showDelivery && (
                  <>
                    <div
                      className="relative"
                      onBlur={(event) => {
                        if (!event.currentTarget.contains(event.relatedTarget))
                          setDeliverySearch(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") setDeliverySearch(null);
                      }}
                    >
                      <label className="grid gap-1 text-xs font-semibold">
                        Phone number (optional)
                        <input
                          autoComplete="off"
                          type="tel"
                          maxLength={64}
                          value={deliveryPhone}
                          disabled={!!activeOrder?.externalSource}
                          onChange={(event) => {
                            setDeliveryPhone(event.target.value);
                            setDeliverySearch("phone");
                          }}
                          className="h-10 min-w-0 rounded-md border border-border bg-card px-3 font-normal"
                        />
                      </label>
                      {suggestCustomers && deliverySearch === "phone" && (
                        <DeliveryCustomerSuggestions
                          term={deliveryPhone}
                          branchId={branchId}
                          currency={tenant.defaultCurrency}
                          onPick={selectCustomer}
                        />
                      )}
                    </div>
                    <label className="grid gap-1 text-xs font-semibold">
                      Door / unit number (optional)
                      <input
                        maxLength={40}
                        value={doorNumber}
                        disabled={!!activeOrder?.externalSource}
                        onChange={(event) => setDoorNumber(event.target.value)}
                        className="h-10 min-w-0 rounded-md border border-border bg-card px-3 font-normal"
                      />
                    </label>
                  </>
                )}
              </div>
            )}
            {showDelivery && deliverySaveHint && (
              <p
                role="status"
                className={`mb-3 text-[11px] ${customerSaveFailure ? "font-semibold text-warning" : "text-muted-foreground"}`}
              >
                {deliverySaveHint}
              </p>
            )}
            {takesAppOrderNumber && (
              <div className="mb-3 grid gap-2 sm:grid-cols-2">
                <label className="grid gap-1 text-xs font-semibold">
                  {selectedChannel?.displayName} order number
                  <input
                    value={appOrderNumber}
                    maxLength={80}
                    onChange={(event) => setAppOrderNumber(event.target.value)}
                    placeholder="As shown on the app"
                    className="h-10 min-w-0 rounded-md border border-border bg-card px-3 font-normal"
                  />
                </label>
                <label className="grid gap-1 text-xs font-semibold">
                  Due on delivery ({tenant.defaultCurrency})
                  <input
                    inputMode="decimal"
                    value={dueOnDelivery}
                    onChange={(event) => setDueOnDelivery(event.target.value)}
                    placeholder="0 if paid in the app"
                    className="h-10 min-w-0 rounded-md border border-border bg-card px-3 font-normal"
                  />
                </label>
                <label className="grid gap-1 text-xs font-semibold sm:col-span-2">
                  Ready by (scheduled orders only)
                  <input
                    type="datetime-local"
                    value={appReadyBy}
                    onChange={(event) => setAppReadyBy(event.target.value)}
                    className="h-10 min-w-0 rounded-md border border-border bg-card px-3 font-normal"
                  />
                </label>
                <p className="text-[11px] text-muted-foreground sm:col-span-2">
                  {appExtraAmount > 0
                    ? `${formatMoney(appExtraAmount, tenant.defaultCurrency)} more than the order. It's added to the invoice as ${selectedChannel?.displayName ?? "app"} extra.`
                    : "The app pays the rest. Anything due on delivery is collected on Invoices."}
                </p>
              </div>
            )}
            {appBooked && activeOrder?.externalSource && (
              <div className="mb-3 rounded-lg border border-info/30 bg-info-soft px-3 py-2 text-[12px] font-semibold text-info">
                {selectedChannel?.displayName} order {activeOrder.externalSource.externalOrderId}:
                paid through the app. Collect anything due on delivery on Invoices.
              </div>
            )}
            {configuredDelivery && (
              <DeliveryChargeFields
                key={`${activeTenantId}:${branchId}:${selectedChannel?.id}:${activeOrder?.id ?? "new"}`}
                inputRef={deliveryAmountInput}
                settings={configuredDelivery}
                branchId={branchId}
                currency={tenant.defaultCurrency}
                value={deliveryCharge}
                onChange={setDeliveryCharge}
                disabled={channelLocked || !!activeOrder?.externalSource}
                canOverride={hasPermission(permissions.paymentsReconcile)}
              />
            )}
            {missingLines.length > 0 && (
              <div
                role="alert"
                className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2 text-[12px] font-semibold text-warning"
              >
                <span>
                  No longer on the menu:{" "}
                  {missingLines.map((line) => `${line.name} ×${line.qty}`).join(", ")}
                </span>
                <button
                  type="button"
                  className="rounded-md border border-warning/40 bg-card px-2 py-1"
                  onClick={() =>
                    setLines((current) =>
                      Object.fromEntries(
                        Object.entries(current).flatMap(([id, qty]) => {
                          const missing = missingLines.find((line) => line.id === id);
                          if (!missing) return [[id, qty]];
                          const remaining = qty - missing.qty;
                          return remaining > 0 ? [[id, remaining]] : [];
                        }),
                      ),
                    )
                  }
                >
                  Remove
                </button>
              </div>
            )}
            {operationalMenu.status === "error" && (
              <div className="mb-3 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2 text-[12px] font-semibold text-warning">
                {branchMenu.length
                  ? "Couldn't check the latest prices. This menu is the last one saved on this device."
                  : "Couldn't load the menu. Check the internet, then reopen this page."}
              </div>
            )}
            {operationalMenu.status === "ready" && branchMenu.length === 0 && (
              <div className="mb-3 rounded-lg border border-border bg-card px-3 py-4 text-[12px] text-muted-foreground">
                No menu items yet. Add them in Setup Centre or Menu Import.
              </div>
            )}
            {branchMenu.length > 0 && visible.length === 0 && (
              <div className="mb-3 rounded-lg border border-dashed border-border bg-card px-3 py-4 text-[12px] text-muted-foreground">
                No menu items match “{searchQuery}” in {cat}.
              </div>
            )}
            <div
              aria-label="Scrollable POS menu"
              className="relative max-h-[min(76vh,980px)] overflow-y-auto overscroll-contain rounded-lg"
              onScroll={(event) => {
                if (
                  shouldLoadNextPosMenuPage({
                    scrollTop: event.currentTarget.scrollTop,
                    scrollHeight: event.currentTarget.scrollHeight,
                    clientHeight: event.currentTarget.clientHeight,
                    displayed: renderedMenu.length,
                    total: visible.length,
                  })
                )
                  setMenuLimit((limit) => limit + POS_MENU_PAGE_SIZE);
              }}
            >
              <div className="grid grid-cols-2 gap-3 p-1 sm:grid-cols-3 xl:grid-cols-4">
                {renderedMenu.map((p) => {
                  const qty = lines[p.id] ?? 0;
                  const imageSrc = productImageSource(p);

                  return (
                    <article
                      key={p.id}
                      role="button"
                      tabIndex={p.out ? -1 : 0}
                      aria-disabled={p.out}
                      aria-label={`Add ${p.name} to order`}
                      onClick={() => {
                        if (mayAdd(p)) bump(p.id, 1);
                      }}
                      onKeyDown={(event) => {
                        if (!mayAdd(p) || (event.key !== "Enter" && event.key !== " ")) return;
                        event.preventDefault();
                        bump(p.id, 1);
                      }}
                      className={cn(
                        "group rounded-xl border border-border bg-card p-2.5 text-left shadow-card transition-all focus:outline-none focus:ring-2 focus:ring-primary/30",
                        p.out
                          ? "opacity-50"
                          : "cursor-pointer hover:-translate-y-0.5 hover:border-primary",
                        qty ? "border-primary ring-1 ring-primary/25" : "",
                      )}
                    >
                      <div className="relative mb-2 overflow-hidden rounded-lg border border-border bg-secondary/60 aspect-[1.45/1]">
                        <div
                          className={cn(
                            "absolute inset-0 grid place-items-center",
                            productFallbackTone(p.category),
                          )}
                        >
                          <div className="grid h-14 w-14 place-items-center rounded-full border border-card/80 bg-card/85 text-[13px] font-extrabold shadow-sm">
                            {productInitials(p.name)}
                          </div>
                        </div>
                        {imageSrc && (
                          <img
                            src={imageSrc}
                            alt={p.name}
                            loading="lazy"
                            className="relative z-10 h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                            onError={(event) => {
                              event.currentTarget.style.display = "none";
                            }}
                          />
                        )}
                        {p.popular && (
                          <span className="absolute right-2 top-2 z-20 grid h-6 w-6 place-items-center rounded-full border border-border bg-card/90 shadow-sm">
                            <Flame className="h-3.5 w-3.5 text-warning" />
                          </span>
                        )}
                      </div>
                      <div className="min-w-0 px-0.5">
                        <div className="truncate text-[11px] text-muted-foreground">
                          {p.category}
                        </div>
                        <div className="mt-0.5 truncate text-[13px] font-bold">{p.name}</div>
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <span className="num text-[13px] font-extrabold">
                            {formatMoney(p.price)}
                          </span>
                          <span className="shrink-0 text-[10px] text-muted-foreground">
                            {p.out ? (
                              <b className="text-danger">Sold out</b>
                            ) : p.left !== undefined ? (
                              <b className="text-warning">{p.left} left</b>
                            ) : (
                              `${p.prep} min`
                            )}
                          </span>
                        </div>
                        <div className="mt-2 flex items-center justify-between gap-2">
                          <span className="truncate text-[10px] text-muted-foreground">
                            {p.productionStation ?? "NONE"}
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={qty <= (sentQuantities[p.id] ?? 0)}
                              onClick={(event) => {
                                event.stopPropagation();
                                bump(p.id, -1);
                              }}
                              className="grid h-6 w-6 place-items-center rounded-full border border-border bg-card text-foreground shadow-sm transition-colors hover:bg-secondary disabled:opacity-40"
                              aria-label={`Remove ${p.name}`}
                            >
                              <Minus className="h-3 w-3" />
                            </button>
                            <span className="num w-4 text-center text-[12px] font-bold">{qty}</span>
                            <button
                              type="button"
                              disabled={!mayAdd(p)}
                              onClick={(event) => {
                                event.stopPropagation();
                                bump(p.id, 1);
                              }}
                              className="grid h-6 w-6 place-items-center rounded-full bg-primary text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 disabled:opacity-40"
                              aria-label={`Add ${p.name}`}
                            >
                              <Plus className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
              {visible.length > renderedMenu.length && (
                <div className="sticky bottom-0 flex justify-center bg-gradient-to-t from-card via-card/95 to-transparent px-2 pb-2 pt-9">
                  <Btn onClick={() => setMenuLimit((limit) => limit + POS_MENU_PAGE_SIZE)}>
                    Show next {Math.min(POS_MENU_PAGE_SIZE, visible.length - renderedMenu.length)}{" "}
                    of {visible.length}
                  </Btn>
                </div>
              )}
            </div>
          </div>

          <aside
            id="seramet-pos-order"
            className="seramet-pos-mobile-order flex flex-col border-t border-border bg-card lg:h-full lg:min-h-0 lg:border-l lg:border-t-0"
          >
            <div className="border-b border-border px-4 py-3">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-[14px] font-bold">{currentOrderNumber}</div>
                  <div className="text-[12px] text-muted-foreground">
                    {activeOrder
                      ? [
                          activeOrder.table ? `Table ${activeOrder.table}` : activeOrder.customer,
                          new Intl.DateTimeFormat(tenant.locale || activeLocale(), {
                            hour: "2-digit",
                            minute: "2-digit",
                            timeZone: clockTimeZone,
                          }).format(new Date(activeOrder.createdAt)),
                        ].join(" · ")
                      : orderContextLabel}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Status>{activeOrder?.status.replaceAll("_", " ") ?? "New"}</Status>
                  {items.length > 0 && (!activeOrder || hasUnsentItems) && (
                    <button
                      type="button"
                      disabled={orderActionBusy}
                      onClick={() => {
                        // Two taps, so a cart is never emptied by a stray touch.
                        if (!confirmClearCart) {
                          setConfirmClearCart(true);
                          window.setTimeout(() => setConfirmClearCart(false), 4000);
                          return;
                        }
                        setConfirmClearCart(false);
                        if (!activeOrder) {
                          clearCurrentOrder("Cart cleared.");
                          return;
                        }
                        // A saved order keeps what was sent; only the unsent additions go.
                        setLines(
                          activeOrder.lines.reduce<Record<string, number>>((quantities, line) => {
                            if (line.productId && line.productionStatus !== "CANCELLED")
                              quantities[line.productId] =
                                (quantities[line.productId] ?? 0) + line.quantity;
                            return quantities;
                          }, {}),
                        );
                        setPrintNotice("Unsent items removed. The saved order is unchanged.");
                        setPrintNoticeType("idle");
                      }}
                      aria-label={activeOrder ? "Remove unsent items" : "Clear cart"}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] font-semibold text-danger hover:bg-secondary disabled:opacity-40"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      {confirmClearCart
                        ? "Tap again"
                        : activeOrder
                          ? "Remove unsent"
                          : "Clear cart"}
                    </button>
                  )}
                  {activeOrder && !hasUnsentItems && (
                    <button
                      type="button"
                      onClick={() => clearCurrentOrder()}
                      aria-label={`Close ${activeOrder.id}`}
                      className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>
            </div>
            <div className="flex-1 divide-y divide-border overflow-y-auto">
              {items.length === 0 && (
                <p className="p-6 text-center text-[13px] text-muted-foreground">
                  Tap a dish to start the order.
                </p>
              )}
              {items.map((l) => {
                const sentQuantity = sentQuantities[l.p.id] ?? 0;
                const removableSentLines = cancellableSentLines(l.p.id);
                const removesUnsent = l.qty > sentQuantity;
                return (
                  <div key={l.p.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 px-4 py-3">
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-semibold">{l.p.name}</div>
                      <div className="text-[11px] text-muted-foreground">
                        {formatMoney(l.p.price)} each
                      </div>
                      {sentQuantity > 0 && (
                        <div className="mt-1 text-[10px] font-semibold uppercase text-primary">
                          {sentQuantity} sent / {Math.max(0, l.qty - sentQuantity)} unsent
                        </div>
                      )}
                      <input
                        value={itemNotes[l.p.id] ?? ""}
                        onChange={(event) =>
                          setItemNotes((current) => ({ ...current, [l.p.id]: event.target.value }))
                        }
                        placeholder="Item note"
                        disabled={l.qty <= sentQuantity}
                        className="mt-2 h-8 w-full rounded-md border border-border bg-background px-2 text-[12px] outline-none focus:border-primary"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => bump(l.p.id, -1)}
                        disabled={l.qty <= sentQuantity}
                        className="grid h-7 w-7 place-items-center rounded-md border border-border disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Minus className="h-3.5 w-3.5" />
                      </button>
                      <span className="num w-5 text-center text-[13px] font-bold">{l.qty}</span>
                      <button
                        onClick={() => bump(l.p.id, 1)}
                        disabled={!mayAdd(l.p)}
                        aria-label={`Add another ${l.p.name}`}
                        className="grid h-7 w-7 place-items-center rounded-md bg-primary text-primary-foreground disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                      <span className="num w-16 text-right text-[13px] font-bold">
                        {formatMoney(l.p.price * l.qty)}
                      </span>
                      <button
                        type="button"
                        aria-label={`Remove ${l.p.name}`}
                        title={
                          removesUnsent
                            ? sentQuantity > 0
                              ? "Remove unsent quantity only"
                              : "Remove item"
                            : removableSentLines.length
                              ? "Remove sent items (reason required)"
                              : activeOrder && billedOrderIds.has(activeOrder.id)
                                ? "Already billed: void items from Invoices"
                                : !hasPermission(permissions.ordersCancel)
                                  ? "Someone allowed to cancel orders can remove sent items"
                                  : "Wait for the till to finish saving, then try again"
                        }
                        disabled={orderActionBusy || (!removesUnsent && !removableSentLines.length)}
                        onClick={() => {
                          if (!removesUnsent) {
                            if (!activeOrder || !removableSentLines.length) return;
                            setPosVoidTarget({
                              id: activeOrder.id,
                              label: "order",
                              lines: removableSentLines,
                              revision: transactionRevision,
                              scope: `${activeTenantId}:${branchId}`,
                            });
                            return;
                          }
                          bump(l.p.id, -(l.qty - sentQuantity));
                          if (!sentQuantity) {
                            setItemNotes((current) => {
                              const next = { ...current };
                              delete next[l.p.id];
                              return next;
                            });
                          }
                        }}
                        className="grid h-7 w-7 place-items-center rounded-md text-danger hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="border-t border-border p-4">
              <textarea
                value={kitchenNote}
                onChange={(event) => setKitchenNote(event.target.value)}
                placeholder="Special request for kitchen or bar"
                rows={2}
                className="mb-3 w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-[12px] outline-none focus:border-primary"
              />
              <dl className="space-y-1.5 text-[13px]">
                <div className="flex justify-between text-muted-foreground">
                  <dt>Quantity</dt>
                  <dd className="num">{items.reduce((count, item) => count + item.qty, 0)}</dd>
                </div>
                <div className="flex justify-between text-muted-foreground">
                  <dt>Subtotal</dt>
                  <dd className="num">{formatMoney(subtotal)}</dd>
                </div>
                {deliveryAmountMinor > 0 && (
                  <div className="flex justify-between text-muted-foreground">
                    <dt>Delivery</dt>
                    <dd className="num">
                      {formatMoney(majorFromMinor(deliveryAmountMinor, tenant.defaultCurrency))}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between text-muted-foreground">
                  <dt>{taxLabel}</dt>
                  <dd className="num">{formatMoney(tax)}</dd>
                </div>
                <div className="flex justify-between border-t border-border pt-2 text-[16px] font-bold">
                  <dt>Grand total</dt>
                  <dd className="num">{formatMoney(total)}</dd>
                </div>
              </dl>
              {mayEnterServed && items.length > 0 && (
                <div className="mt-3 rounded-lg border border-border px-3 py-1 text-[13px]">
                  <label className="flex min-h-11 items-center gap-2 font-semibold">
                    <input
                      type="checkbox"
                      checked={alreadyServed}
                      onChange={(event) => setAlreadyServed(event.target.checked)}
                      className="h-4 w-4"
                    />
                    Food already served
                  </label>
                  {alreadyServed && (
                    <div className="grid gap-1 pb-2">
                      <label className="flex items-center justify-between gap-2">
                        Customer ordered at
                        <input
                          type="time"
                          value={orderedClock}
                          onChange={(event) => setOrderedClock(event.target.value)}
                          className="h-11 rounded-md border border-border bg-card px-3"
                        />
                      </label>
                      <p className="text-[12px] text-muted-foreground">No kitchen ticket prints.</p>
                    </div>
                  )}
                </div>
              )}
              {/* Place Order sends new items to the kitchen; Bill turns a sent order
                into an unpaid invoice. */}
              <div className="mt-3 grid grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] gap-2">
                <Btn
                  className="h-12"
                  onClick={holdOrder}
                  disabled={
                    orderActionBusy ||
                    orderBlocked ||
                    selectedOrderUnavailable ||
                    !items.length ||
                    activeOrderHasSentLines
                  }
                >
                  Hold
                </Btn>
                {/* Stays available after sending: it also re-confirms a kitchen ticket
                  whose delivery is uncertain, without printing a duplicate. */}
                <Btn
                  variant={billReady ? undefined : "primary"}
                  className="h-12 text-[15px]"
                  onClick={queueKitchenTickets}
                  disabled={
                    orderActionBusy || orderBlocked || selectedOrderUnavailable || !items.length
                  }
                >
                  {orderActionBusy
                    ? "Working..."
                    : checkingPrices
                      ? menuUnavailable
                        ? "Reconnect to order"
                        : "Checking prices…"
                      : mayEnterServed && alreadyServed
                        ? "Save order"
                        : "Place Order"}
                </Btn>
                <Btn
                  variant={billReady ? "primary" : undefined}
                  className="h-12 text-[15px]"
                  onClick={() => setBillConfirmOpen(true)}
                  disabled={
                    orderActionBusy || orderBlocked || selectedOrderUnavailable || !billReady
                  }
                  title={billReady ? undefined : "Open a sent order from Orders to bill it."}
                >
                  Bill {formatMoney(total)}
                </Btn>
              </div>
            </div>
          </aside>
        </div>
        <nav className="seramet-pos-mobile-switch lg:hidden" aria-label="POS workspace">
          <button
            type="button"
            aria-controls="seramet-pos-menu"
            aria-pressed={mobileWorkspace === "menu"}
            onClick={() => {
              setMobileWorkspace("menu");
              window.scrollTo(0, 0);
            }}
            className={cn(
              "min-h-12 flex-1 rounded-lg px-3 text-sm font-semibold",
              mobileWorkspace === "menu"
                ? "bg-primary text-primary-foreground"
                : "bg-secondary text-foreground",
            )}
          >
            Menu
          </button>
          <button
            type="button"
            aria-controls="seramet-pos-order"
            aria-pressed={mobileWorkspace === "order"}
            onClick={() => {
              setMobileWorkspace("order");
              window.scrollTo(0, 0);
            }}
            className={cn(
              "min-h-12 flex-1 rounded-lg px-3 text-sm font-semibold",
              mobileWorkspace === "order"
                ? "bg-primary text-primary-foreground"
                : "bg-secondary text-foreground",
            )}
          >
            Order · {items.reduce((count, item) => count + item.qty, 0)} · {formatMoney(total)}
          </button>
        </nav>
        <OrderIsland notice={orderIsland} onDismiss={dismissOrderIsland} />
        <VoidOrderDialog
          key={posVoidTarget?.id ?? "closed"}
          target={posVoidTarget}
          itemsOnly
          onClose={() => setPosVoidTarget(null)}
          onVoid={async (lineIds, reason) => {
            if (
              !posVoidTarget ||
              !activeOrder ||
              !mayVoidSentItems ||
              orderActionRef.current ||
              posVoidTarget.id !== activeOrder.id ||
              posVoidTarget.scope !== `${activeTenantId}:${branchId}` ||
              posVoidTarget.revision !== transactionRevision ||
              !lineIds?.length ||
              lineIds.some((id) => !posVoidTarget.lines.some((line) => line.id === id))
            )
              throw new Error("Order changed or is unavailable. Reopen it before removing items.");
            const baseline = orderBaseline.current;
            if (!baseline || (await digestOrder(activeOrder)) !== baseline.digest)
              throw new Error("Order changed. Reopen it before removing items.");
            orderActionRef.current = true;
            setOrderActionBusy(true);
            try {
              const result = await mutateBackendTransaction(
                "voidOrder",
                { orderId: activeOrder.id, lineIds, reason },
                undefined,
                undefined,
                posVoidTarget.revision,
              );
              if (!result || "offline" in result)
                throw new Error("Removal not confirmed. Check the saved order before retrying.");
              const saved = result.state.orders.find((order) => order.id === activeOrder.id);
              if (!saved) throw new Error("Check the saved order before continuing.");
              // Items added on this till but not yet sent stay in the cart.
              const unsent = Object.fromEntries(
                Object.entries(lines)
                  .map(([id, qty]) => [id, qty - (sentQuantities[id] ?? 0)] as const)
                  .filter(([, extra]) => extra > 0),
              );
              if (saved.status === "CANCELLED") {
                clearCurrentOrder(
                  `${saved.id} cancelled: its last item was removed. The kitchen gets a cancellation ticket.`,
                  "success",
                );
                if (Object.keys(unsent).length) setLines(unsent);
                return;
              }
              const kept = saved.lines.reduce<Record<string, number>>((quantities, line) => {
                if (line.productId && line.productionStatus !== "CANCELLED")
                  quantities[line.productId] = (quantities[line.productId] ?? 0) + line.quantity;
                return quantities;
              }, {});
              for (const [id, extra] of Object.entries(unsent)) kept[id] = (kept[id] ?? 0) + extra;
              setLines(kept);
              orderBaseline.current = {
                revision: result.revision ?? transactionRevision,
                digest: await digestOrder(saved),
              };
              setBaselineEpoch((value) => value + 1);
              showOrderIsland("success", "Removal recorded · check kitchen cancellation", false);
            } finally {
              orderActionRef.current = false;
              setOrderActionBusy(false);
            }
          }}
        />
        <Dialog open={tablePickerOpen} onOpenChange={setTablePickerOpen}>
          <DialogContent className="max-w-[920px] border-border bg-card">
            <DialogHeader>
              <DialogTitle>Select table</DialogTitle>
              <DialogDescription>
                Pick a free table, or a busy one to open its order.
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_260px]">
              <div>
                <div className="mb-3 flex flex-wrap gap-3 text-[12px] text-muted-foreground">
                  {Object.keys(tableStateStyle).map((state) => (
                    <span key={state} className="inline-flex items-center gap-1.5">
                      <span className={cn("h-3 w-3 rounded border", tableStateStyle[state])} />{" "}
                      {state}
                    </span>
                  ))}
                </div>
                {floorTables.length === 0 && (
                  <div className="rounded-xl border border-dashed border-border p-6 text-sm">
                    <p className="font-semibold">No tables are set up for this branch yet.</p>
                    <div className="mt-4 flex flex-wrap items-center gap-2">
                      <AddTableDialog
                        branchLabel={branchLabel}
                        existingCount={0}
                        areas={branchServiceAreas.map((area) => ({ id: area.id, name: area.name }))}
                        onCreated={() => undefined}
                      />
                      <Link to="/tables" className="text-[13px] font-semibold underline">
                        Manage tables and dining areas
                      </Link>
                    </div>
                  </div>
                )}
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                  {floorTables.map((table) => (
                    <button
                      key={table.no}
                      type="button"
                      disabled={table.state === "Unavailable"}
                      onClick={() => selectOrOpenTable(table)}
                      className={cn(
                        "rounded-xl border p-3 text-left transition-transform hover:-translate-y-0.5 disabled:cursor-not-allowed",
                        tableStateStyle[table.state],
                      )}
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-[15px] font-extrabold">Table {table.no}</span>
                        <span className="text-[11px] text-muted-foreground">
                          {table.seats} seats
                        </span>
                      </div>
                      <div className="mt-2">
                        <Status>{table.state}</Status>
                        <ServiceTimer
                          openedAt={
                            transactionState.orders.find((order) => order.id === table.orderId)
                              ?.createdAt
                          }
                        />
                      </div>
                      <div className="mt-2.5 space-y-1 text-[12px] text-muted-foreground">
                        <div className="flex justify-between">
                          <span>Area</span>
                          <span className="font-semibold text-foreground">{table.area}</span>
                        </div>
                        <div className="flex justify-between">
                          <span>Guests</span>
                          <span className="num font-semibold text-foreground">
                            {table.guests ?? 0}
                          </span>
                        </div>
                        {table.orderId && (
                          <div className="flex justify-between gap-2">
                            <span>Order</span>
                            <span className="num truncate font-semibold text-foreground">
                              {table.orderId}
                            </span>
                          </div>
                        )}
                        {table.orderStatus && (
                          <div className="flex justify-between gap-2">
                            <span>Status</span>
                            <span className="font-semibold text-foreground">
                              {plainStatus(table.orderStatus)}
                            </span>
                          </div>
                        )}
                        {table.amount !== undefined && (
                          <div className="flex justify-between">
                            <span>Open value</span>
                            <span className="num font-semibold text-foreground">
                              {formatMoney(table.amount)}
                            </span>
                          </div>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
              <aside className="rounded-xl border border-border bg-secondary/40 p-4">
                <div className="text-[13px] font-bold">Order summary</div>
                <dl className="mt-3 space-y-2 text-[12px]">
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">Items</dt>
                    <dd className="num font-semibold">
                      {items.reduce((sum, item) => sum + item.qty, 0)}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">Subtotal</dt>
                    <dd className="num font-semibold">{formatMoney(subtotal)}</dd>
                  </div>
                  {deliveryAmountMinor > 0 && (
                    <div className="flex justify-between">
                      <dt>Delivery</dt>
                      <dd className="num font-semibold">
                        {formatMoney(majorFromMinor(deliveryAmountMinor, tenant.defaultCurrency))}
                      </dd>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">{taxLabel}</dt>
                    <dd className="num font-semibold">{formatMoney(tax)}</dd>
                  </div>
                  <div className="flex justify-between border-t border-border pt-2">
                    <dt className="font-semibold">Total</dt>
                    <dd className="num font-bold">{formatMoney(total)}</dd>
                  </div>
                </dl>
              </aside>
            </div>
          </DialogContent>
        </Dialog>

        <Dialog open={billConfirmOpen} onOpenChange={setBillConfirmOpen}>
          <DialogContent className="max-w-[440px] border-border bg-card">
            <DialogHeader>
              <DialogTitle>Bill {currentOrderNumber}</DialogTitle>
              <DialogDescription>{orderContextLabel}</DialogDescription>
            </DialogHeader>
            <div className="max-h-64 divide-y divide-border overflow-y-auto rounded-md border border-border">
              {items.map((line) => (
                <div key={line.p.id} className="flex justify-between gap-3 px-3 py-2 text-[13px]">
                  <span className="min-w-0 truncate">
                    {line.qty} x {line.p.name}
                  </span>
                  <span className="num shrink-0">{formatMoney(line.p.price * line.qty)}</span>
                </div>
              ))}
            </div>
            <dl className="space-y-1.5 text-[13px]">
              <div className="flex justify-between text-muted-foreground">
                <dt>Subtotal</dt>
                <dd className="num">{formatMoney(subtotal)}</dd>
              </div>
              {deliveryAmountMinor > 0 && (
                <div className="flex justify-between text-muted-foreground">
                  <dt>Delivery</dt>
                  <dd className="num">
                    {formatMoney(majorFromMinor(deliveryAmountMinor, tenant.defaultCurrency))}
                  </dd>
                </div>
              )}
              <div className="flex justify-between text-muted-foreground">
                <dt>{taxLabel}</dt>
                <dd className="num">{formatMoney(tax)}</dd>
              </div>
              <div className="flex justify-between border-t border-border pt-2 text-[16px] font-bold">
                <dt>Total</dt>
                <dd className="num">{formatMoney(total)}</dd>
              </div>
            </dl>
            <div className="flex justify-end gap-2 border-t border-border pt-4">
              <Btn onClick={() => void moveOrderToInvoice(false)} disabled={orderActionBusy}>
                Don't print bill
              </Btn>
              <Btn
                variant="primary"
                onClick={() => void moveOrderToInvoice(true)}
                disabled={orderActionBusy}
              >
                <Printer className="h-4 w-4" />
                Print bill
              </Btn>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </AppShell>
  );
}

function formatBypassEnd(until: string, locale: string, timeZone: string) {
  return new Intl.DateTimeFormat(locale || undefined, {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  }).format(new Date(until));
}

function PosClock({ locale, timeZone }: { locale: string; timeZone: string }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const update = () => setNow(new Date());
    const timer = window.setInterval(update, 1000);
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return (
    <span aria-label="POS clock" title={`Restaurant time (${timeZone})`} suppressHydrationWarning>
      {formatPosClock(now, locale, timeZone)}
    </span>
  );
}

// Placeholder shown before any action; the notification pill stays hidden until there is news.
const IDLE_PRINT_NOTICE = "Print routing is running in the background.";

/** Shown alone once the kitchen printer or screen has the ticket. */
const ORDER_RECEIVED = "Order received";

const NO_PRINT_ROUTE = "Kitchen dispatch requires a configured printer/KDS route";

/**
 * Printer and routing problems become a few words that link to Printers & Devices.
 * Anything else (a missing delivery address, a required customer, a server rejection)
 * is shown as the cashier's own message, so they know what to fix.
 */
function kitchenFailureReason(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith(NO_PRINT_ROUTE))
    return { text: "No printer set up for this till", printer: true };
  if (message.startsWith("Kitchen routing is unavailable"))
    return { text: "No kitchen route set up", printer: true };
  return {
    text: cashierErrorMessage(error, "The kitchen order could not be sent."),
    printer: false,
  };
}

function cashierErrorMessage(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : fallback;
  if (/open a cash drawer/i.test(message)) {
    return "Open a cash drawer in Payment Control first.";
  }
  if (/changed on another terminal|conflict/i.test(message)) {
    return "This order changed on another till. Open it again.";
  }
  if (/printer|KOT|KDS|routing/i.test(message)) {
    return message;
  }
  if (/reference/i.test(message)) {
    return message;
  }
  return message || fallback;
}
