import { overpaymentsWaitingOnDrawer } from "@/payments/overpayments";
import { awaitingRiderHandover } from "@/lib/app-order-handover";
import { businessDateForTimestamp } from "@/lib/business-date";
import type { TransactionState } from "@/lib/transaction-engine";
import {
  classifyCloseReadiness,
  drawersForDay,
  unresolvedClosingPaymentStatuses,
  type ClosingMode,
} from "@/payments/daily-closing";
import { parseMajorAmount, sumMinor } from "@/payments/money";

export type CloseTaskKey =
  | "app-orders"
  | "orders"
  | "invoices"
  | "refunds"
  | "payments"
  | "earlier-drawers"
  | "shifts"
  | "drawer-review"
  | "drawer-dates"
  | "payouts"
  | "exceptions"
  | "journals"
  | "settlements";

export type CloseTaskItem = { id: string; detail?: string; status?: string; amountMinor?: number };
/** One kind of unfinished work that stops the day closing, with every record it covers. */
export type CloseTask = { key: CloseTaskKey; items: CloseTaskItem[] };

export type DayCloseChecklist = {
  tasks: CloseTask[];
  /** Unpaid invoices that do not stop the close; they stay owed. */
  unpaidInvoices: { count: number; amountMinor: number };
};

type Scope = {
  tenantId: string;
  branchId: string;
  businessDate: string;
  timeZone: string;
  businessDayCutoffMinutes: number;
  currency: string;
  mode: ClosingMode;
};

/**
 * What must be finished before a business day can close, grouped by where it is fixed. It
 * follows the rules of `closeBusinessDay`, which still decides.
 */
export function dayCloseChecklist(state: TransactionState, scope: Scope): DayCloseChecklist {
  const { tenantId, branchId, businessDate, currency } = scope;
  const { blockers, outstanding } = classifyCloseReadiness(state, scope);
  const operations = state.paymentOperations;
  const minor = (amount: number) => parseMajorAmount(amount, currency);
  const tasks = new Map<CloseTaskKey, Map<string, CloseTaskItem>>();
  const add = (key: CloseTaskKey, item: CloseTaskItem) => {
    const items = tasks.get(key) ?? new Map<string, CloseTaskItem>();
    if (!items.has(item.id)) items.set(item.id, item);
    tasks.set(key, items);
  };

  for (const issue of blockers) {
    const id = issue.sourceId;
    switch (issue.code) {
      case "OPEN_ORDER": {
        const order = state.orders.find((row) => row.id === id)!;
        add(awaitingRiderHandover(order) ? "app-orders" : "orders", {
          id,
          detail:
            order.externalSource?.providerDisplayReference ??
            order.externalSource?.externalOrderId ??
            order.customer,
          status: order.status,
          amountMinor: minor(order.total),
        });
        break;
      }
      case "UNSETTLED_INVOICE": {
        const bill = state.bills.find((row) => row.id === id)!;
        add("invoices", { id, status: bill.status, amountMinor: minor(bill.total) });
        break;
      }
      case "PENDING_REFUND":
        add("refunds", { id });
        break;
      case "PAYMENT_EXCEPTION":
        add("exceptions", { id, detail: issue.message });
        break;
      case "UNPOSTED_JOURNAL":
      case "UNBALANCED_JOURNAL":
        add("journals", { id, detail: issue.message });
        break;
      case "UNPOSTED_SETTLEMENT":
        add("settlements", { id });
        break;
      case "OPEN_CASH_DRAWER":
        // Counted while closing, or listed under "shifts" below.
        break;
    }
  }

  for (const intent of [...(operations?.intents ?? []), ...state.paymentIntents])
    if (intent.branchId === branchId && unresolvedClosingPaymentStatuses.has(intent.status))
      add("payments", { id: intent.id, status: intent.status });
  for (const payment of operations?.transactions ?? [])
    if (
      payment.branchId === branchId &&
      ["PENDING", "UNVERIFIED", "VERIFYING", "AMOUNT_MISMATCH"].includes(payment.status)
    )
      add("payments", {
        id: payment.id,
        status: payment.status,
        ...(payment.currency === currency ? { amountMinor: payment.amountMinor } : {}),
      });

  const drawers = drawersForDay(state, tenantId, branchId, businessDate);
  const openToday = drawers.filter((drawer) => drawer.status === "OPEN");
  if (openToday.length > (scope.mode === "MULTI_CASHIER_SHIFTS" ? 0 : 1))
    for (const drawer of openToday) add("shifts", { id: drawer.id });
  for (const drawer of operations?.drawerSessions ?? []) {
    if (drawer.tenantId !== tenantId || drawer.branchId !== branchId) continue;
    if (drawer.status === "REVIEW_REQUIRED") add("drawer-review", { id: drawer.id });
    if (drawer.status === "OPEN" && !drawers.some((row) => row.id === drawer.id))
      add("earlier-drawers", { id: drawer.id });
  }
  for (const request of operations?.cashRequests ?? [])
    if (
      request.status === "PENDING" &&
      openToday.some((drawer) => drawer.id === request.drawerSessionId)
    )
      add("payouts", { id: request.id, detail: request.reason });
  // Cash a customer is waiting for. Other extra money may stay owed after the day closes.
  for (const drawer of openToday)
    for (const use of overpaymentsWaitingOnDrawer(operations, drawer.id))
      add("payouts", { id: use.id, detail: "Extra money to return in cash" });
  for (const movement of operations?.cashMovements ?? [])
    if (
      drawers.some((drawer) => drawer.id === movement.drawerSessionId) &&
      businessDateForTimestamp(movement.timestamp, scope.timeZone, scope.businessDayCutoffMinutes) >
        businessDate
    )
      add("drawer-dates", { id: movement.drawerSessionId });

  return {
    tasks: [...tasks].map(([key, items]) => ({ key, items: [...items.values()] })),
    unpaidInvoices: {
      count: outstanding.length,
      amountMinor: sumMinor(outstanding.flatMap((bill) => [minor(bill.total), -minor(bill.paid)])),
    },
  };
}

