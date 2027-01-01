import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerActor } from "@/lib/seramet-auth";
import { projectFinancialLifecycle } from "@/lib/financial-lifecycle";
import { applyServerMutation } from "@/lib/seramet-repository";
import {
  createEmptyTransactionState,
  TransactionEngine,
  type TransactionState,
} from "@/lib/transaction-engine";
import { custodyLedger } from "@/payments/custody-ledger";
import { closeBusinessDay } from "@/payments/daily-closing";
import {
  dayCloseChecklist,
  dayMoneyReceived,
  unclosedTradingDays,
} from "@/payments/day-close-checklist";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import { marketplaceDaySummary } from "@/payments/marketplace-day-summary";
import { allPermissionCodes } from "@/platform/permissions";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID as tenantId,
  DEMO_WESTLANDS_BRANCH_ID as branchId,
} from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  getConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";

const businessDate = "2026-10-15";
const scope = {
  tenantId,
  branchId,
  businessDate,
  currency: "KES",
  timeZone: "Africa/Nairobi",
  businessDayCutoffMinutes: 0,
  mode: "SUPERVISOR_DAILY_CLOSE" as const,
};
const supervisor: ServerActor = {
  id: "supervisor",
  name: "Supervisor",
  tenantId,
  branchId,
  branch: branchId,
  assignedBranchIds: [branchId],
  assignedBranches: [{ id: branchId, name: branchId }],
  role: "Manager",
  roleIds: [],
  permissions: [...allPermissionCodes],
  branchScope: { type: "BRANCH", branchId },
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-15T15:00:00Z"));
  setConfigurationRepositoryForTests(new ConfigurationRepository(createDefaultDemoPlatformState()));
});
afterEach(() => {
  vi.useRealTimers();
  setConfigurationRepositoryForTests();
});

const openDrawer = (state = createEmptyTransactionState(tenantId), employeeId = "cashier") =>
  paymentOrchestrator.openDrawer(state, {
    tenantId,
    branchId,
    employeeId,
    openingFloatMinor: 207_000,
    currency: "KES",
    actor: employeeId,
  });

/** A delivery-app order sent to the kitchen, with part of it paid on delivery. */
function withAppOrder(state: TransactionState, payOnDelivery = 0) {
  let next = TransactionEngine.createOrder(
    state,
    {
      tenantId,
      branchId,
      branch: "Westlands",
      customer: "App customer",
      channel: "Glovo",
      cashier: "Cashier",
      lines: [{ id: "L1", name: "Wrap", category: "Main", quantity: 1, unitPrice: 1000 }],
    },
    "SENT_TO_KITCHEN",
  );
  const orderId = next.orders[0]!.id;
  next = TransactionEngine.recordMarketplaceReceivable(next, orderId, {
    connectionId: "connection-demo-glovo",
    providerId: "glovo",
    externalOrderId: "G-1",
    currency: "KES",
    externallyCollectedAmount: 1000 - payOnDelivery,
    receivableAccount: "account-demo-marketplace-receivable",
  });
  if (payOnDelivery)
    next = custodyLedger.createObligation(next, {
      tenantId,
      branchId,
      orderId,
      connectionId: "connection-demo-glovo",
      providerId: "glovo",
      externalOrderId: "G-1",
      currency: "KES",
      collectionMode: "MIXED",
      amountDueMinor: payOnDelivery * 100,
      merchantAmountDueMinor: payOnDelivery * 100,
      custodyAccountId: "account-demo-rider-custody",
    });
  return next;
}

const close = (state: TransactionState) =>
  closeBusinessDay(state, supervisor, {
    businessDate,
    confirmed: true,
    drawerCounts: state
      .paymentOperations!.drawerSessions.filter((drawer) => drawer.status === "OPEN")
      .map((drawer) => ({
        drawerSessionId: drawer.id,
        countedByCurrency: { KES: drawer.expectedCashMinor },
      })),
  });
const keys = (state: TransactionState) =>
  dayCloseChecklist(state, scope).tasks.map((task) => task.key);

