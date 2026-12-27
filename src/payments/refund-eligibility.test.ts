import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TransactionEngine, createEmptyTransactionState } from "@/lib/transaction-engine";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import { refundableReceiptMinor } from "./refund-eligibility";
import { refundPieces } from "./refund-payout";
import { paymentOrchestrator } from "./payment-orchestrator";
beforeEach(() =>
  setConfigurationRepositoryForTests(new ConfigurationRepository(createDefaultDemoPlatformState())),
);
afterEach(() => setConfigurationRepositoryForTests());
function paid() {
  let state = TransactionEngine.createOrder(createEmptyTransactionState(DEMO_TENANT_ID), {
    tenantId: DEMO_TENANT_ID,
    branchId: DEMO_WESTLANDS_BRANCH_ID,
    branch: DEMO_WESTLANDS_BRANCH_ID,
    cashier: "Cashier",
    customer: "Customer",
    channel: "Dine In",
    lines: [{ id: "meal", name: "Meal", category: "Food", quantity: 1, unitPrice: 100 }],
  });
  state = TransactionEngine.createOpenBill(state, state.orders[0]!.id);
  state = TransactionEngine.recordCashPayment(state, state.bills[0]!.id, {
    received: 100,
    cashier: "Cashier",
    terminal: "Fixture",
  });
  const receipt = state.receipts[0]!;
  expect(receipt).toBeTruthy();
  return {
    state,
    receipt,
    input: {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      branch: receipt.branch,
      receiptId: receipt.id,
      invoiceId: receipt.invoiceId,
      orderId: receipt.orderId,
      amount: 20,
      method: receipt.paymentBreakdown[0]!.method,
      reason: "Wrong item received",
      requestedBy: "Cashier",
      requestedById: "verified-cashier",
      requestKey: "single-intent",
    },
  };
}
describe("selected-source refund reservations", () => {
  it("reserves exact collected amounts and deduplicates retries without duplicate audit entries", () => {
    const { state, receipt, input } = paid();
    const next = TransactionEngine.requestRefund(state, input);
    expect(refundableReceiptMinor(next, receipt, input.method, "KES")).toBe(8000);
    expect(TransactionEngine.requestRefund(next, input)).toEqual(next);
    expect(() => TransactionEngine.requestRefund(next, { ...input, amount: 30 })).toThrow(
      /identity/,
    );
    expect(() =>
      TransactionEngine.requestRefund(next, { ...input, requestKey: "second", amount: 81 }),
    ).toThrow(/remaining/);
    const approved = TransactionEngine.approveRefund(next, next.refunds[0]!.id, "Verified manager");
    expect(approved.refunds[0]!.status).toBe("APPROVED");
    expect(
      TransactionEngine.approveRefund(approved, approved.refunds[0]!.id, "Verified manager"),
    ).toEqual(approved);
    expect(state.refunds).toHaveLength(0);
  });
  it("requires a different verified employee for an authenticated approval", () => {
    const { state, input } = paid();
    const requested = TransactionEngine.requestRefund(state, input, "Cashier");
    const refund = requested.refunds[0]!;
    expect(() =>
      TransactionEngine.approveRefund(requested, refund.id, "Renamed cashier", {
        id: input.requestedById,
        role: "Manager",
      }),
    ).toThrow(/different employee/);
    const manager = { id: "manager-1", role: "Supervisor" };
    const approved = TransactionEngine.approveRefund(requested, refund.id, "Manager", manager);
    expect(approved.refunds[0]).toMatchObject({
      status: "APPROVED",
      approvedById: manager.id,
      approvedBy: "Manager",
    });
    expect(approved.refunds[0]!.approvedAt).toBeTruthy();
    expect(approved.refunds[0]!.completedAt).toBeUndefined();
    expect(approved.payments).toEqual(requested.payments);
    expect(TransactionEngine.approveRefund(approved, refund.id, "Manager", manager)).toEqual(
      approved,
    );
    const legacy = TransactionEngine.requestRefund(state, { ...input, requestedById: undefined });
    expect(() =>
      TransactionEngine.approveRefund(legacy, legacy.refunds[0]!.id, "Manager", manager),
    ).toThrow(/verified different employee/);
  });

  it("rejects forged sources, wrong methods, invalid amounts and absent reasons", () => {
    const { state, input } = paid();
    for (const changed of [
      { receiptId: "missing" },
      { invoiceId: "other" },
      { orderId: "other" },
      { branchId: "other" },
      { tenantId: "other" },
      { method: "UNCONFIRMED" },
      { amount: 0 },
      { amount: -1 },
      { amount: 100.001 },
      { reason: " " },
      { requestKey: "" },
    ])
      expect(() => TransactionEngine.requestRefund(state, { ...input, ...changed })).toThrow();
    expect(state.refunds).toEqual([]);
  });
  it("ignores injected state, identity and approver fields and never treats pending funds as collected", () => {
    const { state, receipt, input } = paid();
    const injected = { ...input, status: "COMPLETED", id: "forged", approvedBy: "forged" };
    const next = TransactionEngine.requestRefund(state, injected);
    expect(next.refunds[0]).toMatchObject({ status: "REQUESTED" });
    expect(next.refunds[0]!.id).not.toBe("forged");
    expect(next.refunds[0]!.approvedBy).toBeUndefined();
    state.payments[0]!.settlementStatus = "PENDING";
    expect(refundableReceiptMinor(state, receipt, input.method, "KES")).toBe(0);
    expect(() => TransactionEngine.requestRefund(state, input)).toThrow(/remaining/);
  });
  it("does not increase refundable funds through negative legacy reservations", () => {
    const { state, receipt, input } = paid();
    const next = TransactionEngine.requestRefund(state, input);
    next.refunds[0]!.amount = -20;
    expect(refundableReceiptMinor(next, receipt, input.method, "KES")).toBe(10000);
    expect(() => TransactionEngine.approveRefund(next, next.refunds[0]!.id, "Manager")).toThrow();
  });
  it("rejects only the exact pending request with a reason, releases its reservation and deduplicates rejection", () => {
    const { state, receipt, input } = paid();
    const requested = TransactionEngine.requestRefund(state, input);
    const key = requested.refunds[0]!.id;
    expect(() => TransactionEngine.rejectRefund(requested, key, "Manager", " ")).toThrow();
    const rejected = TransactionEngine.rejectRefund(
      requested,
      key,
      "Manager",
      "Not eligible after review",
    );
    expect(rejected.refunds[0]).toMatchObject({
      status: "REJECTED",
      rejectedBy: "Manager",
      rejectionReason: "Not eligible after review",
    });
    expect(refundableReceiptMinor(rejected, receipt, input.method, "KES")).toBe(10000);
    expect(
      TransactionEngine.rejectRefund(rejected, key, "Manager", "Not eligible after review"),
    ).toEqual(rejected);
    expect(() => TransactionEngine.approveRefund(rejected, key, "Manager")).toThrow();
    const approved = TransactionEngine.approveRefund(requested, key, "Manager");
    expect(() => TransactionEngine.rejectRefund(approved, key, "Manager", "Too late")).toThrow();
  });
});

