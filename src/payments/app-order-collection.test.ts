import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerActor } from "@/lib/seramet-auth";
import { applyServerMutation } from "@/lib/seramet-repository";
import {
  createEmptyTransactionState,
  TransactionEngine,
  type TransactionState,
} from "@/lib/transaction-engine";
import {
  riderHeldAmount,
  riderOutstandingForOrder,
  riderRemittedForOrder,
} from "@/delivery/delivery-model";
import { appOrderBalance, appOrderBalanceLabel } from "@/payments/app-order-balance";
import {
  invoiceCollectionStatus,
  invoiceDisplayStatus,
  marketplaceSettlementPresentation,
} from "@/lib/invoice-settlement-display";
import { appOrderMoneyTaken } from "@/payments/app-order-return";
import { custodyLedger } from "@/payments/custody-ledger";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import { allPermissionCodes } from "@/platform/permissions";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";

const tenantId = DEMO_TENANT_ID;
const branchId = DEMO_WESTLANDS_BRANCH_ID;

const withDrawer = (state: TransactionState) =>
  paymentOrchestrator.openDrawer(state, {
    tenantId,
    branchId,
    employeeId: "drawer-holder",
    openingFloatMinor: 0,
    currency: "KES",
    actor: "drawer-holder",
  });

beforeEach(() => configure());
afterEach(() => setConfigurationRepositoryForTests(undefined));