describe("what must be finished before a day can close", () => {
  it("lists an app order not handed over, and is clear once it is, like the close itself", () => {
    let state = withAppOrder(openDrawer());
    const [task] = dayCloseChecklist(state, scope).tasks;
    expect(task).toMatchObject({
      key: "app-orders",
      items: [{ id: state.orders[0]!.id, detail: "G-1", amountMinor: 100_000 }],
    });
    expect(() => close(state)).toThrow(/OPEN_ORDER/);

    state = applyServerMutation(
      state,
      "markOrderServed",
      { orderId: state.orders[0]!.id },
      supervisor,
    );
    expect(keys(state)).toEqual([]);
    expect(close(state).paymentOperations!.dayCloses[0]!.status).toBe("CLOSED");
  });

  it("still offers the handover for an app order the kitchen has started", () => {
    const state = withAppOrder(openDrawer());
    state.orders[0]!.status = "IN_PROGRESS";
    expect(keys(state)).toEqual(["app-orders"]);
  });

  it("treats one open drawer as counted during the close, and two as shifts to end first", () => {
    const one = openDrawer();
    expect(keys(one)).toEqual([]);
    const two = openDrawer(one, "second-cashier");
    expect(dayCloseChecklist(two, scope).tasks).toMatchObject([{ key: "shifts", items: [{}, {}] }]);
    expect(() => close(two)).toThrow(/2 cashiers still have open drawers/);
    expect(
      dayCloseChecklist(one, { ...scope, mode: "MULTI_CASHIER_SHIFTS" }).tasks.map((t) => t.key),
    ).toEqual(["shifts"]);
  });

  it("names a drawer left open on an earlier day", () => {
    const state = openDrawer();
    state.paymentOperations!.drawerSessions[0]!.businessDate = "2026-10-14";
    expect(keys(state)).toEqual(["earlier-drawers"]);
    expect(() =>
      closeBusinessDay(state, supervisor, { businessDate, confirmed: true, drawerCounts: [] }),
    ).toThrow(/still open/);
  });

  it("lets an unpaid invoice stay owed but not the unserved order behind it", () => {
    const state = openDrawer();
    const base = withAppOrder(state);
    const order = base.orders[0]!;
    const bill = base.bills[0]!;
    delete order.externalSource;
    order.status = "SERVED";
    order.paymentStatus = "UNPAID";
    Object.assign(bill, { status: "OPEN", paymentStatus: "UNPAID", paid: 0 });
    base.marketplaceReceivables = [];
    expect(dayCloseChecklist(base, scope)).toEqual({
      tasks: [],
      unpaidInvoices: { count: 1, amountMinor: Math.round(bill.total * 100) },
    });
    order.status = "SENT_TO_KITCHEN";
    expect(keys(base)).toEqual(["orders"]);
    expect(() => close(base)).toThrow(/OPEN_ORDER/);
  });
});

describe("money received on the day", () => {
  it("adds app-order money the restaurant took, which the closing report's collections omit", () => {
    let state = withAppOrder(openDrawer(), 600);
    const expectedCash = state.paymentOperations!.drawerSessions[0]!.expectedCashMinor;
    const methods = getConfigurationRepository().listPaymentMethods(tenantId, false);
    const cash = methods.find((method) => method.category === "CASH")!;
    const obligationId = state.paymentOperations!.custodyObligations[0]!.id;
    state = applyServerMutation(
      state,
      "recordDirectCompanyCollection",
      { input: { obligationId, amountMinor: 60_000, paymentMethodId: cash.id } },
      supervisor,
    );
    const { tenders, collectedMinor } = projectFinancialLifecycle(state, scope);
    expect(collectedMinor).toBe(0);
    expect(dayMoneyReceived(state, scope, tenders, methods)).toEqual({
      rows: [{ method: cash.code, billsMinor: 0, appOrdersMinor: 60_000 }],
      billsMinor: 0,
      appOrdersMinor: 60_000,
      appCashMinor: 0,
    });
    // KI-435-APP-CASH-DRAWER: the drawer expects this cash, so the count needs no explaining.
    expect(state.paymentOperations!.drawerSessions[0]!.expectedCashMinor).toBe(
      expectedCash + 60_000,
    );
    // Given back on a later day, this day still received it; given back today, it did not.
    const returned = applyServerMutation(
      state,
      "cancelOrder",
      {
        orderId: state.orders[0]!.id,
        input: { reason: "Customer refused it", returnMoney: true },
      },
      supervisor,
    );
    expect(dayMoneyReceived(returned, scope, tenders, methods).appOrdersMinor).toBe(0);
    const operations = returned.paymentOperations!;
    operations.transactions = operations.transactions.map((row) =>
      row.direction === "REVERSAL"
        ? {
            ...row,
            occurredAt: new Date(Date.parse(row.occurredAt) + 48 * 3_600_000).toISOString(),
          }
        : row,
    );
    expect(dayMoneyReceived(returned, scope, tenders, methods).appOrdersMinor).toBe(60_000);
    // Cash taken before drawers were told has no entry in one, and is still pointed out.
    const older = structuredClone(state);
    older.paymentOperations!.cashMovements = [];
    expect(dayMoneyReceived(older, scope, tenders, methods).appCashMinor).toBe(60_000);
    expect(
      dayMoneyReceived(state, { ...scope, businessDate: "2026-10-14" }, [], methods).rows,
    ).toEqual([]);
  });
});

describe("delivery-app names", () => {
  it("names a hand-typed app order's channel instead of its internal id", () => {
    const state = withAppOrder(openDrawer());
    const channel = getConfigurationRepository()
      .listOrderChannels(tenantId, false)
      .find((row) => row.displayName === "Glovo")!;
    state.orders[0]!.externalSource!.connectionId = `manual:${channel.id}`;
    state.marketplaceReceivables[0]!.connectionId = `manual:${channel.id}`;
    const rows = marketplaceDaySummary(state, {
      ...scope,
      cutoffMinutes: 0,
      connections: getConfigurationRepository().listMarketplaceNames(tenantId, branchId),
    });
    expect(rows.map((row) => row.displayName)).toEqual(["Glovo"]);
  });
});

describe("earlier days", () => {
  it("lists traded days nobody has closed, oldest first, without today", () => {
    const state = withAppOrder(openDrawer());
    const bill = state.bills[0]!;
    state.bills = ["2026-10-14", "2026-10-13", "2026-10-15"].map((day) => ({
      ...bill,
      id: day,
      businessDate: day,
    }));
    const input = { ...scope, today: businessDate };
    expect(unclosedTradingDays(state, input)).toEqual(["2026-10-13", "2026-10-14"]);
  });
});
