import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyTransactionState,
  TransactionEngine,
  type TransactionState,
} from "@/lib/transaction-engine";
import type { ServerActor } from "@/lib/seramet-auth";
import { applyServerMutation } from "@/lib/seramet-repository";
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
import { paymentOrchestrator } from "./payment-orchestrator";
import { configureClosing } from "./daily-closing";
import { drawerForCashSale } from "./cash-drawer-selection";

const tenantId = DEMO_TENANT_ID;
const branchId = DEMO_WESTLANDS_BRANCH_ID;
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
const cashierA: ServerActor = {
  ...supervisor,
  id: "cashier-a",
  name: "Cashier A",
  permissions: [permissions.cashOpen, permissions.cashClose, permissions.cashAdjust],
};
const cashierB: ServerActor = { ...cashierA, id: "cashier-b", name: "Cashier B" };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-15T09:00:00Z"));
  setConfigurationRepositoryForTests(new ConfigurationRepository(createDefaultDemoPlatformState()));
});
afterEach(() => {
  vi.useRealTimers();
  setConfigurationRepositoryForTests();
});

function open(state: TransactionState, employeeId: string, floatMinor = 10000) {
  return paymentOrchestrator.openDrawer(state, {
    tenantId,
    branchId,
    employeeId,
    openingFloatMinor: floatMinor,
    currency: "KES",
    actor: employeeId,
  });
}
const drawerOf = (state: TransactionState, employeeId: string) =>
  state.paymentOperations!.drawerSessions.find((drawer) => drawer.employeeId === employeeId)!;
const move = (
  state: TransactionState,
  actor: ServerActor,
  input: { drawerSessionId: string; type: string; amountMinor: number; reason: string },
) => applyServerMutation(state, "recordDrawerCashMovement", input, actor);

