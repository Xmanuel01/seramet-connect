import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEmptyTransactionState, type TransactionState } from "@/lib/transaction-engine";
import { PaymentReferenceError } from "@/payments/payment-reference";
import { SettlementService } from "@/payments/settlement-service";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID as tenantId,
  DEMO_WESTLANDS_BRANCH_ID as branchId,
} from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";

let platform: ReturnType<typeof createDefaultDemoPlatformState>;
beforeEach(() => {
  platform = createDefaultDemoPlatformState();
  // As at a restaurant that types its codes: no M-Pesa connection.
  for (const method of platform.paymentMethods) delete method.providerConnectionId;
  setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
});
afterEach(() => setConfigurationRepositoryForTests());

function openBills(count: number) {
  const state = createEmptyTransactionState(tenantId);
  const stamp = "2026-12-30T10:00:00.000Z";
  for (let index = 1; index <= count; index += 1) {
    const shared = {
      tenantId,
      branchId,
      branch: "Westlands",
      customer: "Guest",
      paymentStatus: "UNPAID" as const,
      businessDate: "2026-12-30",
      lines: [{ id: `l${index}`, name: "Meal", category: "Food", quantity: 1, unitPrice: 100 }],
      subtotal: 100,
      tax: 0,
      total: 100,
    };
    state.orders.push({
      ...shared,
      id: `order-${index}`,
      channel: "DINE_IN",
      cashier: "cashier",
      status: "BILL_REQUESTED",
      createdAt: stamp,
      updatedAt: stamp,
    });
    state.bills.push({
      ...shared,
      id: `BILL-${index}`,
      orderIds: [`order-${index}`],
      status: "OPEN",
      issuedAt: stamp,
      dueAt: stamp,
      paid: 0,
    });
  }
  return state;
}
const pay = (state: TransactionState, invoiceId: string, category: string, reference: string) =>
  new SettlementService().settle(state, {
    tenantId,
    invoiceId,
    paymentMethodId: platform.paymentMethods.find(
      (row) => row.category === category && row.enabled && !row.metadata["providerOperation"],
    )!.id,
    amount: 100,
    reference,
    cashier: "cashier",
  });

describe("a payment code typed without a connected provider", () => {
  it.each(["DIGITAL_WALLET", "BANK_TRANSFER"])("pays one bill only (%s)", (category) => {
    const paid = pay(openBills(2), "BILL-1", category, "TLU4K2X9QP");
    expect(paid.bills.find((bill) => bill.id === "BILL-1")!.status).toBe("PAID");
    for (const again of ["TLU4K2X9QP", "tlu4k2x9qp", " TLU4-K2X9 QP "])
      expect(() => pay(paid, "BILL-2", category, again)).toThrow(PaymentReferenceError);
    expect(() => pay(paid, "BILL-2", category, "TLU4K2X9QP")).toThrow(/already paid BILL-1/);
    expect(
      pay(paid, "BILL-2", category, "TLU4K2X9QR").bills.find((bill) => bill.id === "BILL-2")!
        .status,
    ).toBe("PAID");
  });

  it("may be its last three characters, refused for another bill the same day", () => {
    const paid = pay(openBills(2), "BILL-1", "DIGITAL_WALLET", "9QP");
    expect(paid.bills.find((bill) => bill.id === "BILL-1")!.status).toBe("PAID");
    expect(() => pay(paid, "BILL-2", "DIGITAL_WALLET", "9qp")).toThrow(/type more of its code/);
    // Another payment ending the same way: one more character tells them apart.
    expect(() => pay(paid, "BILL-2", "DIGITAL_WALLET", "X9QP")).not.toThrow();
  });

  it("can end like one from an earlier day, but a whole code never pays twice", () => {
    const aged = (reference: string, category = "DIGITAL_WALLET") => {
      const paid = pay(openBills(2), "BILL-1", category, reference);
      const occurredAt = new Date(Date.now() - 25 * 60 * 60 * 1_000).toISOString();
      paid.paymentOperations!.transactions = paid.paymentOperations!.transactions.map((row) => ({
        ...row,
        occurredAt,
      }));
      return paid;
    };
    expect(() => pay(aged("9QP"), "BILL-2", "DIGITAL_WALLET", "9QP")).not.toThrow();
    expect(() => pay(aged("TLU4K2X9QP"), "BILL-2", "DIGITAL_WALLET", "TLU4K2X9QP")).toThrow(
      /already paid BILL-1/,
    );
    // Only M-Pesa codes are shortened: a bank reference stays used.
    expect(() => pay(aged("FT123", "BANK_TRANSFER"), "BILL-2", "BANK_TRANSFER", "FT123")).toThrow(
      /already paid BILL-1/,
    );
  });

  it("can be used again once the first payment was reversed", () => {
    const paid = pay(openBills(2), "BILL-1", "DIGITAL_WALLET", "TLU4K2X9QP");
    paid.paymentOperations!.transactions = paid.paymentOperations!.transactions.map((row) => ({
      ...row,
      status: "REVERSED" as const,
    }));
    expect(() => pay(paid, "BILL-2", "DIGITAL_WALLET", "TLU4K2X9QP")).not.toThrow();
  });
});
