import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { useMemo, useRef, useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { DeliveryRiders } from "@/components/app/DeliveryRiders";
import { DeliveryCashDue } from "@/components/app/DeliveryCashDue";
import { EnterpriseTable, type EnterpriseColumn } from "@/components/app/EnterpriseTable";
import { AppShell } from "@/components/app/AppShell";
import { Btn, Metric, Panel, PanelHead, Status } from "@/components/app/ui";
import {
  cashDueRemaining,
  custodyObligationForOrder,
  customerCollectedAmount,
  deliveryFundsStatus,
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
import { formatDateTime, formatMoney } from "@/lib/currency";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import type { TransactionOrder } from "@/lib/transaction-engine";
import { parseMajorAmount, majorFromMinor } from "@/payments/money";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { cn } from "@/lib/utils";
import { orderBusinessDate } from "@/lib/orders-interface";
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
  "Deliveries",
  "Overview",
  "Active Deliveries",
  "Riders",
  "Cash Due",
  "History",
] as const;
type DeliveryTab = (typeof deliveryTabs)[number];
const tabKeys = {
  Deliveries: "list",
  Overview: "overview",
  "Active Deliveries": "active",
  Riders: "riders",
  "Cash Due": "cash",
  History: "history",
} as const;
type DeliveryTabKey = (typeof tabKeys)[DeliveryTab];

export const Route = createFileRoute("/delivery")({
  validateSearch: (search: Record<string, unknown>): { tab?: DeliveryTabKey } =>
    Object.values(tabKeys).includes(search.tab as DeliveryTabKey)
      ? { tab: search.tab as DeliveryTabKey }
      : {},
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

function Delivery() {
  const { activeTenantId, branchId, currentUser } = useAppContext();
  return <DeliveryWorkspace key={`${activeTenantId}:${branchId}:${currentUser.id}`} />;
}

function DeliveryWorkspace() {
  const {
    activeTenantId,
    branchId,
    branch,
    branchRecords,
    timeZone,
    isAllBranches,
    matchesBranch,
    hasPermission,
    currentUser,
  } = useAppContext();
  const navigate = useNavigate();
  const engine = useTransactionEngine();
  const { state, mutate, backendStatus } = engine;
  const actionLock = useRef(false);
  const [busy, setBusy] = useState(false);
  const { tab: requestedTab } = Route.useSearch();
  const canDispatch = hasPermission(permissions.deliveryDispatch);
  const canManageRiders = hasPermission(permissions.ridersManage);
  const visibleTabs = deliveryTabs.filter((item) =>
    item === "Riders" ? canManageRiders || canDispatch : canDispatch,
  );
  const currentTab = visibleTabs.find((item) => tabKeys[item] === requestedTab) ?? visibleTabs[0];
  const [focusedOrder, setFocusedOrder] = useState("");
  const [riderFilter, setRiderFilter] = useState<{ name: string; branch: string } | null>(null);
  const [historyStatus, setHistoryStatus] = useState("All statuses");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  // The Deliveries list opens on today and follows the business day until dates are picked.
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
  const setTab = (item: DeliveryTab, focus = "") => {
    setFocusedOrder(focus);
    setRiderFilter(null);
    void navigate({ to: "/delivery", search: item === "Deliveries" ? {} : { tab: tabKeys[item] } });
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
        const today = state.attendanceRecords.find(
          (record) =>
            record.employeeId === employee.id &&
            record.date ===
              new Intl.DateTimeFormat("en-CA", {
                timeZone:
                  branchRecords.find((item) => item.id === employee.branchId)?.timezone ?? timeZone,
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              }).format(new Date()),
        );
        return Boolean(
          today?.clockIn &&
          !today.clockOut &&
          !["ABSENT", "ON_LEAVE", "OFF"].includes(today.status),
        );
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
  const ownActive = active.filter((row) => row.ownDispatch);
  const platformRows = scopedRows.filter((row) => !row.ownDispatch);
  const channelRows = view === "OWN" ? ownRows : view === "PLATFORM" ? platformRows : scopedRows;
  const isList = currentTab === "Deliveries";
  const range = isList
    ? (listDates ?? { from: businessToday, to: businessToday })
    : { from: fromDate, to: toDate };
  const inRange = (row: DeliveryTask) => {
    const order = row.orderRecord;
    const date = orderBusinessDate(order, zoneFor(order), cutoffFor(order));
    return (!range.from || date >= range.from) && (!range.to || date <= range.to);
  };
  const listPeriodRows = isList ? channelRows.filter(inRange) : [];
  const visibleRows = channelRows
    .filter(
      (row) => isList || (currentTab === "History" ? !active.includes(row) : active.includes(row)),
    )
    .filter(
      (row) =>
        !riderFilter || (row.rider === riderFilter.name && row.branch === riderFilter.branch),
    )
    .filter(inRange)
    .filter(
      (row) =>
        !isList ||
        ((!listSource || row.source === listSource) && (!listStatus || row.status === listStatus)),
    )
    .filter(
      (row) =>
        currentTab !== "History" ||
        historyStatus === "All statuses" ||
        row.status === historyStatus,
    );
  const listTotals = deliveryTotals(isList ? visibleRows : []);
  const minor = (amount: number) =>
    formatMoney(majorFromMinor(amount, tenant.defaultCurrency), tenant.defaultCurrency);
  const listOptions = (values: string[], chosen: string) =>
    [...new Set([...values, chosen])].filter(Boolean).sort();
  const setRange = (next: { from: string; to: string }) => {
    if (isList) setListDates(next);
    else {
      setFromDate(next.from);
      setToDate(next.to);
    }
    setFocusedOrder("");
  };
  const focused = scopedRows.find((row) => row.orderId === focusedOrder);
  const dispatchQueue = ownActive.filter(
    (row) => row.updatable && row.status === "Ready for pickup" && row.rider === "Unassigned",
  );
  const idleRiders = availableRiders.filter(
    (rider) => !ownActive.some((row) => row.rider === rider.name && row.branch === rider.branch),
  );
  const outstanding = ownRows.filter((row) => row.toRemit > 0);
  const dueCurrencies = new Set(
    outstanding.map(
      (row) =>
        custodyObligationForOrder(state, row.orderRecord)?.currency ?? tenant.defaultCurrency,
    ),
  );
  const dueTotal =
    dueCurrencies.size > 1
      ? "Multiple currencies"
      : formatMoney(
          outstanding.reduce((sum, row) => sum + row.toRemit, 0),
          [...dueCurrencies][0] ?? tenant.defaultCurrency,
        );

  const mayMutate = (row: DeliveryTask) =>
    !isAllBranches &&
    row.orderRecord.branchId === branchId &&
    row.updatable &&
    backendStatus === "synced" &&
    !actionLock.current;
  // Why the next delivery step can't be taken yet, so a greyed-out button never goes unexplained.
  const nextStepBlocker = (row: DeliveryTask) => {
    if (!row.updatable)
      return `Rider delivery is switched off for ${row.source}, so this delivery can't be updated here.`;
    if (isAllBranches) return "Switch to this delivery's branch to update it.";
    if (row.orderRecord.branchId !== branchId)
      return "Switch to this delivery's branch to update it.";
    if (backendStatus !== "synced")
      return "Waiting for this till to reconnect before delivery updates.";
    if (["UNASSIGNED", "ASSIGNED"].includes(row.deliveryState) && row.riderCollected === 0) {
      if (!availableRiders.some((rider) => rider.branch === row.branch))
        return "No rider is clocked in at this branch today, so no rider can be assigned. The rider clocks in from Attendance on their own phone.";
    }
    if (row.rider === "Unassigned") return "Assign a rider first.";
    if (row.deliveryState === "ASSIGNED" && row.status !== "Ready for pickup")
      return "The kitchen hasn't marked this order ready yet, so it can't be picked up.";
    return "";
  };
  const dispatchBlocker =
    ownActive.length === 0
      ? "No restaurant deliveries are waiting."
      : availableRiders.length === 0
        ? "No rider is clocked in today, so no rider can be assigned. The rider clocks in from Attendance on their own phone."
        : dispatchQueue.length === 0
          ? "No delivery is ready for a rider yet. The kitchen marks orders ready first."
          : "";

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
      setNotice("No rider is free. Check Riders or Attendance.");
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
      if (status === "DELIVERED" && !isList) setTab("History", row.orderId);
      const collectionMissing =
        status === "DELIVERED" &&
        (cashDueRemaining(state, row.orderRecord) > 0 ||
          (!custodyObligationForOrder(state, row.orderRecord) &&
            row.orderRecord.paymentStatus !== "PAID"));
      setNotice(
        collectionMissing
          ? `${row.orderId} delivered. Record how the customer paid before closing rider accountability.`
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
      label: isList ? "Order total" : "Order value",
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
    { key: "eta", label: "Elapsed / status" },
    {
      key: "receivedAt",
      label: "Order date / time",
      render: (row) =>
        formatDateTime(row.orderRecord.createdAt, undefined, undefined, zoneFor(row.orderRecord)),
    },
    {
      key: "status",
      label: "Status",
      render: (row) => (
        <Status>
          {row.status === "Ready for pickup" && row.deliveryState === "ASSIGNED"
            ? "Assigned"
            : row.status}
        </Status>
      ),
    },
    {
      key: "orderId",
      label: "Action",
      render: (row) => <Btn onClick={() => setFocusedOrder(row.orderId)}>View</Btn>,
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
    return (
      <div className="grid gap-3 text-[12px]">
        <dl className="grid gap-2 sm:grid-cols-2">
          {(
            [
              ["Customer", row.orderRecord.delivery?.recipientName],
              ["Phone", row.orderRecord.delivery?.phone],
              ["Phone code", row.orderRecord.delivery?.phoneCode],
              ["Delivery address", row.orderRecord.delivery?.address],
              ["Door / unit", row.orderRecord.delivery?.doorNumber],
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
        {active.includes(row) && canDispatch && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <select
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
                  row.status !== "Ready for pickup"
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
                  row.deliveryState !== "PICKED_UP"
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
          </div>
        )}

        <div className="grid gap-2 rounded-lg border border-border bg-secondary/30 p-3 md:grid-cols-4">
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
        {!custodyObligationForOrder(state, row.orderRecord) &&
          row.orderRecord.paymentStatus !== "PAID" && (
            <p className="text-warning">
              Payment not confirmed. Review the invoice before closing delivery accountability.
            </p>
          )}

        <p className="text-muted-foreground">
          {row.ridersCarryCash
            ? "Cash a rider collects shows in Cash Due until handed in."
            : "Record what the customer paid and how."}
        </p>
      </div>
    );
  };

  return (
    <AppShell
      title="Delivery Management"
      actions={
        <>
          {canDispatch && (
            <Btn
              variant="primary"
              disabled={Boolean(dispatchBlocker)}
              title={dispatchBlocker || undefined}
              onClick={() => {
                setView("OWN");
                if (dispatchQueue[0]) setTab("Active Deliveries", dispatchQueue[0].orderId);
              }}
            >
              Assign next rider
            </Btn>
          )}
        </>
      }
    >
      {notice && (
        <div className="mb-4 rounded-md border border-border bg-card px-4 py-3 text-[13px] font-medium">
          {notice}
        </div>
      )}

      {canDispatch && isList && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Metric
            label="Deliveries"
            value={listTotals.count}
            {...(listTotals.leftOut
              ? { note: `${listTotals.leftOut} held, cancelled or refunded, not counted` }
              : {})}
          />
          <Metric
            label="Total"
            value={minor(listTotals.totalMinor)}
            note="delivery fees included"
          />
          <Metric label="Delivery fees" value={minor(listTotals.feeMinor)} />
          <Metric
            label="Still active"
            value={visibleRows.filter((r) => active.includes(r)).length}
          />
        </div>
      )}
      {canDispatch && !isList && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Metric label="Active deliveries" value={active.length} />
          <Metric label="Available riders" value={idleRiders.length} />
          <Metric label="Awaiting dispatch" value={dispatchQueue.length} invert />
          <Metric label="Rider cash due" value={dueTotal} />
        </div>
      )}
      {canDispatch && !isList && ownActive.length > 0 && dispatchBlocker && (
        <p className="mt-3 text-[12px] text-warning" role="status">
          {dispatchBlocker}
        </p>
      )}
      <div className="my-4 flex flex-wrap gap-1 border-b border-border pb-2">
        {visibleTabs.map((item) => (
          <button
            key={item}
            type="button"
            onClick={() => setTab(item)}
            className={cn(
              "rounded-md px-3 py-2 text-[12px] font-semibold",
              currentTab === item
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-secondary",
            )}
          >
            {item}
          </button>
        ))}
      </div>
      {currentTab === "Riders" && (
        <DeliveryRiders
          key={scope}
          engine={engine}
          onViewTrips={
            canDispatch
              ? (name, branch) => {
                  setTab("Active Deliveries");
                  setView("OWN");
                  setRiderFilter({ name, branch });
                }
              : undefined
          }
        />
      )}
      {currentTab === "Cash Due" && (
        <DeliveryCashDue
          key={scope}
          engine={engine}
          orders={ownRows.map((row) => row.orderRecord)}
        />
      )}
      {currentTab === "Overview" && (
        <div className="grid gap-4 xl:grid-cols-2">
          <Panel>
            <PanelHead
              title="Dispatch queue"
              right={<Btn onClick={() => setTab("Active Deliveries")}>View all</Btn>}
            />
            <div className="divide-y divide-border">
              {active.slice(0, 6).map((row) => (
                <div key={row.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div className="min-w-0">
                    <div className="font-semibold">
                      {row.order} · {row.customer}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {row.channel} · {row.rider}
                    </p>
                  </div>
                  <Status>{row.status}</Status>
                  <Btn
                    onClick={() => {
                      setView("ALL");
                      setTab("Active Deliveries", row.orderId);
                    }}
                  >
                    {row.ownDispatch && row.rider === "Unassigned"
                      ? "Assign rider"
                      : "View delivery"}
                  </Btn>
                </div>
              ))}
              {!active.length && (
                <p className="p-4 text-sm text-muted-foreground">No active deliveries.</p>
              )}
            </div>
          </Panel>
          <div className="space-y-4">
            <Panel>
              <PanelHead
                title="Rider availability"
                right={<Btn onClick={() => setTab("Riders")}>View riders</Btn>}
              />
              <div className="divide-y divide-border">
                {availableRiders.map((rider) => {
                  const count = ownActive.filter(
                    (row) => row.rider === rider.name && row.branch === rider.branch,
                  ).length;
                  return (
                    <div key={rider.id} className="flex items-center justify-between gap-3 p-4">
                      <div>
                        <div className="font-semibold">{rider.name}</div>
                        <p className="text-xs text-muted-foreground">{count} active deliveries</p>
                      </div>
                      <Status>{count ? "On delivery" : "Available"}</Status>
                    </div>
                  );
                })}
                {!availableRiders.length && (
                  <p className="p-4 text-sm text-muted-foreground">No riders clocked in.</p>
                )}
              </div>
            </Panel>
            <Panel>
              <PanelHead
                title="Outstanding rider collections"
                sub={dueTotal}
                right={<Btn onClick={() => setTab("Cash Due")}>Review</Btn>}
              />
            </Panel>
          </div>
        </div>
      )}
      {(isList || currentTab === "Active Deliveries" || currentTab === "History") && (
        <Panel className="mt-4">
          <PanelHead
            title={
              isList
                ? `${listTotals.count} ${listTotals.count === 1 ? "delivery" : "deliveries"} · ${minor(listTotals.totalMinor)}`
                : currentTab === "History"
                  ? "Delivery history"
                  : "Active deliveries"
            }
            {...(isList
              ? {}
              : { right: <Status>{availableRiders.length} rider(s) eligible</Status> })}
          />

          <div className="flex flex-wrap gap-2 border-b border-border px-4 py-3">
            {(
              [
                ["ALL", "All deliveries"],
                ["OWN", "Our riders"],
                ["PLATFORM", "Delivery apps"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setView(key);
                  setFocusedOrder("");
                  setRiderFilter(null);
                }}
                className={cn(
                  "rounded-md px-3 py-2 text-[12px] font-semibold transition-colors",
                  view === key
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary text-foreground hover:bg-secondary/80",
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-end gap-2 border-b border-border px-4 py-3">
            <label className="grid gap-1 text-xs">
              Order from
              <input
                type="date"
                value={range.from}
                onChange={(event) => setRange({ ...range, from: event.target.value })}
                className="h-9 rounded-md border border-border bg-card px-2"
              />
            </label>
            <label className="grid gap-1 text-xs">
              Order to
              <input
                type="date"
                value={range.to}
                onChange={(event) => setRange({ ...range, to: event.target.value })}
                className="h-9 rounded-md border border-border bg-card px-2"
              />
            </label>
            {isList && (
              <>
                {(
                  [
                    ["Source", listSource, setListSource, listPeriodRows.map((row) => row.source)],
                    ["Status", listStatus, setListStatus, listPeriodRows.map((row) => row.status)],
                  ] as const
                ).map(([label, value, change, values]) => (
                  <label key={label} className="grid gap-1 text-xs">
                    {label}
                    <select
                      aria-label={label}
                      value={value}
                      onChange={(event) => {
                        change(event.target.value);
                        setFocusedOrder("");
                      }}
                      className="h-9 rounded-md border border-border bg-card px-2"
                    >
                      <option value="">All</option>
                      {listOptions(values, value).map((option) => (
                        <option key={option}>{option}</option>
                      ))}
                    </select>
                  </label>
                ))}
                <Btn
                  onClick={() => {
                    setListDates(null);
                    setListSource("");
                    setListStatus("");
                    setView("ALL");
                    setFocusedOrder("");
                  }}
                >
                  Today
                </Btn>
              </>
            )}
            <Btn onClick={() => setRange({ from: "", to: "" })}>
              {isList ? "All dates" : "Clear dates"}
            </Btn>
            {range.from && range.to && range.from > range.to && (
              <span role="alert">From date must not be after to date.</span>
            )}
          </div>
          {currentTab === "History" && (
            <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
              <label className="text-sm">Delivery status</label>
              <select
                aria-label="Delivery status"
                value={historyStatus}
                onChange={(event) => {
                  setHistoryStatus(event.target.value);
                  setFocusedOrder("");
                }}
                className="h-9 rounded-md border border-border bg-card px-2 text-sm"
              >
                {["All statuses", ...finishedDeliveryStatuses].map((status) => (
                  <option key={status}>{status}</option>
                ))}
              </select>
            </div>
          )}
          {riderFilter && (
            <div className="flex items-center gap-3 border-b border-border px-4 py-3">
              <span className="text-sm">
                {riderFilter.name} · {riderFilter.branch}
              </span>
              <Btn onClick={() => setRiderFilter(null)}>Clear rider filter</Btn>
            </div>
          )}
          <EnterpriseTable
            key={currentTab}
            pageSize={isList ? 25 : 6}
            rows={visibleRows}
            columns={columns}
            exportName={`delivery-${(currentTab ?? "orders").toLowerCase().replaceAll(" ", "-")}`}
            filters={[
              `Branch: ${branch}`,
              view === "OWN"
                ? "Fulfilment: Restaurant rider"
                : view === "PLATFORM"
                  ? "Fulfilment: Platform rider"
                  : "Fulfilment: All delivery",
            ]}
          />
          {focused && visibleRows.some((row) => row.orderId === focused.orderId) && (
            <div className="space-y-3 border-t border-border p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-semibold">
                  {focused.order} · {focused.customer}
                </h3>
                <Btn onClick={() => setFocusedOrder("")}>Close details</Btn>
              </div>
              {renderDetails(focused)}
            </div>
          )}
        </Panel>
      )}
    </AppShell>
  );
}