describe("cash in and out of a drawer", () => {
  it("records safe drops, payouts, petty cash and cash in against expected cash", () => {
    let state = open(createEmptyTransactionState(tenantId), cashierA.id);
    const drawerSessionId = drawerOf(state, cashierA.id).id;
    state = move(state, cashierA, {
      drawerSessionId,
      type: "PAID_IN",
      amountMinor: 5000,
      reason: "Change float top-up",
    });
    state = move(state, cashierA, {
      drawerSessionId,
      type: "CASH_DROP",
      amountMinor: 8000,
      reason: "Midday safe drop",
    });
    // A cashier's pay-out and petty cash wait for a supervisor (no approval limit set).
    const approve = (current: TransactionState) =>
      applyServerMutation(
        current,
        "decideDrawerPayout",
        {
          requestId: current.paymentOperations!.cashRequests!.find(
            (row) => row.status === "PENDING",
          )!.id,
          decision: "APPROVE",
        },
        supervisor,
      );
    state = move(state, cashierA, {
      drawerSessionId,
      type: "PAID_OUT",
      amountMinor: 3000,
      reason: "Supplier delivery - charcoal",
    });
    expect(drawerOf(state, cashierA.id).expectedCashMinor).toBe(7000);
    state = approve(state);
    state = move(state, cashierA, {
      drawerSessionId,
      type: "PETTY_CASH",
      amountMinor: 1000,
      reason: "Cleaning supplies",
    });
    state = approve(state);
    // 10,000 float + 5,000 in - 8,000 drop - 3,000 paid out - 1,000 petty cash.
    expect(drawerOf(state, cashierA.id).expectedCashMinor).toBe(3000);
    const recorded = state.paymentOperations!.cashMovements.filter(
      (movement) => !["OPENING_FLOAT", "SALE"].includes(movement.type),
    );
    expect(recorded.map((movement) => [movement.type, movement.reason])).toEqual([
      ["PETTY_CASH", "Cleaning supplies"],
      ["PAID_OUT", "Supplier delivery - charcoal"],
      ["CASH_DROP", "Midday safe drop"],
      ["PAID_IN", "Change float top-up"],
    ]);
    expect(recorded.find((movement) => movement.type === "CASH_DROP")?.approvedBy).toBe(
      "Cashier A",
    );
    expect(recorded.find((movement) => movement.type === "PAID_IN")?.approvedBy).toBeUndefined();
    expect(recorded.find((movement) => movement.type === "PAID_OUT")).toMatchObject({
      actor: "Cashier A",
      approvedBy: "Supervisor",
    });
  });

  it("requires a reason, a positive amount, an allowed type and enough cash", () => {
    const state = open(createEmptyTransactionState(tenantId), cashierA.id);
    const drawerSessionId = drawerOf(state, cashierA.id).id;
    const base = { drawerSessionId, type: "CASH_DROP", amountMinor: 1000, reason: "Safe drop" };
    expect(() => move(state, cashierA, { ...base, reason: " " })).toThrow(/what the cash was for/);
    expect(() => move(state, cashierA, { ...base, amountMinor: 0 })).toThrow(/greater than zero/);
    expect(() => move(state, cashierA, { ...base, amountMinor: 12.5 })).toThrow(
      /greater than zero/,
    );
    expect(() => move(state, cashierA, { ...base, type: "CORRECTION" })).toThrow(/Choose/);
    expect(() => move(state, cashierA, { ...base, type: "SALE" })).toThrow(/Choose/);
    expect(() => move(state, cashierA, { ...base, amountMinor: 10001 })).toThrow(
      /does not hold that much cash/,
    );
    expect(() => move(state, cashierA, { ...base, drawerSessionId: "missing" })).toThrow(
      /not found/,
    );
  });

  it("keeps each cashier to their own drawer unless a supervisor records it", () => {
    let state = open(createEmptyTransactionState(tenantId), cashierA.id);
    state = open(state, cashierB.id);
    const drawerA = drawerOf(state, cashierA.id).id;
    const request = {
      drawerSessionId: drawerA,
      type: "CASH_DROP",
      amountMinor: 1000,
      reason: "Safe drop",
    };
    expect(() => move(state, cashierB, request)).toThrow(/another cashier's drawer/);
    const next = move(state, supervisor, request);
    expect(drawerOf(next, cashierA.id).expectedCashMinor).toBe(9000);
    expect(drawerOf(next, cashierB.id).expectedCashMinor).toBe(10000);
  });

  it("rejects a drawer in another branch or one that is closed", () => {
    let state = open(createEmptyTransactionState(tenantId), cashierA.id);
    const drawer = drawerOf(state, cashierA.id);
    const otherBranch = { ...cashierA, branchId: "another-branch" };
    expect(() =>
      move(state, otherBranch, {
        drawerSessionId: drawer.id,
        type: "PAID_IN",
        amountMinor: 100,
        reason: "Top up",
      }),
    ).toThrow(/not found in the active branch/);
    state = paymentOrchestrator.closeDrawer(state, {
      tenantId,
      drawerSessionId: drawer.id,
      countedCashMinor: 10000,
      actor: cashierA.id,
    });
    expect(() =>
      move(state, cashierA, {
        drawerSessionId: drawer.id,
        type: "PAID_IN",
        amountMinor: 100,
        reason: "Top up",
      }),
    ).toThrow(/not found in the active branch/);
  });
});

describe("which drawer a cash sale goes to", () => {
  it("uses the signed-in cashier's own drawer when several are open", () => {
    let state = open(createEmptyTransactionState(tenantId), cashierA.id);
    state = open(state, cashierB.id);
    expect(
      drawerForCashSale(state, { tenantId, branchId, cashierId: cashierA.id }).employeeId,
    ).toBe(cashierA.id);
    expect(
      drawerForCashSale(state, { tenantId, branchId, cashierId: cashierB.id }).employeeId,
    ).toBe(cashierB.id);
  });

  it("uses the shared drawer under supervisor-led closing", () => {
    const state = open(createEmptyTransactionState(tenantId), supervisor.id);
    expect(
      drawerForCashSale(state, { tenantId, branchId, cashierId: cashierA.id }).employeeId,
    ).toBe(supervisor.id);
  });

  it("requires the cashier's own drawer under cashier-shift closing", () => {
    let state = configureClosing(createEmptyTransactionState(tenantId), supervisor, {
      branchId,
      mode: "MULTI_CASHIER_SHIFTS",
      materialVarianceMinor: 50000,
      recipientUserIds: [],
    });
    state = open(state, cashierA.id);
    expect(() => drawerForCashSale(state, { tenantId, branchId, cashierId: cashierB.id })).toThrow(
      /Open a cash drawer for yourself/,
    );
    expect(
      drawerForCashSale(state, { tenantId, branchId, cashierId: cashierA.id }).employeeId,
    ).toBe(cashierA.id);
  });

  it("asks for a drawer when none is open", () => {
    expect(() =>
      drawerForCashSale(createEmptyTransactionState(tenantId), {
        tenantId,
        branchId,
        cashierId: cashierA.id,
      }),
    ).toThrow(/Open a cash drawer before collecting cash/);
  });
});

describe("settling an invoice in cash", () => {
  it("books the cash to the signed-in cashier's drawer under their own name", () => {
    let state = open(createEmptyTransactionState(tenantId), cashierA.id);
    state = open(state, cashierB.id);
    state = TransactionEngine.createOrder(
      state,
      {
        tenantId,
        branchId,
        branch: "Westlands",
        customer: "Walk-in",
        channel: "DINE_IN",
        cashier: "Cashier A",
        waiter: "Cashier A",
        lines: [
          {
            id: "line-1",
            name: "Item",
            category: "Cat",
            quantity: 1,
            unitPrice: 100,
            productionStation: "NONE",
          },
        ],
      },
      "OPEN",
    );
    const order = state.orders[0]!;
    state = TransactionEngine.sendToKitchen(state, order.id, "Cashier A");
    state = TransactionEngine.requestBill(state, order.id, "Cashier A");
    const bill = state.bills.find((candidate) => candidate.orderIds.includes(order.id))!;
    const paid = applyServerMutation(
      state,
      "settleInvoice",
      {
        input: {
          tenantId,
          invoiceId: bill.id,
          paymentMethodId: "payment-demo-cash",
          amount: bill.total,
          // A browser-supplied name must not replace the signed-in cashier.
          cashier: "Someone Else",
        },
      },
      cashierA,
    );
    const sale = paid.paymentOperations!.cashMovements.find(
      (movement) => movement.type === "SALE",
    )!;
    expect(sale.drawerSessionId).toBe(drawerOf(paid, cashierA.id).id);
    expect(sale.actor).toBe("Cashier A");
    expect(drawerOf(paid, cashierB.id).expectedCashMinor).toBe(10000);
  });
});