describe("a delivery-app order that is part prepaid, part pay-on-delivery", () => {
  it("shows what the app owes and what is still to collect", () => {
    const state = appOrder({ total: 950, paidInApp: 350, payOnDelivery: 600 });
    const balance = appOrderBalance(state, state.bills[0]!.id)!;
    expect(balance).toMatchObject({ appOwes: 350, toCollect: 600, collected: 0 });
    expect(invoiceCollectionStatus(state.bills[0]!, state)).toBe("unpaid");
    expect(invoiceDisplayStatus(state.bills[0]!.status, balance, false)).toBe("Cash Due");
    expect(appOrderBalanceLabel(balance)).toMatch(/^Collect \D*600 · App pays \D*350$/);
  });

  it("is cleared at the counter in cash with no rider and no reference", () => {
    const state = appOrder({ total: 950, paidInApp: 350, payOnDelivery: 600 });
    const invoiceId = state.bills[0]!.id;
    const next = applyServerMutation(
      state,
      "recordDirectCompanyCollection",
      { input: collect(state, 60_000, "payment-demo-cash") },
      cashier(),
    );
    expect(appOrderBalance(next, invoiceId)).toMatchObject({
      appOwes: 350,
      toCollect: 0,
      collected: 600,
    });
    expect(appOrderBalanceLabel(appOrderBalance(next, invoiceId)!)).toMatch(/^App pays \D*350$/);
    const obligation = next.paymentOperations!.custodyObligations[0]!;
    expect(obligation).toMatchObject({ status: "REMITTED", remittedMinor: 60_000 });
    expect(obligation.riderName).toBeUndefined();
    expect(next.paymentOperations!.custodyMovements[0]).toMatchObject({
      tender: "CASH",
      fromHolder: "CUSTOMER",
      toHolder: "CASH_DRAWER",
      destinationAccountId: "account-demo-cash",
      amountMinor: 60_000,
    });
    expect(next.paymentOperations!.collections[0]).toMatchObject({
      collectionState: "IN_HAND",
      accountId: "account-demo-cash",
      amountMinor: 60_000,
    });
    // KI-435-APP-CASH-DRAWER: the drawer it went into expects it, once.
    expect(next.paymentOperations!.drawerSessions[0]!.expectedCashMinor).toBe(60_000);
    expect(next.paymentOperations!.cashMovements[0]).toMatchObject({
      type: "SALE",
      amountMinor: 60_000,
      paymentTransactionId: next.paymentOperations!.transactions[0]!.id,
    });
    expect(invoiceCollectionStatus(next.bills[0]!, next)).toBe("paid");
    expect(next.bills[0]!.paymentStatus).toBe("PROVIDER_RECEIVABLE");
    const displayBalance = appOrderBalance(next, invoiceId)!;
    expect(invoiceDisplayStatus(next.bills[0]!.status, displayBalance, false)).toBe("Receivable");
    expect(marketplaceSettlementPresentation(displayBalance, "Glovo", false)).toEqual({
      kind: "single",
      label: "Glovo",
    });
    // The app still owes its own part until its payout is matched.
    expect(next.marketplaceReceivables[0]).toMatchObject({
      status: "PARTIALLY_SETTLED",
      merchantCollectedAmount: 600,
      outstandingAmount: 350,
    });
  });

  it("can be cleared in parts with different payment methods", () => {
    let state = appOrder({ total: 950, paidInApp: 350, payOnDelivery: 600 });
    const invoiceId = state.bills[0]!.id;
    state = applyServerMutation(
      state,
      "recordDirectCompanyCollection",
      { input: collect(state, 40_000, "payment-demo-cash") },
      cashier(),
    );
    expect(appOrderBalance(state, invoiceId)!.toCollect).toBe(200);
    expect(invoiceCollectionStatus(state.bills[0]!, state)).toBe("unpaid");
    expect(
      invoiceDisplayStatus(state.bills[0]!.status, appOrderBalance(state, invoiceId), false),
    ).toBe("Cash Due");
    expect(() =>
      applyServerMutation(
        state,
        "recordDirectCompanyCollection",
        { input: collect(state, 20_000, "payment-demo-mpesa-till") },
        cashier(),
      ),
    ).toThrow(/reference is required/);
    state = applyServerMutation(
      state,
      "recordDirectCompanyCollection",
      { input: { ...collect(state, 20_000, "payment-demo-mpesa-till"), reference: "rkx91" } },
      cashier(),
    );
    expect(appOrderBalance(state, invoiceId)!.toCollect).toBe(0);
    expect(invoiceCollectionStatus(state.bills[0]!, state)).toBe("paid");
    expect(state.paymentOperations!.custodyMovements[0]).toMatchObject({
      tender: "MOBILE_MONEY",
      toHolder: "MOBILE_MONEY_TILL",
      reference: "RKX91",
    });
  });

  it("gives back a part-cash, part-M-Pesa payment, even with cash since switched off", () => {
    let state = appOrder({ total: 950, paidInApp: 350, payOnDelivery: 600 });
    for (const input of [
      collect(state, 40_000, "payment-demo-cash"),
      { ...collect(state, 20_000, "payment-demo-mpesa-till"), reference: "rkx91" },
    ])
      state = applyServerMutation(state, "recordDirectCompanyCollection", { input }, cashier());
    const platform = createDefaultDemoPlatformState();
    platform.paymentMethods.find((method) => method.id === "payment-demo-cash")!.enabled = false;
    setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
    const orderId = state.orders[0]!.id;
    expect(appOrderMoneyTaken(state, orderId)).toEqual({
      amountMinor: 60_000,
      cashMinor: 40_000,
      currency: "KES",
      needsReference: true,
    });
    const next = applyServerMutation(
      state,
      "cancelOrder",
      {
        orderId,
        input: { reason: "Customer refused it", returnMoney: true, returnReference: "rv1" },
      },
      cashier(),
    );
    expect(next.paymentOperations!.drawerSessions[0]!.expectedCashMinor).toBe(0);
    expect(next.paymentOperations!.custodyObligations[0]!.status).toBe("CANCELLED");
    expect(next.paymentOperations!.collections.map((row) => row.collectionState)).toEqual([
      "REVERSED",
      "REVERSED",
    ]);
    expect(appOrderMoneyTaken(next, orderId)).toBeUndefined();
  });

  it("can't gain or lose items once the app is billed for it", () => {
    const state = appOrder({ total: 950, paidInApp: 350, payOnDelivery: 600 });
    const order = state.orders[0]!;
    order.status = "OPEN";
    const draft = {
      tenantId,
      branchId,
      branch: order.branch,
      customer: order.customer,
      channel: order.channel,
      cashier: order.cashier,
      lines: order.lines,
    };
    const extra = { ...order.lines[0]!, id: "L2", name: "Soda", unitPrice: 80 };
    expect(() =>
      TransactionEngine.updateOrderDraft(
        state,
        order.id,
        { ...draft, lines: [...order.lines, extra] },
        "Cashier",
      ),
    ).toThrow(/already booked to the app/);
    expect(
      TransactionEngine.updateOrderDraft(state, order.id, draft, "Cashier").orders[0]!.total,
    ).toBe(950);
  });

  it("refuses more than is left to collect", () => {
    const state = appOrder({ total: 950, paidInApp: 350, payOnDelivery: 600 });
    expect(() =>
      applyServerMutation(
        state,
        "recordDirectCompanyCollection",
        { input: collect(state, 60_100, "payment-demo-cash") },
        cashier(),
      ),
    ).toThrow(/exceeds/);
  });

  it("keeps partial rider handovers distinct from direct payments and app receivables", () => {
    configure("RIDER");
    let state = appOrder({ total: 950, paidInApp: 350, payOnDelivery: 600 });
    state = withRestaurantRider(state);
    state = applyServerMutation(
      state,
      "recordRiderCollection",
      { input: { obligationId: obligationId(state), amountMinor: 40_000, tender: "CASH" } },
      cashier(),
    );
    state = applyServerMutation(
      state,
      "recordDirectCompanyCollection",
      { input: collect(state, 20_000, "payment-demo-cash") },
      cashier(),
    );
    const invoiceId = state.bills[0]!.id;
    // Handovers go into a real, active cash drawer account at this branch.
    state.paymentOperations!.accounts.push({
      id: "account-demo-cash",
      tenantId,
      branchId,
      code: "CASH",
      name: "Cash drawer",
      type: "CASH",
      currency: "KES",
      active: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const balance = () => riderOutstandingForOrder(state, state.orders[0]!);
    const handover = (amountMinor: number) =>
      applyServerMutation(
        state,
        "recordRiderRemittance",
        {
          input: {
            obligationId: obligationId(state),
            amountMinor,
            tender: "CASH",
            toHolder: "CASH_DRAWER",
            destinationAccountId: "account-demo-cash",
          },
        },
        cashier(),
      );
    expect(balance()).toBe(400);
    expect(riderHeldAmount(state, state.orders[0]!)).toBe(400);
    expect(riderRemittedForOrder(state, state.orders[0]!)).toBe(0);
    expect(appOrderBalance(state, invoiceId)).toMatchObject({ appOwes: 350, toCollect: 0 });
    expect(() => handover(40_001)).toThrow(/exceeds/);

    const before = state.paymentOperations!.transactions.length;
    state = handover(15_000);
    expect(balance()).toBe(250);
    expect(riderRemittedForOrder(state, state.orders[0]!)).toBe(150);
    expect(state.paymentOperations!.custodyMovements[0]).toMatchObject({
      fromHolder: "RIDER",
      toHolder: "CASH_DRAWER",
      amountMinor: 15_000,
    });
    expect(() => handover(25_001)).toThrow(/exceeds/);

    state = handover(25_000);
    expect(balance()).toBe(0);
    expect(riderRemittedForOrder(state, state.orders[0]!)).toBe(400);
    expect(state.paymentOperations!.transactions.length).toBe(before);
    expect(appOrderBalance(state, invoiceId)).toMatchObject({ appOwes: 350, toCollect: 0 });
    // The drawer holds what the customer paid here and what the rider brought back.
    expect(state.paymentOperations!.drawerSessions[0]!.expectedCashMinor).toBe(60_000);
    // Everything the rider held is handed over, so any further handover is refused.
    expect(() => handover(1)).toThrow();
  });

  it("holds money against a rider only where the channel says riders carry it", () => {
    const state = appOrder({ total: 950, paidInApp: 0, payOnDelivery: 950 });
    const riderCollection = {
      input: { obligationId: obligationId(state), amountMinor: 95_000, tender: "CASH" },
    };
    expect(() =>
      applyServerMutation(state, "recordRiderCollection", riderCollection, cashier()),
    ).toThrow(/Riders do not carry money/);

    configure("RIDER");
    const held = applyServerMutation(
      withRestaurantRider(state),
      "recordRiderCollection",
      riderCollection,
      cashier(),
    );
    expect(held.paymentOperations!.custodyMovements[0]).toMatchObject({
      toHolder: "RIDER",
      amountMinor: 95_000,
    });
  });
});

describe("a cash-only delivery-app order", () => {
  it("displays paid only after the collection settles its receivable", () => {
    const state = appOrder({ total: 600, paidInApp: 0, payOnDelivery: 600 });
    const invoiceId = state.bills[0]!.id;
    expect(
      invoiceDisplayStatus(state.bills[0]!.status, appOrderBalance(state, invoiceId), false),
    ).toBe("Cash Due");
    const next = applyServerMutation(
      state,
      "recordDirectCompanyCollection",
      { input: collect(state, 60_000, "payment-demo-cash") },
      cashier(),
    );
    const settled = next.marketplaceReceivables[0]!.status === "SETTLED";
    expect(settled).toBe(true);
    expect(
      invoiceDisplayStatus(next.bills[0]!.status, appOrderBalance(next, invoiceId), settled),
    ).toBe("PAID");
    expect(next.marketplaceReceivables[0]!.outstandingAmount).toBe(0);
  });
});

describe("a fully prepaid delivery-app order", () => {
  it("has nothing to collect and is owed by the app", () => {
    const state = appOrder({ total: 950, paidInApp: 950, payOnDelivery: 0 });
    const balance = appOrderBalance(state, state.bills[0]!.id)!;
    expect(balance).toMatchObject({ appOwes: 950, toCollect: 0 });
    expect(invoiceCollectionStatus(state.bills[0]!, state)).toBe("paid");
    expect(state.bills[0]!.paymentStatus).toBe("PROVIDER_RECEIVABLE");
    expect(balance.obligationId).toBeUndefined();
    expect(appOrderBalanceLabel(balance)).toMatch(/^App pays \D*950$/);
  });
});

function configure(cashHandledBy?: "COUNTER" | "RIDER") {
  const platform = createDefaultDemoPlatformState();
  if (cashHandledBy) {
    const channel = platform.orderChannels.find((row) => row.displayName === "Glovo")!;
    channel.metadata = {
      ...channel.metadata,
      deliverySettings: {
        fulfilment: "RESTAURANT",
        beneficiary: "BUSINESS",
        allowManual: false,
        cashHandledBy,
        rates: [],
      },
    };
  }
  setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
}

function appOrder(input: { total: number; paidInApp: number; payOnDelivery: number }) {
  let state: TransactionState = TransactionEngine.createOrder(
    withDrawer(createEmptyTransactionState(tenantId)),
    {
      tenantId,
      branchId,
      branch: "Westlands",
      customer: "App customer",
      channel: "Glovo",
      cashier: "Glovo",
      lines: [
        { id: "L1", name: "Chicken wrap", category: "Main", quantity: 1, unitPrice: input.total },
      ],
    },
    "OPEN",
  );
  const orderId = state.orders[0]!.id;
  state = TransactionEngine.recordMarketplaceReceivable(state, orderId, {
    connectionId: "connection-demo-glovo",
    providerId: "glovo",
    externalOrderId: "G-48213",
    currency: "KES",
    externallyCollectedAmount: input.paidInApp,
    receivableAccount: "account-demo-marketplace-receivable",
  });
  if (input.payOnDelivery > 0) {
    state = custodyLedger.createObligation(state, {
      tenantId,
      branchId,
      orderId,
      connectionId: "connection-demo-glovo",
      providerId: "glovo",
      externalOrderId: "G-48213",
      currency: "KES",
      collectionMode: input.paidInApp > 0 ? "MIXED" : "CASH_DUE",
      amountDueMinor: input.payOnDelivery * 100,
      merchantAmountDueMinor: input.payOnDelivery * 100,
      custodyAccountId: "account-demo-rider-custody",
    });
  }
  return state;
}

// The restaurant's own rider delivers this app order, so money can be held against that rider.
function withRestaurantRider(state: TransactionState) {
  const next = structuredClone(state);
  const order = next.orders[0]!;
  order.externalSource = { ...order.externalSource!, fulfilmentType: "OWN_DELIVERY" };
  return custodyLedger.assignRider(next, {
    tenantId,
    orderId: order.id,
    riderId: "rider-test",
    riderName: "Test rider",
  });
}

function obligationId(state: TransactionState) {
  return state.paymentOperations!.custodyObligations[0]!.id;
}

function collect(state: TransactionState, amountMinor: number, paymentMethodId: string) {
  return { obligationId: obligationId(state), amountMinor, paymentMethodId };
}

function cashier(): ServerActor {
  return {
    id: "user-demo-amina",
    name: "Amina",
    tenantId,
    roleIds: ["cashier"],
    permissions: [...allPermissionCodes],
    assignedBranchIds: [branchId],
    assignedBranches: [{ id: branchId, name: "Westlands" }],
    branchScope: { type: "BRANCH" },
    branchId,
    branch: "Westlands",
    role: "Cashier",
  } as ServerActor;
}
