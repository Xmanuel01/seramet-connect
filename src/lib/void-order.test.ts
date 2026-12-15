import { beforeEach, describe, expect, it } from "vitest";
import { voidOrder } from "./void-order";
import {
  TransactionEngine,
  createEmptyTransactionState,
  transactionMetrics,
} from "./transaction-engine";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import type { ServerActor } from "./seramet-auth";
import { permissions } from "@/platform/permissions";
let actor: ServerActor;
beforeEach(() => {
  const config = createDefaultDemoPlatformState();
  setConfigurationRepositoryForTests(new ConfigurationRepository(config));
  actor = {
    id: "manager",
    name: "Manager",
    tenantId: DEMO_TENANT_ID,
    branchId: DEMO_WESTLANDS_BRANCH_ID,
    branch: config.branches.find((branch) => branch.id === DEMO_WESTLANDS_BRANCH_ID)!.name,
    role: "Branch Manager",
    permissions: [permissions.ordersCancel],
  } as ServerActor;
});
function fixture() {
  let state = TransactionEngine.createOrder(
    createEmptyTransactionState(DEMO_TENANT_ID),
    {
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      branch: actor.branch,
      customer: "Guest",
      cashier: "Cashier",
      channel: "DINE_IN",
      lines: [
        {
          id: "a",
          name: "Tea",
          category: "Drinks",
          quantity: 2,
          unitPrice: 100,
          productionStation: "KITCHEN",
        },
        {
          id: "b",
          name: "Lunch",
          category: "Main",
          quantity: 1,
          unitPrice: 500,
          productionStation: "KITCHEN",
        },
      ],
    },
    "OPEN",
  );
  state = TransactionEngine.sendToKitchen(state, state.orders[0]!.id, actor.name);
  return TransactionEngine.createOpenBill(state, state.orders[0]!.id);
}
describe("audited voids", () => {
  it("refuses an invoice target when its order has sibling invoices", () => {
    const state = fixture();
    state.bills.push({ ...structuredClone(state.bills[0]!), id: "sibling" });
    expect(() =>
      voidOrder(state, { invoiceId: state.bills[0]!.id, reason: "Wrong invoice" }, actor),
    ).toThrow(/multiple invoices/);
    expect(state.bills.every((bill) => bill.status === "OPEN")).toBe(true);
  });
  it("uses a three-decimal recorded currency instead of the tenant default", () => {
    const state = fixture();
    for (const record of [state.orders[0]!, state.bills[0]!]) {
      record.lines[0]!.unitPrice = 1.234;
      record.lines[1]!.unitPrice = 5.678;
      record.subtotal = 8.146;
      record.tax = 0;
      record.total = 8.146;
      record.financialComponents = {
        version: 1,
        currency: "JOD",
        grossSalesMinor: 8146,
        discountsMinor: 0,
        netSalesMinor: 8146,
        serviceChargeMinor: 0,
        taxMinor: 0,
        totalMinor: 8146,
      };
    }
    const next = voidOrder(
      state,
      { invoiceId: state.bills[0]!.id, lineIds: ["a"], reason: "Item not wanted" },
      actor,
    );
    expect(next.bills[0]).toMatchObject({
      total: 5.678,
      financialComponents: { currency: "JOD", totalMinor: 5678 },
    });
  });

  it("keeps delivery charges when only food items are voided", () => {
    const state = fixture();
    for (const record of [state.orders[0]!, state.bills[0]!]) {
      record.subtotal = 800;
      record.total = 800;
      record.financialComponents = {
        version: 1,
        currency: "KES",
        grossSalesMinor: 70000,
        discountsMinor: 0,
        netSalesMinor: 70000,
        serviceChargeMinor: 0,
        taxMinor: 0,
        deliveryChargeMinor: 10000,
        deliveryPayableMinor: 10000,
        totalMinor: 80000,
      };
    }
    const next = voidOrder(
      state,
      { invoiceId: state.bills[0]!.id, lineIds: ["a"], reason: "Mistake" },
      actor,
    );
    expect(next.bills[0]).toMatchObject({
      total: 600,
      financialComponents: {
        netSalesMinor: 50000,
        deliveryChargeMinor: 10000,
        deliveryPayableMinor: 10000,
        totalMinor: 60000,
      },
    });
  });
  it("selecting every item voids the invoice, including after billing", () => {
    const state = fixture();
    state.orders[0]!.status = "BILL_REQUESTED";
    const next = voidOrder(
      state,
      { invoiceId: state.bills[0]!.id, lineIds: ["a", "b"], reason: "Duplicate" },
      actor,
    );
    expect(next.bills[0]!.status).toBe("VOID");
    expect(transactionMetrics(next).outstanding).toBe(0);
    expect(next.orders[0]!.status).toBe("CANCELLED");
    expect(next.productionAmendments[0]!.type).toBe("CANCEL_ITEM");
  });

  it("voids items atomically across order, invoice, kitchen and audit", () => {
    const state = fixture();
    const next = voidOrder(
      state,
      { invoiceId: state.bills[0]!.id, lineIds: ["a"], reason: "Customer changed order" },
      actor,
    );
    expect(next.orders[0]!.total).toBe(500);
    expect(next.bills[0]!.total).toBe(500);
    expect(next.bills[0]!.financialComponents?.totalMinor).toBe(50000);
    expect(next.productionAmendments[0]).toMatchObject({
      type: "CANCEL_ITEM",
      reason: "Customer changed order",
    });
    expect(next.auditEvents[0]!.action).toBe("Voided items");
    expect(state.orders[0]!.total).toBe(700);
  });
  it("removes a sent item before billing without changing the order identity", () => {
    const state = fixture();
    state.bills = [];
    const original = state.orders[0]!;
    original.status = "SENT_TO_KITCHEN";
    const next = voidOrder(
      state,
      { orderId: original.id, lineIds: ["a"], reason: "Item unavailable" },
      actor,
    );
    expect(next.orders[0]).toMatchObject({
      id: original.id,
      total: 500,
      lines: [expect.objectContaining({ id: "b" })],
    });
    expect(next.bills).toHaveLength(0);
    expect(next.productionAmendments[0]).toMatchObject({
      orderId: original.id,
      type: "CANCEL_ITEM",
      reason: "Item unavailable",
      lines: [expect.objectContaining({ id: "a", productionStatus: "CANCELLED" })],
    });
    expect(next.auditEvents[0]).toMatchObject({
      action: "Voided items",
      record: original.id,
      after: "Item unavailable",
    });
    expect(state.orders[0]!.lines).toHaveLength(2);
  });

  it("voids the entire invoice and cancels its source order", () => {
    const state = fixture();
    const next = voidOrder(
      state,
      { invoiceId: state.bills[0]!.id, reason: "Duplicate invoice" },
      actor,
    );
    expect(next.bills[0]!.status).toBe("VOID");
    expect(transactionMetrics(next).outstanding).toBe(0);
    expect(next.orders[0]!.status).toBe("CANCELLED");
    expect(next.productionAmendments[0]!.lines).toHaveLength(2);
  });
  it("rejects unauthorized, stale, paid and cross-branch voids", () => {
    const state = fixture();
    const input = { orderId: state.orders[0]!.id, reason: "Mistake" };
    expect(() => voidOrder(state, input, { ...actor, permissions: [] })).toThrow(/permission/);
    expect(() => voidOrder(state, { ...input, reason: " " }, actor)).toThrow(/reason/);
    expect(() => voidOrder(state, { ...input, lineIds: ["missing"] }, actor)).toThrow(/valid/);
    expect(() => voidOrder(state, input, { ...actor, branchId: "other" })).toThrow(/branch/);
    state.bills[0]!.paid = 1;
    expect(() => voidOrder(state, input, actor)).toThrow(/refunds/);
  });
  it("retains discounts and taxes in the recorded proportions", () => {
    const state = fixture();
    for (const record of [state.orders[0]!, state.bills[0]!]) {
      record.subtotal = 630;
      record.tax = 63;
      record.total = 693;
      record.financialComponents = {
        version: 1,
        currency: "KES",
        grossSalesMinor: 70000,
        discountsMinor: 7000,
        netSalesMinor: 63000,
        serviceChargeMinor: 0,
        taxMinor: 6300,
        totalMinor: 69300,
      };
    }
    const next = voidOrder(
      state,
      { invoiceId: state.bills[0]!.id, lineIds: ["a"], reason: "Mistake" },
      actor,
    );
    expect(next.bills[0]).toMatchObject({ total: 495, subtotal: 450, tax: 45 });
    expect(next.bills[0]!.financialComponents).toMatchObject({
      grossSalesMinor: 50000,
      discountsMinor: 5000,
      taxMinor: 4500,
    });
  });
});
