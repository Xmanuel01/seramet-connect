import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyTransactionState, type TransactionState } from "@/lib/transaction-engine";
import type { ServerActor } from "@/lib/seramet-auth";
import {
  closeBusinessDay,
  closeCashierShift,
  closingPolicy,
  closingStateForReader,
  configureClosing,
  reopenBusinessDay,
  type DrawerCount,
} from "./daily-closing";
import { paymentOrchestrator } from "./payment-orchestrator";
import { applyServerMutation } from "@/lib/seramet-repository";
import { ReconciliationEngine } from "./reconciliation-engine";
import { closingReportSections } from "@/server/daily-closing-report";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";

const tenantId = DEMO_TENANT_ID;
const branchId = DEMO_WESTLANDS_BRANCH_ID;
const date = "2026-10-15";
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
const cashier = { ...supervisor, id: "cashier", permissions: [permissions.cashClose] };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-15T19:00:00Z"));
  setConfigurationRepositoryForTests(new ConfigurationRepository(createDefaultDemoPlatformState()));
});
afterEach(() => {
  vi.useRealTimers();
  setConfigurationRepositoryForTests();
});

function opened(employeeId = "cashier", initial = createEmptyTransactionState(tenantId)) {
  return paymentOrchestrator.openDrawer(initial, {
    tenantId,
    branchId,
    employeeId,
    openingFloatMinor: 10000,
    currency: "KES",
    actor: employeeId,
  });
}
function count(state: TransactionState, amount = 10000, reason?: string) {
  return {
    drawerSessionId: state.paymentOperations!.drawerSessions[0]!.id,
    countedByCurrency: { KES: amount },
    varianceReason: reason,
  };
}
function close(
  state: TransactionState,
  counts: DrawerCount[] = [count(state)],
  actor = supervisor,
) {
  return closeBusinessDay(state, actor, {
    businessDate: date,
    drawerCounts: counts,
    confirmed: true,
  });
}
function multi(initial = createEmptyTransactionState(tenantId)) {
  return configureClosing(initial, supervisor, {
    branchId,
    mode: "MULTI_CASHIER_SHIFTS",
    materialVarianceMinor: 50000,
    recipientUserIds: [],
  });
}