describe("confirmed non-cash collections", () => {
  it("refunds the confirmed M-Pesa allocation before provider settlement without accepting pending evidence", () => {
    let state = TransactionEngine.createOrder(createEmptyTransactionState(DEMO_TENANT_ID), {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      branch: DEMO_WESTLANDS_BRANCH_ID,
      cashier: "Cashier",
      customer: "Customer",
      channel: "Dine In",
      lines: [{ id: "meal", name: "Meal", category: "Food", quantity: 1, unitPrice: 200 }],
    });
    state = TransactionEngine.createOpenBill(state, state.orders[0]!.id);
    const invoice = state.bills[0]!;
    state = paymentOrchestrator.recordReferencedPayment(state, {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      paymentMethodId: "payment-demo-mpesa-till",
      customerReference: "TESTMPESA200",
      merchantReference: invoice.id,
      amountMinor: 20000,
      currency: "KES",
      allocations: [{ invoiceId: invoice.id, amountMinor: 20000 }],
      actor: "Cashier",
      deviceId: "test-pos",
    });
    const receipt = state.receipts[0]!;
    const method = receipt.paymentBreakdown[0]!.method;
    expect(state.payments[0]!.settlementStatus).toBe("PENDING");
    expect(refundableReceiptMinor(state, receipt, method, "KES")).toBe(20000);
    const input = {
      ...paid().input,
      receiptId: receipt.id,
      invoiceId: invoice.id,
      orderId: receipt.orderId,
      branch: receipt.branch,
      method,
      amount: 50,
    };
    const requested = TransactionEngine.requestRefund(state, input);
    expect(refundableReceiptMinor(requested, receipt, method, "KES")).toBe(15000);
    const refund = requested.refunds[0]!;
    const whole = [
      { transactionId: state.paymentOperations!.transactions[0]!.id, amountMinor: 5000 },
    ];
    expect(refundPieces(requested, refund, "KES", "M-Pesa")).toEqual(whole);
    // An older refund without a receipt on it uses the invoice's only receipt, never a guess.
    const older = { ...refund, receiptId: undefined };
    expect(refundPieces(requested, older, "KES", "M-Pesa")).toEqual(whole);
    const twoReceipts = structuredClone(requested);
    twoReceipts.receipts.push({ ...receipt, id: "second" });
    expect(() => refundPieces(twoReceipts, older, "KES", "M-Pesa")).toThrow(/unavailable/);
    const invalid = structuredClone(state);
    invalid.paymentOperations!.transactions[0] = {
      ...invalid.paymentOperations!.transactions[0]!,
      status: "NOT_FOUND",
    };
    expect(refundableReceiptMinor(invalid, receipt, method, "KES")).toBe(0);
    const migrated = structuredClone(state);
    migrated.paymentOperations!.transactions[0] = {
      ...migrated.paymentOperations!.transactions[0]!,
      metadata: { migratedFrom: state.payments[0]!.id },
    };
    expect(refundableReceiptMinor(migrated, receipt, method, "KES")).toBe(0);
    const unallocated = structuredClone(state);
    unallocated.paymentOperations!.allocations[0] = {
      ...unallocated.paymentOperations!.allocations[0]!,
      invoiceId: "other-invoice",
    };
    expect(refundableReceiptMinor(unallocated, receipt, method, "KES")).toBe(0);
    const partial = structuredClone(state);
    partial.paymentOperations!.allocations[0] = {
      ...partial.paymentOperations!.allocations[0]!,
      amountMinor: 12000,
    };
    expect(refundableReceiptMinor(partial, receipt, method, "KES")).toBe(12000);
    const wrongBranch = structuredClone(state);
    wrongBranch.paymentOperations!.transactions[0] = {
      ...wrongBranch.paymentOperations!.transactions[0]!,
      branchId: "other-branch",
    };
    expect(refundableReceiptMinor(wrongBranch, receipt, method, "KES")).toBe(0);
  });
});
