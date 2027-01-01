import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { useMemo, useRef, useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { DeliveryRiders } from "@/components/app/DeliveryRiders";
import { DeliveryCashDue } from "@/components/app/DeliveryCashDue";
import { EnterpriseTable, type EnterpriseColumn } from "@/components/app/EnterpriseTable";
import { AppShell } from "@/components/app/AppShell";
import { Btn, Panel, Status } from "@/components/app/ui";
import {
  FilterSheet,
  filterFieldClass,
  filterLabelClass,
  PageTabs,
  SideSheet,
  TotalsStrip,
  ViewChips,
} from "@/components/app/page-parts";
import {
  cashDueRemaining,
  custodyObligationForOrder,
  customerCollectedAmount,
  customerPaymentMissing,
  deliveryFundsStatus,
  paidInTheApp,
  resolveDeliveryFulfilment,
  riderHeldAmount,
  riderOutstandingForOrder,
} from "@/delivery/delivery-model";
import {
  deliveryRows,
  deliveryTotals,
  finishedDeliveryStatuses,
  type DeliveryCarrier,
} from "@/delivery/delivery-list";
import { ridersCarryCash } from "@/delivery/delivery-charge";
import { riderOnDuty } from "@/delivery/rider-duty";
import { kitchenScreenMarksReady } from "@/kitchen/kds-availability";
import { ReadyCheckPrompt } from "@/components/app/ReadyCheckPrompt";
import { businessDateForTimestamp } from "@/lib/business-date";
import { formatDateTime, formatMoney } from "@/lib/currency";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import type { TransactionOrder } from "@/lib/transaction-engine";
import { parseMajorAmount, majorFromMinor } from "@/payments/money";
import { MapLink } from "@/components/app/MapLink";
import { appReceiptOf } from "@/integrations/marketplace/app-receipt";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { cn } from "@/lib/utils";
import { orderInDates } from "@/lib/orders-interface";
import { useBusinessToday } from "@/hooks/use-business-today";

type DeliveryTask = {
  id: string;
  orderId: string;
  order: string;
  channel: string;
  customer: string;
  rider: string;
  branch: string;
  value: number;
  feeMinor: number;
  totalMinor: number;
  source: string;
  counted: boolean;
  status: string;
  eta: string;
  receivedAt: string;
  ownDispatch: boolean;
  fulfilment: DeliveryCarrier;
  /** False once rider delivery is switched off for the order's channel. */
  updatable: boolean;
  deliveryState: NonNullable<TransactionOrder["delivery"]>["status"] | "PLATFORM";
  fundsStatus: string;
  riderCollected: number;
  toRemit: number;
  orderRecord: TransactionOrder;
  ridersCarryCash: boolean;
};

type CollectionMethod = "COMPANY_TILL" | "RIDER_CASH" | "RIDER_MPESA";

type CollectionDraft = {
  method: CollectionMethod;
  amount: string;
  reference: string;
  paymentMethodId: string;
};

type DeliveryView = "OWN" | "PLATFORM" | "ALL";
const deliveryTabs = [
  { key: "list", label: "Deliveries" },
  { key: "riders", label: "Riders" },
  { key: "cash", label: "Cash due" },
] as const;
type DeliveryTab = (typeof deliveryTabs)[number]["key"];
/** Active: whatever the date, so nothing under way is hidden. The others follow the dates. */
const deliveryStages = [
  { key: "active", label: "Active" },
  { key: "history", label: "Finished" },
  { key: "all", label: "All" },
] as const;
type DeliveryStage = (typeof deliveryStages)[number]["key"];
// "overview" and "list" are older addresses that may still be bookmarked.
const tabKeys = ["list", "overview", "active", "history", "all", "riders", "cash"] as const;
type DeliveryTabKey = (typeof tabKeys)[number];

export const Route = createFileRoute("/delivery")({
  validateSearch: (search: Record<string, unknown>): { tab?: DeliveryTabKey } =>
    tabKeys.includes(search.tab as DeliveryTabKey) ? { tab: search.tab as DeliveryTabKey } : {},
  head: () => ({
    meta: [
      { title: "Delivery Management - Seramet" },
      {
        name: "description",
        content: "Restaurant-rider and platform delivery operations with rider custody controls.",
      },
      { property: "og:title", content: "Delivery Management - Seramet" },
      {
        property: "og:description",
        content:
          "Track fulfilment ownership, rider assignment, collections and remittance without double-counting sales.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Delivery,
});

const collectionLabels: Record<CollectionMethod, string> = {
  COMPANY_TILL: "Paid to the restaurant",
  RIDER_CASH: "Cash collected by rider",
  RIDER_MPESA: "Customer paid rider M-Pesa",
};

function deliveryEta(order: TransactionOrder, status: string) {
  const ageMinutes = Math.max(
    0,
    Math.round((Date.now() - new Date(order.createdAt).getTime()) / 60000),
  );
  if (finishedDeliveryStatuses.includes(status)) return "Completed";
  if (order.delivery?.status === "OUT_FOR_DELIVERY") return `${ageMinutes} min since intake`;
  if (order.status === "READY" || order.status === "SERVED")
    return `Ready · ${ageMinutes} min since intake`;
  return `${ageMinutes} min in queue`;
}

/** Cooked and waiting for somebody to take it: these come first. */
function needsRider(row: DeliveryTask) {
  return (
    row.ownDispatch &&
    row.updatable &&
    row.status === "Ready for pickup" &&
    row.rider === "Unassigned"
  );
}

function Delivery() {
  const { activeTenantId, branchId, currentUser } = useAppContext();
  return <DeliveryWorkspace key={`${activeTenantId}:${branchId}:${currentUser.id}`} />;
}

function DeliveryWorkspace() {
  const {
    activeTenantId,
    branchId,
    branchRecords,
    timeZone,
    isAllBranches,
    matchesBranch,
    hasPermission,
    currentUser,
  } = useAppContext();
  const navigate = useNavigate();
  const engine = useTransactionEngine();
  const { state, loading, mutate, backendStatus } = engine;
  const actionLock = useRef(false);
  const [busy, setBusy] = useState(false);
  const { tab: requestedTab } = Route.useSearch();
  const canDispatch = hasPermission(permissions.deliveryDispatch);
  const canManageRiders = hasPermission(permissions.ridersManage);
  const visibleTabs = deliveryTabs.filter((item) =>
    item.key === "riders" ? canManageRiders || canDispatch : canDispatch,
  );
  const currentTab = (visibleTabs.find((item) => item.key === requestedTab) ?? visibleTabs[0])?.key;
  const stage: DeliveryStage =
    requestedTab === "history" || requestedTab === "all"
      ? requestedTab
      : requestedTab === "list"
        ? "all"
        : "active";
  const [focusedOrder, setFocusedOrder] = useState("");
  const [riderFilter, setRiderFilter] = useState<{ name: string; branch: string } | null>(null);
  // Totals and finished deliveries open on today and follow the business day until dates are
  // picked.
  const [listDates, setListDates] = useState<{ from: string; to: string } | null>(null);
  const [listSource, setListSource] = useState("");
  const [listStatus, setListStatus] = useState("");
  const zoneFor = (order: TransactionOrder) =>
    branchRecords.find((item) => item.id === order.branchId)?.timezone ?? timeZone;
  // The date filter uses the branch's business day, like the POS and day close: an order at
  // 3:30 AM before a 4:00 AM cutoff belongs to the previous day.
  const businessToday = useBusinessToday(
    branchRecords.find((item) => item.id === branchId)?.metadata["businessDayCutoffMinutes"],
    timeZone,
  );
  const cutoffFor = (order: TransactionOrder) =>
    branchCutoffMinutes(branchRecords.find((item) => item.id === order.branchId));
  const goTo = (tab: DeliveryTab | DeliveryStage) => {
    setFocusedOrder("");
    setRiderFilter(null);
    void navigate({ to: "/delivery", search: tab === "list" ? {} : { tab } });
  };
  const scope = `${activeTenantId}:${branchId}:${currentUser.id}`;
  const [selectedRiders, setSelectedRiders] = useState<Record<string, string>>({});
  const [collectionDrafts, setCollectionDrafts] = useState<Record<string, CollectionDraft>>({});
  const [view, setView] = useState<DeliveryView>("ALL");
  const [notice, setNotice] = useState("");
  const repository = getConfigurationRepository();
  const tenant = repository.getTenant(activeTenantId);
  const canCollect = hasPermission(permissions.paymentsCollect);
  const companyPaymentMethods = repository
    .listPaymentMethods(activeTenantId, false)
    .filter(
      (method) =>
        method.enabled &&
        ["CASH", "DIGITAL_WALLET", "CARD", "BANK_TRANSFER"].includes(method.category),
    );
  const paidInCash = (paymentMethodId: string) =>
    companyPaymentMethods.find((method) => method.id === paymentMethodId)?.category === "CASH";
  const defaultCompanyPaymentMethodId = companyPaymentMethods[0]?.id ?? "";
  const channels = repository.listOrderChannels(activeTenantId, false);

  const availableRiders = useMemo(
    () =>
      state.employees.filter((employee) => {
        if (!employee.active || employee.role !== "Rider") return false;
        if (!matchesBranch(employee.branchId ?? employee.branch)) return false;
        const today = businessDateForTimestamp(
          new Date(),
          branchRecords.find((item) => item.id === employee.branchId)?.timezone ?? timeZone,
        );
        return riderOnDuty({ attendanceRecords: state.attendanceRecords }, employee.id, today);
      }),
    [matchesBranch, state.attendanceRecords, state.employees, branchRecords, timeZone],
  );

  const scopedRows: DeliveryTask[] = deliveryRows(
    state.orders.filter((order) => matchesBranch(order.branchId ?? order.branch)),
    channels,
    tenant.defaultCurrency,
  ).map((row) => {
    const { order, channel, source, carrier, status } = row;
    const ownDispatch = carrier === "OWN_DELIVERY";
    return {
      id: order.id,
      orderId: order.id,
      order: order.id,
      channel: source,
      source,
      customer: order.customer,
      rider: row.rider,
      branch: order.branch,
      value: order.total,
      totalMinor: row.totalMinor,
      feeMinor: row.feeMinor,
      counted: row.counted,
      status,
      eta: deliveryEta(order, status),
      receivedAt: order.createdAt,
      ownDispatch,
      fulfilment: carrier,
      updatable: resolveDeliveryFulfilment(order, channel) === "OWN_DELIVERY",
      deliveryState: ownDispatch ? (order.delivery?.status ?? "UNASSIGNED") : "PLATFORM",
      fundsStatus:
        ownDispatch || custodyObligationForOrder(state, order)
          ? deliveryFundsStatus(state, order)
          : "Platform managed",
      riderCollected: ownDispatch ? riderHeldAmount(state, order) : 0,
      toRemit: ownDispatch ? riderOutstandingForOrder(state, order) : 0,
      orderRecord: order,
      ridersCarryCash: ownDispatch && ridersCarryCash(channel),
    };
  });

  const active = scopedRows.filter((row) => !finishedDeliveryStatuses.includes(row.status));
  const ownRows = scopedRows.filter((row) => row.ownDispatch);
  const platformRows = scopedRows.filter((row) => !row.ownDispatch);
  const channelRows = view === "OWN" ? ownRows : view === "PLATFORM" ? platformRows : scopedRows;
  const isList = currentTab === "list";
  const range = listDates ?? { from: businessToday, to: businessToday };
  const inRange = (row: DeliveryTask) =>
    orderInDates(row.orderRecord, listDates, zoneFor(row.orderRecord), cutoffFor(row.orderRecord));
  const narrowedRows = channelRows
    .filter(
      (row) =>
        !riderFilter || (row.rider === riderFilter.name && row.branch === riderFilter.branch),
    )
    .filter((row) => !listSource || row.source === listSource)
    .filter((row) => !listStatus || row.status === listStatus);
  const periodRows = narrowedRows.filter(inRange);
  const visibleRows = (stage === "active" && !listDates ? narrowedRows : periodRows)
    .filter((row) => stage === "all" || active.includes(row) === (stage === "active"))
    .sort((a, b) => Number(needsRider(b)) - Number(needsRider(a)));
  // The totals cover the chosen dates, whichever of the views is open.
  const listTotals = deliveryTotals(isList ? periodRows : []);
  const filtersInUse =
    [listDates, listSource, listStatus].filter(Boolean).length + (view === "ALL" ? 0 : 1);
  const minor = (amount: number) =>
    formatMoney(majorFromMinor(amount, tenant.defaultCurrency), tenant.defaultCurrency);
  const listOptions = (values: string[], chosen: string) =>
    [...new Set([...values, chosen])].filter(Boolean).sort();
  const clearFilters = () => {
    setListDates(null);
    setListSource("");
    setListStatus("");
    setView("ALL");
  };
  const focused = scopedRows.find((row) => row.orderId === focusedOrder);
  const mayMutate = (row: DeliveryTask) =>
    !isAllBranches &&
    row.orderRecord.branchId === branchId &&
    row.updatable &&
    backendStatus === "synced" &&
    !actionLock.current;
  // Only a kitchen screen can mark an order ready. Without one, the rider taking the order
  // counts as ready (KI-495-READY-WITHOUT-SCREEN).
  const hasKitchenScreen = (row: DeliveryTask) =>
    kitchenScreenMarksReady(
      branchRecords.find((item) => item.id === row.orderRecord.branchId)?.metadata,
    );
  const waitsForKitchen = (row: DeliveryTask) =>
    row.status !== "Ready for pickup" && hasKitchenScreen(row);
  // Why the next delivery step can't be taken yet, so a greyed-out button never goes unexplained.
  const nextStepBlocker = (row: DeliveryTask, unassignedIsNext = false) => {
    if (!row.updatable)
      return `Rider delivery is switched off for ${row.source}, so this delivery can't be updated here.`;
    if (isAllBranches) return "Switch to this delivery's branch to update it.";
    if (row.orderRecord.branchId !== branchId)
      return "Switch to this delivery's branch to update it.";
    if (backendStatus !== "synced")
      return "Waiting for this till to reconnect before delivery updates.";
    if (["UNASSIGNED", "ASSIGNED"].includes(row.deliveryState) && row.riderCollected === 0) {
      if (!availableRiders.some((rider) => rider.branch === row.branch))
        return "No rider is on duty, so no rider can be assigned. Open Riders and mark one as on duty.";
    }
    if (row.rider === "Unassigned") return unassignedIsNext ? "" : "Assign a rider first.";
    if (row.deliveryState === "ASSIGNED" && waitsForKitchen(row))
      return "The kitchen hasn't marked this order ready yet, so it can't be picked up.";
    return "";
  };
  const assign = async (row: DeliveryTask, riderOverride?: string) => {
    if (
      !canDispatch ||
      !mayMutate(row) ||
      !row.ownDispatch ||
      !active.includes(row) ||
      !["UNASSIGNED", "ASSIGNED"].includes(row.deliveryState) ||
      row.riderCollected > 0
    )
      return;
    const rider =
      riderOverride ??
      selectedRiders[row.orderId] ??
      availableRiders.find((item) => item.branch === row.branch)?.name;
    if (!rider) {
      setNotice("No rider is on duty. Open Riders and mark one as on duty.");
      return;
    }
    if (!availableRiders.some((item) => item.name === rider && item.branch === row.branch)) {
      setNotice("Choose a rider.");
      return;
    }
    actionLock.current = true;
    setBusy(true);
    try {
      const result = await mutate("assignDeliveryRider", { orderId: row.orderId, rider });
      if (
        !result?.state?.orders.some(
          (order) => order.id === row.orderId && order.delivery?.rider === rider,
        )
      )
        throw new Error("Rider assignment was not confirmed.");
      setNotice(`${rider} assigned to ${row.orderId}.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Rider assignment failed.");
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  };

  const move = async (
    row: DeliveryTask,
    status: NonNullable<TransactionOrder["delivery"]>["status"],
  ) => {
    if (!canDispatch || !mayMutate(row) || !row.ownDispatch || !active.includes(row)) return;
    actionLock.current = true;
    setBusy(true);
    try {
      const result = await mutate("setDeliveryStatus", { orderId: row.orderId, status });
      if (
        !result?.state?.orders.some(
          (order) => order.id === row.orderId && order.delivery?.status === status,
        )
      )
        throw new Error("Delivery update was not confirmed.");
      const collectionMissing =
        status === "DELIVERED" && customerPaymentMissing(state, row.orderRecord);
      const markedReady = row.deliveryState === "ASSIGNED" && row.status !== "Ready for pickup";
      setNotice(
        collectionMissing
          ? `${row.orderId} delivered. Now record how the customer paid.`
          : markedReady
            ? `${row.orderId} marked ready and ${status === "PICKED_UP" ? "picked up" : "out for delivery"}.`
            : `${row.orderId} updated to ${status.replaceAll("_", " ").toLowerCase()}.`,
      );
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Delivery status update failed.");
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  };

  const draftFor = (row: DeliveryTask): CollectionDraft =>
    collectionDrafts[row.orderId] ?? {
      method: "COMPANY_TILL",
      amount: String(cashDueRemaining(state, row.orderRecord)),
      reference: "",
      paymentMethodId: defaultCompanyPaymentMethodId,
    };

  const updateDraft = (orderId: string, patch: Partial<CollectionDraft>) => {
    setCollectionDrafts((current) => ({
      ...current,
      [orderId]: {
        ...(current[orderId] ?? {
          method: "COMPANY_TILL",
          amount: "",
          reference: "",
          paymentMethodId: defaultCompanyPaymentMethodId,
        }),
        ...patch,
      },
    }));
  };

  const recordCollection = async (row: DeliveryTask) => {
    if (!canDispatch || !canCollect || !mayMutate(row)) {
      setNotice("You can't record customer payments.");
      return;
    }
    const obligation = custodyObligationForOrder(state, row.orderRecord);
    if (!obligation || ["CANCELLED", "DISPUTED", "REMITTED"].includes(obligation.status)) {
      setNotice("Nothing is due on this order.");
      return;
    }
    const draft = draftFor(row);
    const amount = Number(draft.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      setNotice("Enter the customer amount being recorded.");
      return;
    }
    if (amount > cashDueRemaining(state, row.orderRecord)) {
      setNotice(
        `Only ${formatMoney(cashDueRemaining(state, row.orderRecord))} remains to be collected.`,
      );
      return;
    }
    let amountMinor: number;
    try {
      amountMinor = parseMajorAmount(amount, obligation.currency);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Enter a valid collection amount.");
      return;
    }

    const reference = draft.reference.trim().toUpperCase();
    const cashAtCounter = draft.method === "COMPANY_TILL" && paidInCash(draft.paymentMethodId);
    if (draft.method !== "RIDER_CASH" && !cashAtCounter && !reference) {
      setNotice("Enter the payment reference (not needed for cash).");
      return;
    }
    if (draft.method === "COMPANY_TILL" && !draft.paymentMethodId) {
      setNotice("Choose the till or bank the customer paid into.");
      return;
    }
    if (draft.method !== "COMPANY_TILL" && row.rider === "Unassigned") {
      setNotice("Assign a rider first.");
      return;
    }

    actionLock.current = true;
    setBusy(true);
    try {
      const result =
        draft.method === "COMPANY_TILL"
          ? await mutate("recordDirectCompanyCollection", {
              input: {
                obligationId: obligation.id,
                amountMinor,
                paymentMethodId: draft.paymentMethodId,
                ...(reference ? { reference } : {}),
              },
            })
          : await mutate("recordRiderCollection", {
              input: {
                obligationId: obligation.id,
                amountMinor,
                tender: draft.method === "RIDER_CASH" ? "CASH" : "MOBILE_MONEY",
                ...(reference ? { reference } : {}),
              },
            });
      const confirmed = result?.state?.paymentOperations?.custodyObligations.find(
        (item) => item.id === obligation.id,
      );
      if (
        !confirmed ||
        confirmed.collectedMinor !== obligation.collectedMinor + amountMinor ||
        (result && "offline" in result && result.offline)
      ) {
        throw new Error("Collection not confirmed. Verify the recorded payment before retrying.");
      }
      setCollectionDrafts((current) => {
        const next = { ...current };
        delete next[row.orderId];
        return next;
      });
      setNotice(
        draft.method === "COMPANY_TILL"
          ? `${formatMoney(amount)} received at the restaurant for ${row.orderId}.`
          : `${formatMoney(amount)} recorded in ${row.rider}'s custody for ${row.orderId}.`,
      );
    } catch (error) {
      setNotice(
        error instanceof Error ? error.message : "Customer collection could not be recorded.",
      );
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  };

  const collectionForm = (row: DeliveryTask, draft: CollectionDraft) => (
    <div className="flex flex-wrap items-end gap-2">
      <label className="grid gap-1 font-semibold text-muted-foreground">
        Customer paid via
        <select
          value={draft.method}
          onChange={(event) =>
            updateDraft(row.orderId, {
              method: event.target.value as CollectionMethod,
            })
          }
          className="h-9 rounded-md border border-border bg-card px-2 text-foreground"
        >
          {Object.entries(collectionLabels)
            .filter(([method]) => method === "COMPANY_TILL" || row.ridersCarryCash)
            .map(([method, label]) => (
              <option key={method} value={method}>
                {label}
              </option>
            ))}
        </select>
      </label>
      {draft.method === "COMPANY_TILL" && (
        <label className="grid gap-1 font-semibold text-muted-foreground">
          How it was paid
          <select
            value={draft.paymentMethodId}
            onChange={(event) => updateDraft(row.orderId, { paymentMethodId: event.target.value })}
            className="h-9 min-w-44 rounded-md border border-border bg-card px-2 text-foreground"
          >
            <option value="">Choose configured method</option>
            {companyPaymentMethods.map((method) => (
              <option key={method.id} value={method.id}>
                {method.displayName}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="grid gap-1 font-semibold text-muted-foreground">
        Amount
        <input
          inputMode="decimal"
          value={draft.amount}
          onChange={(event) => updateDraft(row.orderId, { amount: event.target.value })}
          className="h-9 w-32 rounded-md border border-border bg-card px-2 text-foreground"
        />
      </label>
      <label className="grid min-w-52 flex-1 gap-1 font-semibold text-muted-foreground">
        Reference
        <input
          value={draft.reference}
          onChange={(event) => updateDraft(row.orderId, { reference: event.target.value })}
          placeholder={
            draft.method === "RIDER_CASH" ||
            (draft.method === "COMPANY_TILL" && paidInCash(draft.paymentMethodId))
              ? "Optional note"
              : "Required transaction reference"
          }
          className="h-9 rounded-md border border-border bg-card px-2 text-foreground"
        />
      </label>
      <Btn
        variant="primary"
        onClick={() => void recordCollection(row)}
        disabled={
          busy ||
          isAllBranches ||
          row.orderRecord.branchId !== branchId ||
          backendStatus !== "synced" ||
          !canCollect ||
          (draft.method !== "COMPANY_TILL" && row.rider === "Unassigned") ||
          (draft.method === "COMPANY_TILL" && !draft.paymentMethodId)
        }
      >
        Record collection
      </Btn>
    </div>
  );

  const lockedRow = (row: DeliveryTask) =>
    busy ||
    !row.updatable ||
    isAllBranches ||
    row.orderRecord.branchId !== branchId ||
    backendStatus !== "synced";
  /** The one thing to do next, when it can be done now; a blocked step is explained in View. */
  const nextStepButton = (row: DeliveryTask) => {
    if (!canDispatch || !row.ownDispatch || !active.includes(row) || nextStepBlocker(row, true))
      return null;
    if (row.rider === "Unassigned")
      return (
        <Btn variant="primary" disabled={busy} onClick={() => setFocusedOrder(row.orderId)}>
          Assign rider
        </Btn>
      );
    const step = (
      {
        ASSIGNED: ["Picked up", "PICKED_UP"],
        PICKED_UP: ["Out for delivery", "OUT_FOR_DELIVERY"],
        OUT_FOR_DELIVERY: ["Mark delivered", "DELIVERED"],
      } as const
    )[row.deliveryState as "ASSIGNED" | "PICKED_UP" | "OUT_FOR_DELIVERY"];
    return step ? (
      <Btn variant="primary" disabled={lockedRow(row)} onClick={() => void move(row, step[1])}>
        {step[0]}
      </Btn>
    ) : null;
  };
  const statusOf = (row: DeliveryTask) =>
    row.status === "Ready for pickup" && row.deliveryState === "ASSIGNED" ? "Assigned" : row.status;

  const columns: EnterpriseColumn<DeliveryTask>[] = [
    { key: "order", label: "Order", sortable: true },
    { key: "channel", label: "Source", sortable: true },
    {
      key: "customer",
      label: "Customer / destination",
      sortable: true,
      render: (row) => (
        <div>
          <div>{row.customer}</div>
          <div className="text-xs text-muted-foreground">{row.orderRecord.delivery?.address}</div>
        </div>
      ),
    },
    { key: "rider", label: "Rider", sortable: true },
    { key: "branch", label: "Branch", sortable: true, hidden: true },
    {
      key: "value",
      label: "Order total",
      align: "right",
      sortable: true,
      render: (row) => <span className="num font-semibold">{formatMoney(row.value)}</span>,
    },
    {
      key: "fundsStatus",
      label: "Funds",
      render: (row) => <Status>{row.fundsStatus}</Status>,
    },
    {
      key: "feeMinor",
      label: "Delivery fee",
      align: "right",
      sortable: true,
      render: (row) => <span className="num">{minor(row.feeMinor)}</span>,
    },
    { key: "eta", label: "Waiting", hidden: true },
    {
      key: "receivedAt",
      label: "Time",
      render: (row) =>
        formatDateTime(row.orderRecord.createdAt, undefined, undefined, zoneFor(row.orderRecord)),
    },
    {
      key: "status",
      label: "Status",
      render: (row) => <Status>{statusOf(row)}</Status>,
    },
    {
      key: "orderId",
      label: "Action",
      render: (row) => (
        <div className="flex flex-wrap gap-1.5">
          {nextStepButton(row)}
          <Btn onClick={() => setFocusedOrder(row.orderId)}>View</Btn>
        </div>
      ),
    },
  ];

  const renderDetails = (row: DeliveryTask) => {
    const draft = draftFor(row);
    if (!row.ownDispatch) {
      return (
        <div className="grid gap-3 text-[12px]">
          <div className="text-muted-foreground">
            {row.channel} controls the courier. Seramet tracks restaurant preparation and handoff,
            but this order does not count towards your riders' workload.
          </div>
          {cashDueRemaining(state, row.orderRecord) > 0 && collectionForm(row, draft)}
        </div>
      );
    }

    const recorded = customerCollectedAmount(state, row.orderRecord);
    const appReceipt = appReceiptOf(row.orderRecord);
    return (
      <div className="grid gap-3 text-[12px]">
        <dl className="grid grid-cols-2 gap-2">
          {(
            [
              ["Customer", row.orderRecord.delivery?.recipientName],
              ["Phone", row.orderRecord.delivery?.phone],
              ["Phone code", row.orderRecord.delivery?.phoneCode],
              ["Delivery address", row.orderRecord.delivery?.address],
              ["Door / unit", row.orderRecord.delivery?.doorNumber],
              [
                "Instructions",
                [appReceipt?.handover, appReceipt?.instructions].filter(Boolean).join(" · "),
              ],
              [
                "Deliver by",
                appReceipt?.deliverBy &&
                  new Date(appReceipt.deliverBy).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                    timeZone,
                  }),
              ],
            ] as const
          )
            .filter(([, value]) => value?.trim())
            .map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="break-words font-semibold">{value}</dd>
              </div>
            ))}
          <div>
            <dt className="text-muted-foreground">Delivery fee</dt>
            <dd className="num font-semibold">
              {formatMoney(
                majorFromMinor(
                  row.orderRecord.delivery?.charge?.amountMinor ?? 0,
                  tenant.defaultCurrency,
                ),
              )}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Fee recipient</dt>
            <dd>
              {row.orderRecord.delivery?.charge?.beneficiary === "RIDER" ? row.rider : "Business"}
            </dd>
          </div>
        </dl>
        {appReceipt?.mapUrl && <MapLink url={appReceipt.mapUrl} />}
        {active.includes(row) && canDispatch && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Rider"
                value={selectedRiders[row.orderId] ?? (row.rider === "Unassigned" ? "" : row.rider)}
                onChange={(event) =>
                  setSelectedRiders((current) => ({
                    ...current,
                    [row.orderId]: event.target.value,
                  }))
                }
                className="h-9 rounded-md border border-border bg-card px-2 text-[12px]"
              >
                <option value="">Select rider</option>
                {availableRiders
                  .filter((rider) => rider.branch === row.branch)
                  .map((rider) => (
                    <option key={rider.id} value={rider.name}>
                      {rider.name}
                    </option>
                  ))}
              </select>
              <Btn
                onClick={() => void assign(row)}
                disabled={
                  busy ||
                  !row.updatable ||
                  isAllBranches ||
                  row.orderRecord.branchId !== branchId ||
                  backendStatus !== "synced" ||
                  !["UNASSIGNED", "ASSIGNED"].includes(row.deliveryState) ||
                  row.riderCollected > 0 ||
                  !availableRiders.some((rider) => rider.branch === row.branch)
                }
              >
                {row.rider === "Unassigned" ? "Assign rider" : "Reassign"}
              </Btn>
              <Btn
                onClick={() => void move(row, "PICKED_UP")}
                disabled={
                  busy ||
                  !row.updatable ||
                  isAllBranches ||
                  row.orderRecord.branchId !== branchId ||
                  backendStatus !== "synced" ||
                  row.rider === "Unassigned" ||
                  row.deliveryState !== "ASSIGNED" ||
                  waitsForKitchen(row)
                }
              >
                Picked up
              </Btn>
              <Btn
                onClick={() => void move(row, "OUT_FOR_DELIVERY")}
                disabled={
                  busy ||
                  !row.updatable ||
                  isAllBranches ||
                  row.orderRecord.branchId !== branchId ||
                  backendStatus !== "synced" ||
                  !(
                    row.deliveryState === "PICKED_UP" ||
                    (row.deliveryState === "ASSIGNED" &&
                      row.rider !== "Unassigned" &&
                      !waitsForKitchen(row))
                  )
                }
              >
                Out for delivery
              </Btn>
              <Btn
                variant="primary"
                onClick={() => void move(row, "DELIVERED")}
                disabled={
                  busy ||
                  !row.updatable ||
                  isAllBranches ||
                  row.orderRecord.branchId !== branchId ||
                  backendStatus !== "synced" ||
                  row.deliveryState !== "OUT_FOR_DELIVERY"
                }
              >
                Delivered
              </Btn>
            </div>
            {nextStepBlocker(row) && (
              <p className="text-[12px] text-warning" role="status">
                {nextStepBlocker(row)}
              </p>
            )}
            {!nextStepBlocker(row) &&
              row.deliveryState === "ASSIGNED" &&
              row.status !== "Ready for pickup" && (
                <p className="text-[12px] text-muted-foreground">
                  No kitchen screen here, so sending it out marks it ready.
                </p>
              )}
          </div>
        )}

        <div className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-secondary/30 p-3">
          <div>
            <div className="text-[10px] font-semibold uppercase text-muted-foreground">
              Customer recorded
            </div>
            <div className="num mt-1 font-bold">{formatMoney(recorded)}</div>
          </div>
          <div>
            <div className="text-[10px] font-semibold uppercase text-muted-foreground">
              Rider collected
            </div>
            <div className="num mt-1 font-bold">{formatMoney(row.riderCollected)}</div>
          </div>
          <div>
            <div className="text-[10px] font-semibold uppercase text-muted-foreground">
              To remit
            </div>
            <div className="num mt-1 font-bold">{formatMoney(row.toRemit)}</div>
          </div>
          <div>
            <div className="text-[10px] font-semibold uppercase text-muted-foreground">
              Funds status
            </div>
            <div className="mt-1 font-bold">{row.fundsStatus}</div>
          </div>
        </div>

        {cashDueRemaining(state, row.orderRecord) > 0 && collectionForm(row, draft)}
        {paidInTheApp(state, row.orderRecord) ? (
          <p className="text-muted-foreground">Paid in the app. Nothing to collect.</p>
        ) : (
          <>
            {!custodyObligationForOrder(state, row.orderRecord) &&
              row.orderRecord.paymentStatus !== "PAID" && (
                <p className="text-warning">
                  The payment isn&apos;t confirmed yet. Check the invoice.
                </p>
              )}
            <p className="text-muted-foreground">
              {row.ridersCarryCash
                ? "Cash a rider collects shows in Cash due until handed in."
                : "Record what the customer paid and how."}
            </p>
          </>
        )}
      </div>
    );
  };

  const deliveryCard = (row: DeliveryTask) => (
    <article className="grid gap-3 rounded-xl border border-border bg-card p-3.5 shadow-card">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-bold [overflow-wrap:anywhere]">
            {row.orderRecord.delivery?.recipientName?.trim() || row.customer || row.order}
          </h3>
          <p className="mt-0.5 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
            {[row.orderRecord.delivery?.address, row.orderRecord.delivery?.doorNumber]
              .filter((value) => value?.trim())
              .join(", ") || row.source}
          </p>
          <p className="mt-0.5 text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
            {row.order} · {row.rider === "Unassigned" ? "No rider yet" : row.rider}
          </p>
        </div>
        <div className="shrink-0 text-right">
          <div className="num text-[15px] font-bold">{formatMoney(row.value)}</div>
          {row.feeMinor > 0 && (
            <div className="num text-[12px] text-muted-foreground">Fee {minor(row.feeMinor)}</div>
          )}
          <div className="mt-1">
            <Status>{statusOf(row)}</Status>
          </div>
        </div>
      </div>
      <div className="grid grid-flow-col gap-2 [grid-auto-columns:minmax(0,1fr)]">
        {nextStepButton(row)}
        <Btn onClick={() => setFocusedOrder(row.orderId)}>View</Btn>
      </div>
    </article>
  );

  return (
    <AppShell title="Delivery">
      <ReadyCheckPrompt orders={state.orders} mutate={mutate} />
      {notice && (
        <div
          role="status"
          className="mb-4 rounded-md border border-border bg-card px-4 py-3 text-[13px] font-medium"
        >
          {notice}
        </div>
      )}
      {visibleTabs.length > 1 && (
        <PageTabs label="Delivery" tabs={visibleTabs} value={currentTab} onChange={goTo} />
      )}
      {currentTab === "riders" && (
        <DeliveryRiders
          key={scope}
          engine={engine}
          onViewTrips={
            canDispatch
              ? (name, branch) => {
                  goTo("active");
                  setView("OWN");
                  setRiderFilter({ name, branch });
                }
              : undefined
          }
        />
      )}
      {currentTab === "cash" && (
        <DeliveryCashDue
          key={scope}
          engine={engine}
          orders={ownRows.map((row) => row.orderRecord)}
        />
      )}
      {isList && (
        <div className="grid gap-3">
          <TotalsStrip
            loading={loading}
            items={[
              { label: listDates ? "Deliveries" : "Deliveries today", value: listTotals.count },
              { label: "Total with fees", value: minor(listTotals.totalMinor) },
              { label: "Fees", value: minor(listTotals.feeMinor) },
            ]}
          />
          {listTotals.leftOut > 0 && (
            <p className="text-[12px] text-muted-foreground">
              {listTotals.leftOut} held, cancelled or refunded, not counted.
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ViewChips
              label="Which deliveries"
              views={deliveryStages}
              value={stage}
              onChange={goTo}
            />
            <FilterSheet active={filtersInUse} doneLabel="Show deliveries">
              <label className={filterLabelClass}>
                Order from
                <input
                  type="date"
                  value={range.from}
                  onChange={(event) => setListDates({ ...range, from: event.target.value })}
                  className={filterFieldClass}
                />
              </label>
              <label className={filterLabelClass}>
                Order to
                <input
                  type="date"
                  value={range.to}
                  onChange={(event) => setListDates({ ...range, to: event.target.value })}
                  className={filterFieldClass}
                />
              </label>
              <label className={cn(filterLabelClass, "col-span-2")}>
                Delivered by
                <select
                  aria-label="Delivered by"
                  value={view}
                  onChange={(event) => setView(event.target.value as DeliveryView)}
                  className={filterFieldClass}
                >
                  <option value="ALL">Everyone</option>
                  <option value="OWN">Our riders</option>
                  <option value="PLATFORM">Delivery apps</option>
                </select>
              </label>
              {(
                [
                  ["Source", listSource, setListSource, scopedRows.map((row) => row.source)],
                  ["Status", listStatus, setListStatus, scopedRows.map((row) => row.status)],
                ] as const
              ).map(([label, value, change, values]) => (
                <label key={label} className={filterLabelClass}>
                  {label}
                  <select
                    aria-label={label}
                    value={value}
                    onChange={(event) => change(event.target.value)}
                    className={filterFieldClass}
                  >
                    <option value="">All</option>
                    {listOptions(values, value).map((option) => (
                      <option key={option}>{option}</option>
                    ))}
                  </select>
                </label>
              ))}
              {range.from && range.to && range.from > range.to && (
                <p role="alert" className="col-span-2 text-[12px] text-danger">
                  From date must not be after to date.
                </p>
              )}
              <Btn onClick={() => setListDates({ from: "", to: "" })}>All dates</Btn>
              <Btn disabled={!filtersInUse} onClick={clearFilters}>
                Clear filters
              </Btn>
            </FilterSheet>
          </div>
          {(filtersInUse > 0 || riderFilter) && (
            <p role="status" className="text-[12px] text-muted-foreground">
              Showing{" "}
              {[
                riderFilter && `${riderFilter.name}'s trips`,
                view === "OWN" && !riderFilter && "our riders",
                view === "PLATFORM" && "delivery apps",
                listSource,
                listStatus,
                listDates &&
                  (listDates.from || listDates.to
                    ? `${listDates.from || "the start"} to ${listDates.to || "now"}`
                    : "all dates"),
              ]
                .filter(Boolean)
                .join(", ")}
              .{" "}
              <button
                type="button"
                className="font-semibold text-primary underline-offset-2 hover:underline"
                onClick={() => {
                  clearFilters();
                  setRiderFilter(null);
                }}
              >
                Clear filters
              </button>
            </p>
          )}
          {availableRiders.length === 0 && visibleRows.some(needsRider) && (
            <p role="status" className="text-[13px] font-medium text-warning">
              No rider is on duty. Open Riders and mark one as on duty.
            </p>
          )}
          <Panel>
            <EnterpriseTable
              key={stage}
              pageSize={25}
              rows={visibleRows}
              columns={columns}
              exportName={`deliveries-${stage}`}
              mobileCard={deliveryCard}
              emptyText={
                loading === "failed"
                  ? "Couldn't load the deliveries. Check the connection and refresh the page."
                  : loading
                    ? "Loading…"
                    : stage === "active"
                      ? "No deliveries under way."
                      : listDates
                        ? "No deliveries match."
                        : "No deliveries here today."
              }
            />
          </Panel>
        </div>
      )}
      <SideSheet
        open={Boolean(focused) && isList}
        onOpenChange={(open) => {
          if (!open) setFocusedOrder("");
        }}
        title={focused ? `${focused.order} · ${focused.customer}` : "Delivery"}
        {...(focused ? { description: `${focused.source} · ${statusOf(focused)}` } : {})}
      >
        {focused && (
          <div className="grid gap-3">
            {notice && (
              <p role="status" className="text-[13px] font-medium">
                {notice}
              </p>
            )}
            {renderDetails(focused)}
          </div>
        )}
      </SideSheet>
    </AppShell>
  );
}
