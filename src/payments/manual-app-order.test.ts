import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerActor } from "@/lib/seramet-auth";
import { applyServerMutation } from "@/lib/seramet-repository";
import {
  createEmptyTransactionState,
  TransactionEngine,
  type OrderDraft,
  type TransactionState,
} from "@/lib/transaction-engine";
import { withRiderDelivery } from "@/delivery/delivery-charge";
import { customerPaymentMissing, paidInTheApp } from "@/delivery/delivery-model";
import { deliveryRows } from "@/delivery/delivery-list";
import { appOrderBalance } from "@/payments/app-order-balance";
import { similarAppOrder } from "@/payments/manual-app-order";
import { businessDateForTimestamp } from "@/lib/business-date";
import { financialCloseReadiness } from "@/lib/financial-lifecycle";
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

beforeEach(() =>
  setConfigurationRepositoryForTests(new ConfigurationRepository(createDefaultDemoPlatformState())),
);
afterEach(() => setConfigurationRepositoryForTests(undefined));

describe("a delivery-app order typed into the POS", () => {
  it("is booked as owed by the app when it is fully prepaid", () => {
    const next = send({ externalOrderId: "G-1001" });
    const order = next.orders[0]!;
    expect(order.status).toBe("SENT_TO_KITCHEN");
    expect(order.paymentStatus).toBe("PROVIDER_RECEIVABLE");
    expect(order.externalSource).toMatchObject({
      externalOrderId: "G-1001",
      collectionMode: "PLATFORM_PREPAID",
      metadata: { manualEntry: true },
    });
    expect(next.bills).toHaveLength(1);
    expect(next.bills[0]!.status).toBe("PROVIDER_RECEIVABLE");
    // The receivable is booked to a real account, never a display name.
    expect(next.marketplaceReceivables[0]!.receivableAccount).toBe(
      "account-demo-customer-receivable",
    );
    expect(appOrderBalance(next, next.bills[0]!.id)).toMatchObject({ appOwes: 950, toCollect: 0 });
  });

  it("leaves the pay-on-delivery part to be collected", () => {
    const next = send({ externalOrderId: "G-1002", dueOnDeliveryMinor: 60_000 });
    expect(appOrderBalance(next, next.bills[0]!.id)).toMatchObject({
      appOwes: 350,
      toCollect: 600,
    });
    expect(next.orders[0]!.externalSource?.collectionMode).toBe("MIXED");
    // Still to be recorded, even if the record of who holds the cash is missing.
    expect(customerPaymentMissing(next, next.orders[0]!)).toBe(true);
    const unlinked = {
      ...next,
      paymentOperations: { ...next.paymentOperations!, custodyObligations: [] },
    };
    expect(paidInTheApp(unlinked, next.orders[0]!)).toBe(false);
    expect(customerPaymentMissing(unlinked, next.orders[0]!)).toBe(true);
    const collected = applyServerMutation(
      next,
      "recordDirectCompanyCollection",
      {
        input: {
          obligationId: next.orders[0]!.externalSource!.custodyObligationId,
          amountMinor: 60_000,
          paymentMethodId: "payment-demo-cash",
        },
      },
      cashier(),
    );
    expect(appOrderBalance(collected, next.bills[0]!.id)).toMatchObject({
      appOwes: 350,
      toCollect: 0,
    });
  });

  it("needs the app's order number", () => {
    expect(() => send(undefined)).toThrow(/Glovo order number/);
    expect(() => send({ externalOrderId: "  " })).toThrow(/order number/);
  });

  it("refuses the same app order number twice", () => {
    const first = send({ externalOrderId: "G-1003" });
    expect(() => send({ externalOrderId: "g-1003" }, first)).toThrow(/already ORD-/);
  });

  it("notices the same food typed moments ago under another number", () => {
    const first = send({ externalOrderId: "94E1A", dueOnDeliveryMinor: 104_000 });
    const order = first.orders[0]!;
    const typed = {
      branchId,
      channel: order.channel,
      externalOrderId: "94E1b",
      lines: draft().lines,
    };
    const at = Date.parse(order.createdAt);
    expect(similarAppOrder(first.orders, typed, at + 60_000)?.id).toBe(order.id);
    expect(similarAppOrder(first.orders, typed, at + 31 * 60_000)).toBeUndefined();
    const other = typed.lines.map((line) => ({ ...line, quantity: line.quantity + 1 }));
    expect(similarAppOrder(first.orders, { ...typed, lines: other }, at)).toBeUndefined();
    expect(similarAppOrder(first.orders, { ...typed, channel: "OTHER" }, at)).toBeUndefined();
  });

  it("records cash due above the order total as the app's extra, owed to nobody", () => {
    const next = send({ externalOrderId: "G-1004", dueOnDeliveryMinor: 104_000 });
    const order = next.orders[0]!;
    expect(order.total).toBe(1040);
    expect(order.lines.at(-1)).toMatchObject({
      name: "Glovo extra",
      unitPrice: 90,
      quantity: 1,
      productionStation: "NONE",
    });
    expect(order.lines.at(-1)!.productId).toBeUndefined();
    expect(order.financialComponents).toMatchObject({
      netSalesMinor: 104_000,
      totalMinor: 104_000,
    });
    expect(order.externalSource?.collectionMode).toBe("CASH_DUE");
    expect(next.bills[0]!.total).toBe(1040);
    expect(appOrderBalance(next, next.bills[0]!.id)).toMatchObject({
      appOwes: 0,
      toCollect: 1040,
    });
    const collected = applyServerMutation(
      next,
      "recordDirectCompanyCollection",
      {
        input: {
          obligationId: order.externalSource!.custodyObligationId,
          amountMinor: 104_000,
          paymentMethodId: "payment-demo-cash",
        },
      },
      cashier(),
    );
    expect(appOrderBalance(collected, collected.bills[0]!.id)).toMatchObject({
      appOwes: 0,
      toCollect: 0,
    });
  });

  it("stops holding up the day close once it is handed to the rider", () => {
    const next = send({ externalOrderId: "G-1006" });
    const order = next.orders[0]!;
    const scope = {
      tenantId,
      branchId,
      businessDate: order.businessDate ?? businessDateForTimestamp(order.createdAt, "UTC", 0),
      timeZone: "UTC",
      businessDayCutoffMinutes: 0,
    };
    const openOrders = (state: TransactionState) =>
      financialCloseReadiness(state, scope).filter((issue) => issue.code === "OPEN_ORDER");
    expect(openOrders(next).map((issue) => issue.sourceId)).toEqual([order.id]);
    const handed = applyServerMutation(next, "markOrderServed", { orderId: order.id }, cashier());
    expect(handed.orders[0]!.status).toBe("SERVED");
    expect(openOrders(handed)).toEqual([]);
  });

  it("goes to the restaurant's own rider when the app is set up that way", () => {
    const platform = createDefaultDemoPlatformState();
    const glovo = platform.orderChannels.find((row) => row.id === "channel-demo-glovo")!;
    glovo.metadata = { ...glovo.metadata, deliverySettings: withRiderDelivery(undefined, true) };
    setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
    let state = applyServerMutation(
      withDrawer(createEmptyTransactionState(tenantId)),
      "addRider",
      { name: "Test Rider", branchId, branch: branchId, shift: "09:30-22:00" },
      cashier(),
    );
    state = applyServerMutation(
      state,
      "setRiderDuty",
      { employeeId: state.employees[0]!.id, onDuty: true },
      cashier(),
    );
    state = send({ externalOrderId: "G-1010" }, state);
    const orderId = state.orders[0]!.id;
    expect(state.orders[0]!.externalSource?.fulfilmentType).toBe("OWN_DELIVERY");
    const channels = platform.orderChannels;
    const row = () => deliveryRows(state.orders, channels, "KES")[0]!;
    expect(row()).toMatchObject({ carrier: "OWN_DELIVERY", rider: "Unassigned" });
    const step = (action: string, payload: object) => {
      state = applyServerMutation(state, action, { orderId, ...payload }, cashier());
    };
    step("assignDeliveryRider", { rider: "Test Rider" });
    step("markOrderServed", {});
    for (const status of ["PICKED_UP", "OUT_FOR_DELIVERY", "DELIVERED"])
      step("setDeliveryStatus", { status });
    expect(row()).toMatchObject({ rider: "Test Rider", status: "Delivered" });
    // The app took the whole payment, so nobody is asked how the customer paid.
    expect(paidInTheApp(state, state.orders[0]!)).toBe(true);
    expect(customerPaymentMissing(state, state.orders[0]!)).toBe(false);
    // Who carries the food changes nothing about who owes the money.
    expect(appOrderBalance(state, state.bills[0]!.id)).toMatchObject({ appOwes: 950 });
  });

  it("keeps the app's rider when the app delivers, or when nobody chose", () => {
    expect(send({ externalOrderId: "G-1011" }).orders[0]!.externalSource?.fulfilmentType).toBe(
      "PROVIDER_DELIVERY",
    );
  });

  it("is not billed again at the till", () => {
    const next = send({ externalOrderId: "G-1005" });
    const orderId = next.orders[0]!.id;
    expect(() =>
      applyServerMutation(next, "prepareInvoiceForPayment", { orderId }, cashier()),
    ).toThrow(/paid through the app/);
    expect(TransactionEngine.createOpenBill(next, orderId).bills).toHaveLength(1);
  });

  it("refuses extra items once booked to the app", () => {
    const next = send({ externalOrderId: "G-1006" });
    expect(() =>
      applyServerMutation(
        next,
        "upsertAndSendKitchen",
        { orderId: next.orders[0]!.id, draft: draft(), appOrder: { externalOrderId: "G-1006" } },
        cashier(),
      ),
    ).toThrow(/Ring extra items as a new order/);
  });

  it("leaves other channels as ordinary sales", () => {
    const next = applyServerMutation(
      withDrawer(createEmptyTransactionState(tenantId)),
      "upsertAndSendKitchen",
      { draft: { ...draft(), channel: "Dine-In", table: "04" } },
      cashier(),
    );
    expect(next.orders[0]!.externalSource).toBeUndefined();
    expect(next.marketplaceReceivables).toHaveLength(0);
  });
});