describe("unified daily closing", () => {
  it("freezes marketplace carry-forward in the closing snapshot and exported report", () => {
    const state = opened();
    state.marketplaceReceivables.push({
      id: "marketplace-balance",
      tenantId,
      branchId,
      branch: branchId,
      orderId: "external-order",
      invoiceId: "external-invoice",
      connectionId: "uber-test",
      providerId: "provider-uber-eats",
      externalOrderId: "provider-order",
      currency: "KES",
      grossAmount: 1000,
      externallyCollectedAmount: 1000,
      settledAmount: 0,
      outstandingAmount: 1000,
      status: "OPEN",
      receivableAccount: "Marketplace receivables",
      createdAt: "2026-10-15T09:00:00Z",
      updatedAt: "2026-10-15T09:00:00Z",
      metadata: {},
    });
    const closed = close(state);
    const snapshot = closed.paymentOperations!.dayCloses[0]!.snapshot!;
    expect(snapshot.dailyReport?.marketplace?.[0]).toMatchObject({
      connectionId: "uber-test",
      grossMinor: 100000,
      outstandingMinor: 100000,
      carriedOutstandingMinor: 100000,
    });
    expect(
      closingReportSections(snapshot).find((section) => section.title === "Marketplace uber-test")
        ?.rows,
    ).toContainEqual([
      "Total outstanding carried forward",
      expect.stringMatching(/KES\s1,000\.00/),
    ]);
    closed.marketplaceReceivables[0]!.outstandingAmount = 0;
    expect(snapshot.dailyReport?.marketplace?.[0]?.carriedOutstandingMinor).toBe(100000);
    expect(closed.receipts).toHaveLength(0);
  });
  it("keeps subsequently created employee records explicitly tenant and branch scoped", () => {
    const next = applyServerMutation(
      createEmptyTransactionState(tenantId),
      "addRider",
      { name: "Scoped payroll fixture" },
      supervisor,
    );
    expect(next.employees[0]).toMatchObject({ tenantId, branchId });
  });
  it("does not expose management closing snapshots through ordinary POS state responses", () => {
    const state = close(opened());
    const filtered = closingStateForReader(state, false);
    expect(filtered.paymentOperations!.dayCloses[0]!.status).toBe("CLOSED");
    expect(filtered.paymentOperations!.dayCloses[0]!.snapshot).toBeUndefined();
    expect(filtered.paymentOperations!.dayCloses[0]!.snapshots).toEqual([]);
    expect(state.paymentOperations!.dayCloses[0]!.snapshots).toHaveLength(1);
    expect(closingStateForReader(state, true)).toBe(state);
  });
  it("defaults to supervisor-led closing without an additional cashier close", () => {
    const state = opened();
    expect(closingPolicy(state, tenantId, branchId).mode).toBe("SUPERVISOR_DAILY_CLOSE");
    const closed = close(state);
    expect(state.paymentOperations!.drawerSessions[0]!.status).toBe("OPEN");
    expect(closed.paymentOperations!.drawerSessions[0]).toMatchObject({
      status: "CLOSED",
      countedCashMinor: 10000,
      closedBy: supervisor.id,
    });
    const day = closed.paymentOperations!.dayCloses[0]!;
    expect(day).toMatchObject({
      status: "CLOSED",
      snapshot: { revision: 1, cashVarianceMinor: 0 },
    });
    expect(day.snapshot!.dailyReport!.drawers).toHaveLength(1);
    expect(() => closeCashierShift(state, cashier, count(state))).toThrow(
      /one person closes the day/,
    );
  });
  it("requires explicit confirmation and rejects future dates", () => {
    const state = opened();
    expect(() =>
      closeBusinessDay(state, supervisor, {
        businessDate: date,
        drawerCounts: [count(state)],
        confirmed: false,
      }),
    ).toThrow(/confirmation/);
    expect(() =>
      closeBusinessDay(state, supervisor, {
        businessDate: "2030-01-01",
        drawerCounts: [],
        confirmed: true,
      }),
    ).toThrow(/future/);
  });
  it.each(["cashier", "foreign-tenant", "foreign-branch"])(
    "rejects unauthorized %s closure",
    (variant) => {
      const actor =
        variant === "cashier"
          ? cashier
          : { ...supervisor, [variant === "foreign-tenant" ? "tenantId" : "branchId"]: "other" };
      expect(() => close(opened(), undefined, actor)).toThrow();
    },
  );
  it("requires an exact, complete currency count and preserves state on failure", () => {
    const state = opened();
    const before = structuredClone(state);
    for (const counts of [
      [],
      [count(state), count(state)],
      [{ ...count(state), countedByCurrency: {} }],
      [count(state, -1)],
      [count(state, 0.5)],
    ]) {
      expect(() => close(state, counts)).toThrow();
      expect(state).toEqual(before);
    }
  });
  it("requires explanation for every variance and stronger permission for material variance", () => {
    const state = opened();
    expect(() => close(state, [count(state, 9999)])).toThrow(/explanation/);
    const closed = close(state, [count(state, 9999, "One cent shortage")]);
    expect(closed.paymentOperations!.dayCloses[0]!.snapshot!.cashVarianceMinor).toBe(-1);
    const withoutApproval = { ...supervisor, permissions: [permissions.reconciliationApprove] };
    expect(() =>
      close(state, [count(state, 60000, "Material discrepancy")], withoutApproval),
    ).toThrow(/approval/);
    expect(
      close(state, [count(state, 60000, "Approved discrepancy")]).paymentOperations!
        .drawerSessions[0]!.status,
    ).toBe("APPROVED");
  });
  it("never overwrites a closed day during review or repeated confirmation", () => {
    const closed = close(opened());
    expect(close(closed)).toEqual(closed);
    expect(() => close(closed, [count(closed, 12345)])).toThrow(/immutable/);
    expect(
      new ReconciliationEngine().prepareDayClose(closed, {
        tenantId,
        branchId,
        businessDate: date,
        actor: supervisor.id,
      }),
    ).toEqual(closed);
    expect(closed.paymentOperations!.dayCloses[0]!.snapshots).toHaveLength(1);
  });
  it("retains report counts independently of subsequent mutable state", () => {
    const closed = close(opened());
    closed.paymentOperations!.drawerSessions[0]!.expectedCashMinor = 123;
    expect(
      closed.paymentOperations!.dayCloses[0]!.snapshot!.dailyReport!.drawers[0]!.expectedCashMinor,
    ).toBe(10000);
    expect(
      closed.paymentOperations!.dayCloses[0]!.snapshots[0]!.dailyReport!.drawers[0]!
        .expectedCashMinor,
    ).toBe(10000);
  });
  it("prevents changing mode while any cashier reconciliation is active", () => {
    expect(() => multi(opened())).toThrow(/active drawer/);
    expect(() =>
      configureClosing(opened(), cashier, {
        branchId,
        mode: "MULTI_CASHIER_SHIFTS",
        materialVarianceMinor: 50000,
        recipientUserIds: [],
      }),
    ).toThrow(/Permission/);
  });
  it("allows cashier shifts independently then consolidates without recounting or cash movements", () => {
    let state = opened("cashier", multi());
    state = closeCashierShift(state, cashier, count(state));
    expect(state.paymentOperations!.dayCloses).toHaveLength(0);
    state = opened("other-cashier", state);
    expect(() => closeCashierShift(state, cashier, count(state))).toThrow(/another cashier/);
    expect(() => close(state, [])).toThrow(/individual cashier/);
    state = closeCashierShift(state, supervisor, count(state));
    const movements = structuredClone(state.paymentOperations!.cashMovements);
    const closed = close(state, []);
    expect(closed.paymentOperations!.dayCloses[0]!.snapshot!.dailyReport!.drawers).toHaveLength(2);
    expect(closed.paymentOperations!.cashMovements).toEqual(movements);
    expect(() => closeCashierShift(closed, supervisor, count(closed))).toThrow(/finalized/);
  });
  it("closes and reopens without deleting or altering any source record or earlier snapshot", () => {
    const state = opened();
    state.bills.push({
      id: "day-sale",
      tenantId,
      branchId,
      branch: "Westlands",
      orderIds: [],
      customer: "Walk-in",
      status: "OPEN",
      paymentStatus: "UNPAID",
      issuedAt: "2026-10-15T08:00:00Z",
      businessDate: date,
      dueAt: "2026-10-20T08:00:00Z",
      lines: [],
      subtotal: 100,
      tax: 16,
      total: 116,
      paid: 0,
    });
    const sources = (value: TransactionState) =>
      structuredClone({
        orders: value.orders,
        bills: value.bills,
        transactions: value.paymentOperations!.transactions,
        collections: value.paymentOperations!.collections,
        cashMovements: value.paymentOperations!.cashMovements,
        refunds: value.paymentOperations!.refunds,
        drawerSessions: value.paymentOperations!.drawerSessions.map((session) => session.id),
      });
    const before = sources(state);

    const closed = close(state);
    const day = closed.paymentOperations!.dayCloses[0]!;
    expect(day.status).toBe("CLOSED");
    // Closing records a snapshot; it never removes or rewrites the day's sales.
    expect(sources(closed).orders).toEqual(before.orders);
    expect(sources(closed).bills).toEqual(before.bills);
    expect(sources(closed).transactions).toEqual(before.transactions);
    expect(sources(closed).collections).toEqual(before.collections);
    expect(sources(closed).cashMovements).toEqual(before.cashMovements);
    expect(sources(closed).refunds).toEqual(before.refunds);
    expect(sources(closed).drawerSessions).toEqual(before.drawerSessions);
    const firstSnapshot = structuredClone(day.snapshots[0]);
    // Closing finalises drawers (status and counts), so drawers are compared in full only
    // between close and reopen: reopening must leave them exactly as the close left them.
    const drawersAtClose = structuredClone(closed.paymentOperations!.drawerSessions);

    expect(() =>
      reopenBusinessDay(closed, supervisor, { dayCloseId: day.id, reason: " " }),
    ).toThrow(/reason/);
    const reopened = reopenBusinessDay(closed, supervisor, {
      dayCloseId: day.id,
      reason: "Late card settlement to include",
    });
    const reopenedDay = reopened.paymentOperations!.dayCloses[0]!;
    expect(reopenedDay.status).toBe("REOPENED");
    // Reopening keeps the earlier revision and every source record.
    expect(reopenedDay.snapshots).toHaveLength(1);
    expect(reopenedDay.snapshots[0]).toEqual(firstSnapshot);
    expect(sources(reopened).bills).toEqual(before.bills);
    expect(sources(reopened).transactions).toEqual(before.transactions);
    expect(sources(reopened).cashMovements).toEqual(before.cashMovements);
    expect(sources(reopened).orders).toEqual(before.orders);
    expect(sources(reopened).collections).toEqual(before.collections);
    expect(sources(reopened).refunds).toEqual(before.refunds);
    expect(reopened.paymentOperations!.drawerSessions).toEqual(drawersAtClose);
  });
  it("retains a legitimate unpaid invoice without silently settling it", () => {
    const state = opened();
    state.bills.push({
      id: "unpaid",
      tenantId,
      branchId,
      branch: branchId,
      orderIds: [],
      customer: "Account customer",
      status: "OPEN",
      paymentStatus: "UNPAID",
      issuedAt: "2026-10-15T08:00:00Z",
      businessDate: date,
      dueAt: "2026-10-20T08:00:00Z",
      lines: [],
      subtotal: 100,
      tax: 16,
      total: 116,
      paid: 0,
    });
    const closed = close(state);
    expect(closed.bills[0]!.paymentStatus).toBe("UNPAID");
    expect(
      closed.paymentOperations!.dayCloses[0]!.snapshot!.dailyReport!.outstandingInvoices,
    ).toEqual([{ id: "unpaid", balanceMinor: 11600 }]);
  });
  it("rolls back draft drawer finalization when financial readiness fails", () => {
    const state = opened();
    state.paymentOperations!.journals.push({
      id: "unbalanced",
      tenantId,
      branchId,
      sourceType: "CASH_MOVEMENT",
      sourceId: "source",
      businessDate: date,
      description: "Unbalanced fixture",
      status: "POSTED",
      lines: [{ accountId: "cash", debitMinor: 10, creditMinor: 0, currency: "KES", metadata: {} }],
      createdAt: "2026-10-15T08:00:00Z",
    });
    const before = structuredClone(state);
    expect(() => close(state)).toThrow(/UNBALANCED_JOURNAL/);
    expect(state).toEqual(before);
  });
  it("attributes an overnight shift to its persisted business day", () => {
    const configuration = createDefaultDemoPlatformState();
    configuration.branches.find((branch) => branch.id === branchId)!.metadata[
      "businessDayCutoffMinutes"
    ] = 240;
    setConfigurationRepositoryForTests(new ConfigurationRepository(configuration));
    vi.setSystemTime(new Date("2026-10-16T00:30:00Z"));
    const state = opened();
    expect(state.paymentOperations!.drawerSessions[0]!.businessDate).toBe(date);
    expect(close(state).paymentOperations!.dayCloses[0]!.businessDate).toBe(date);
  });
  it.each([
    ["Africa/Nairobi", "2026-10-15T00:59:00Z", "2026-10-14"],
    ["Africa/Nairobi", "2026-10-15T01:00:00Z", "2026-10-15"],
    ["America/New_York", "2026-03-08T06:59:00Z", "2026-03-07"],
    ["America/New_York", "2026-03-08T08:00:00Z", "2026-03-08"],
    ["America/New_York", "2026-11-01T06:30:00Z", "2026-10-31"],
    ["America/New_York", "2026-11-01T09:00:00Z", "2026-11-01"],
  ])("uses %s cutoff and DST at %s", (zone, timestamp, expected) => {
    const configuration = createDefaultDemoPlatformState();
    const branch = configuration.branches.find((branch) => branch.id === branchId)!;
    branch.timezone = zone;
    branch.metadata["businessDayCutoffMinutes"] = 240;
    setConfigurationRepositoryForTests(new ConfigurationRepository(configuration));
    vi.setSystemTime(new Date(timestamp));
    const state = opened();
    const closed = closeBusinessDay(state, supervisor, {
      businessDate: expected,
      drawerCounts: [count(state)],
      confirmed: true,
    });
    expect(closed.paymentOperations!.dayCloses[0]!.businessDate).toBe(expected);
  });
  it("reconciles a drawer left open across days on its last day of cash", () => {
    const state = opened("supervisor");
    const float = state.paymentOperations!.cashMovements[0]!;
    state.paymentOperations!.cashMovements.push({
      ...float,
      id: "CASHMOV-later",
      timestamp: "2026-10-17T10:00:00.000Z",
      amountMinor: 0,
    });
    vi.setSystemTime(new Date("2026-10-17T18:00:00Z"));
    // Its opening day cannot take the count: the drawer holds later days' cash.
    expect(() => close(state)).toThrow(/also holds cash from later days/);
    const ended = closeCashierShift(state, supervisor, count(state));
    expect(ended.paymentOperations!.drawerSessions[0]!.businessDate).toBe("2026-10-17");
    const first = closeBusinessDay(ended, supervisor, {
      businessDate: date,
      drawerCounts: [],
      confirmed: true,
    });
    expect(first.paymentOperations!.dayCloses.map((day) => day.businessDate)).toEqual([date]);
    const last = closeBusinessDay(first, supervisor, {
      businessDate: "2026-10-17",
      drawerCounts: [],
      confirmed: true,
    });
    const lastDay = last.paymentOperations!.dayCloses.find(
      (day) => day.businessDate === "2026-10-17",
    )!;
    expect(lastDay.status).toBe("CLOSED");
    expect(lastDay.snapshot?.dailyReport?.drawers.map((drawer) => drawer.id)).toEqual([
      ended.paymentOperations!.drawerSessions[0]!.id,
    ]);
  });

  it("keeps a drawer on its own day when it is counted the next morning", () => {
    const state = opened("supervisor");
    vi.setSystemTime(new Date("2026-10-16T08:00:00Z"));
    const ended = closeCashierShift(state, supervisor, count(state));
    expect(ended.paymentOperations!.drawerSessions[0]!.businessDate).toBe(date);
  });

  it("does not let alternate drawer commands close another branch or cashier", () => {
    const state = opened("other-cashier", multi());
    expect(() =>
      applyServerMutation(
        state,
        "closePaymentDrawer",
        {
          input: {
            tenantId,
            drawerSessionId: count(state).drawerSessionId,
            countedCashMinor: 10000,
            confirmed: true,
          },
        },
        cashier,
      ),
    ).toThrow(/another cashier/);
    expect(() =>
      applyServerMutation(
        state,
        "openPaymentDrawer",
        {
          input: {
            tenantId,
            branchId: "another-branch",
            employeeId: cashier.id,
            currency: "KES",
            openingFloatMinor: 0,
          },
        },
        cashier,
      ),
    ).toThrow(/active tenant and branch/);
  });
});