export type DayMoneyRow = {
  method: string;
  /** Payments taken against till bills; the closing report calls this Collections. */
  billsMinor: number;
  /** Paid at the restaurant for delivery-app orders, booked against what the app owes. */
  appOrdersMinor: number;
};

/**
 * Money received at the restaurant, by payment method. App-order money is booked apart from
 * till bills, so it is shown beside them rather than left out of the day.
 */
export function dayMoneyReceived(
  state: TransactionState,
  scope: Omit<Scope, "mode">,
  tenders: ReadonlyArray<{ method: string; amountMinor: number }>,
  methods: ReadonlyArray<{ id: string; code: string; category: string }>,
) {
  const rows = new Map<string, DayMoneyRow>();
  const row = (method: string) => {
    const found = rows.get(method) ?? { method, billsMinor: 0, appOrdersMinor: 0 };
    rows.set(method, found);
    return found;
  };
  for (const tender of tenders) row(tender.method).billsMinor = tender.amountMinor;
  let appCashMinor = 0;
  const operations = state.paymentOperations;
  const inDrawer = new Set(
    (operations?.cashMovements ?? []).flatMap((movement) => movement.paymentTransactionId ?? []),
  );
  // Given back the same day, it was never really kept. Given back later, this day did receive it.
  const givenBack = new Set(
    (operations?.transactions ?? []).flatMap((row) =>
      row.direction === "REVERSAL" &&
      row.originalTransactionId &&
      businessDateForTimestamp(row.occurredAt, scope.timeZone, scope.businessDayCutoffMinutes) ===
        scope.businessDate
        ? row.originalTransactionId
        : [],
    ),
  );
  for (const payment of state.paymentOperations?.transactions ?? []) {
    if (
      payment.tenantId !== scope.tenantId ||
      payment.branchId !== scope.branchId ||
      payment.currency !== scope.currency ||
      payment.direction !== "COLLECTION" ||
      payment.metadata["collectionPurpose"] !== "DIRECT_COMPANY_COLLECTION" ||
      !["CONFIRMED", "MANUALLY_CONFIRMED"].includes(payment.status) ||
      givenBack.has(payment.id) ||
      businessDateForTimestamp(
        payment.occurredAt,
        scope.timeZone,
        scope.businessDayCutoffMinutes,
      ) !== scope.businessDate
    )
      continue;
    const method = methods.find((item) => item.id === payment.paymentMethodId);
    const target = row(method?.code ?? payment.paymentMethodId);
    // What the customer paid above the app's amount is owed to them, as on any other bill.
    const forOrder = payment.amountMinor - Number(payment.metadata["overpaymentMinor"] ?? 0);
    target.appOrdersMinor = sumMinor([target.appOrdersMinor, forOrder]);
    if (method?.category === "CASH" && !inDrawer.has(payment.id))
      appCashMinor = sumMinor([appCashMinor, forOrder]);
  }
  const list = [...rows.values()];
  return {
    rows: list,
    billsMinor: sumMinor(list.map((item) => item.billsMinor)),
    appOrdersMinor: sumMinor(list.map((item) => item.appOrdersMinor)),
    /** App-order cash from before drawers counted it; their expected cash leaves it out. */
    appCashMinor,
  };
}

/** Days before `today` with trading on this device's records that nobody has closed yet. */
export function unclosedTradingDays(
  state: TransactionState,
  scope: {
    tenantId: string;
    branchId: string;
    today: string;
    timeZone: string;
    businessDayCutoffMinutes: number;
  },
) {
  const closed = new Set(
    (state.paymentOperations?.dayCloses ?? [])
      .filter(
        (day) =>
          day.tenantId === scope.tenantId &&
          day.branchId === scope.branchId &&
          day.status === "CLOSED",
      )
      .map((day) => day.businessDate),
  );
  const days = new Set(
    state.bills
      .filter((bill) => bill.branchId === scope.branchId && bill.status !== "DRAFT_BILL")
      .map(
        (bill) =>
          bill.businessDate ??
          businessDateForTimestamp(bill.issuedAt, scope.timeZone, scope.businessDayCutoffMinutes),
      ),
  );
  return [...days].filter((day) => day < scope.today && !closed.has(day)).sort();
}