function draft(): OrderDraft {
  return {
    tenantId,
    branchId,
    branch: "Westlands",
    customer: "App customer",
    channel: "Glovo",
    cashier: "Amina",
    lines: [
      {
        id: "ln-1",
        productId: "p1",
        name: "Chicken wrap",
        category: "Main Meals",
        quantity: 1,
        unitPrice: 950,
        productionStation: "MAIN KITCHEN",
      },
    ],
  };
}

describe("a scheduled delivery-app order typed into the POS", () => {
  it("waits for the kitchen until prep time before it must be ready", () => {
    const readyBy = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
    const next = send({ externalOrderId: "G-2001", readyBy });
    const order = next.orders[0]!;
    expect(order.status).toBe("HELD");
    expect(order.lines.every((line) => !line.sentAt)).toBe(true);
    // The channel's default kitchen prep for typed-in scheduled orders is 25 minutes.
    expect(order.externalSource).toMatchObject({
      isScheduled: true,
      scheduledReadyAt: readyBy,
      scheduledReleaseAt: new Date(Date.parse(readyBy) - 25 * 60_000).toISOString(),
    });
    // Already accepted on the app's tablet, so the release job picks it up.
    expect(order.externalSource?.metadata["acceptanceConfirmedAt"]).toBeTruthy();
    // The app still owes it from the moment it is booked.
    expect(next.bills[0]!.status).toBe("PROVIDER_RECEIVABLE");
  });

  it("goes straight to the kitchen when prep should already have started", () => {
    const readyBy = new Date(Date.now() + 10 * 60_000).toISOString();
    const order = send({ externalOrderId: "G-2002", readyBy }).orders[0]!;
    expect(order.status).toBe("SENT_TO_KITCHEN");
  });

  it("refuses a ready-by time in the past", () => {
    expect(() =>
      send({ externalOrderId: "G-2003", readyBy: new Date(Date.now() - 60_000).toISOString() }),
    ).toThrow(/later than now/);
  });
});

function send(
  appOrder: { externalOrderId: string; dueOnDeliveryMinor?: number; readyBy?: string } | undefined,
  state: TransactionState = withDrawer(createEmptyTransactionState(tenantId)),
) {
  return applyServerMutation(
    state,
    "upsertAndSendKitchen",
    { draft: draft(), ...(appOrder ? { appOrder } : {}) },
    cashier(),
  );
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

describe("the app's payout file for orders typed into the POS", () => {
  it("matches each order by the app's order number", async () => {
    const { parseDeliveryAppPayout } = await import("@/payments/delivery-app-payout-files");
    const { ReconciliationEngine } = await import("@/payments/reconciliation-engine");
    const booked = send({ externalOrderId: "G-2001" });
    const preview = await parseDeliveryAppPayout(
      [
        "Glovo code,Products price,Glovo commission,Partner payout,Invoice number",
        "g-2001,950.00,-142.50,807.50,GL-1",
        "G-9999,100.00,-15.00,85.00,GL-1",
      ].join("\n"),
      { connectionId: "connection-demo-glovo", currency: "KES" },
    );
    const { state, batch } = new ReconciliationEngine().importSettlement(booked, {
      tenantId,
      branchId,
      importedBy: "Accountant",
      normalized: preview.recognized[0]!,
      alsoMatchConnectionIds: ["manual:channel-demo-glovo"],
    });
    const lines = state.paymentOperations!.settlementLines.filter(
      (line) => line.settlementBatchId === batch.id && line.type === "GROSS_SALE",
    );
    expect(lines.find((line) => line.externalOrderId === "g-2001")?.orderId).toBe(
      booked.orders[0]!.id,
    );
    // An order the restaurant has no record of is flagged, not silently accepted.
    expect(
      state.paymentOperations!.exceptions.some(
        (row) => row.reason === "MISSING_ORDER" && row.detail.includes("G-9999"),
      ),
    ).toBe(true);
  });
});
