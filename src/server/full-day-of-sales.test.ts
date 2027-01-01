import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { ServerActor } from "@/lib/seramet-auth";
import type { TransactionState } from "@/lib/transaction-engine";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import { businessDateForTimestamp } from "@/lib/business-date";
import { billingRecordToPrintOrder } from "@/lib/print-order-adapter";
import { tradingHours } from "@/finance/end-of-day";
import { FinancialLedgerService } from "@/finance/financial-ledger-service";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import {
  holdUnallocatedAsOverpayment,
  overpaymentDaySummary,
  overpaymentName,
} from "@/payments/overpayments";
import { dayMoneyReceived } from "@/payments/day-close-checklist";
import { endOfDay } from "./end-of-day";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

// A whole trading day at one branch, through the same server commands the till, kitchen
// screen, Invoices, Payments and Period Close send: open the drawer, take dine-in, takeaway
// and delivery orders, cook them, bill them, take cash (with change), M-Pesa, card and a
// split payment, cancel one order, move cash in and out of the drawer, refund a sale, and
// close the business day. The closing figures must match what was actually sold and taken.

let db: SqliteD1TestDatabase;
let repo: D1AuthoritativeTransactionRepository;
let businessDate = "";
let command = 0;
const tenantId = `day-${randomUUID()}`;
const branchId = "day-branch";

function summary(state: TransactionState, title: string) {
  const report = endOfDay(state, {
    tenantId,
    branchId,
    branch: branchId,
    businessDate,
    ...tradingHours(businessDate, 240),
    cutoff: 240,
    currency: "KES",
    timeZone: "Africa/Nairobi",
    methods: getConfigurationRepository().listPaymentMethods(tenantId, false),
    users: new Map([[cashier.id, cashier.name]]),
  });
  return report.sections.Summary.find((section) => section.title === title)!;
}

const base = {
  tenantId,
  branchId,
  branch: branchId,
  roleIds: [] as string[],
  assignedBranchIds: [branchId],
  assignedBranches: [{ id: branchId, name: branchId }],
  branchScope: { type: "BRANCH" as const, branchId },
};
const cashier: ServerActor = {
  ...base,
  id: "day-cashier",
  name: "Brian Cashier",
  role: "Cashier",
  permissions: [
    permissions.ordersCreate,
    permissions.ordersUpdate,
    permissions.paymentsCollect,
    permissions.invoicesManage,
    permissions.cashOpen,
    permissions.cashAdjust,
    permissions.paymentsRefundRequest,
  ].filter(Boolean),
};
const chef: ServerActor = {
  ...base,
  id: "day-chef",
  name: "Grace Chef",
  role: "Chef",
  permissions: [permissions.ordersUpdate].filter(Boolean),
};
const supervisor: ServerActor = {
  ...base,
  id: "day-supervisor",
  name: "Peter Supervisor",
  role: "Manager",
  permissions: [...allPermissionCodes],
};

async function run(actor: ServerActor, action: string, payload: unknown) {
  command += 1;
  const result = await repo.commitMutation({
    actor,
    action,
    payload,
    idempotencyKey: `day-${command}`,
    requestHash: `day-hash-${command}`,
    correlationId: `day-correlation-${command}`,
  });
  return result.state;
}

const line = (name: string, unitPrice: number, quantity: number, station = "KITCHEN") => ({
  id: `line-${name}-${randomUUID()}`,
  productId: `product-${name}`,
  name,
  category: "Food",
  quantity,
  unitPrice,
  productionStation: station,
});

function draft(
  channel: string,
  lines: TransactionState["orders"][number]["lines"],
  customer = "Walk-in",
) {
  return { tenantId, branchId, branch: branchId, customer, channel, cashier: cashier.id, lines };
}

/** Till: Place Order (saves the order and sends it to the kitchen). */
async function placeOrder(channel: string, lines: ReturnType<typeof line>[]) {
  const before = (await repo.loadState(tenantId)).orders.map((order) => order.id);
  const state = await run(cashier, "upsertAndSendKitchen", { draft: draft(channel, lines) });
  return state.orders.find((order) => !before.includes(order.id))!;
}

/** Kitchen screen: Start, Ready, Served on every station of the order. */
async function cook(orderId: string) {
  const order = (await repo.loadState(tenantId)).orders.find((row) => row.id === orderId)!;
  // Lines with no production station (NONE) never appear on a kitchen screen.
  const stations = [...new Set(order.lines.map((row) => row.productionStation!))].filter(
    (station) => station && station.trim().toUpperCase() !== "NONE",
  );
  for (const station of stations)
    for (const status of ["IN_PROGRESS", "READY"])
      await run(chef, "setProductionStationStatus", { orderId, station, status });
  await run(chef, "markOrderServed", { orderId });
}

/** Till: Bill (moves the order to Invoices as unpaid). */
async function bill(orderId: string) {
  const state = await repo.loadState(tenantId);
  const order = state.orders.find((row) => row.id === orderId)!;
  const next = await run(cashier, "requestBillWithDraft", {
    orderId,
    draft: {
      ...draft(order.channel, order.lines, order.customer),
      ...(order.table ? { table: order.table } : {}),
    },
  });
  return next.bills.find((row) => row.orderIds.includes(orderId))!;
}

/** Invoices: Settle with one method. Amount in major units, as the dialog sends it. */
function settle(invoiceId: string, paymentMethodId: string, amount: number, reference?: string) {
  return run(cashier, "settleInvoice", {
    input: {
      tenantId,
      invoiceId,
      paymentMethodId,
      amount,
      ...(reference ? { reference } : {}),
      cashier: "name typed in the browser",
    },
  });
}

const minor = (major: number) => Math.round(major * 100);
const drawerOf = (state: TransactionState) =>
  state.paymentOperations!.drawerSessions.find((row) => row.branchId === branchId)!;

beforeEach(async () => {
  db = createMigratedTestDatabase();
  command = 0;
  const stamp = new Date().toISOString();
  businessDate = businessDateForTimestamp(stamp, "Africa/Nairobi", 240);
  const exec = (sql: string, ...values: unknown[]) =>
    db
      .prepare(sql)
      .bind(...values)
      .run();
  await exec(
    "INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
    tenantId,
    tenantId,
    "Day Grill",
    "Day Grill",
    stamp,
    stamp,
  );
  await exec(
    "INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,?,?,?,'Africa/Nairobi',240,1,'{}')",
    tenantId,
    branchId,
    "WEST",
    "Westlands",
  );
  for (const user of [cashier, chef, supervisor]) {
    await exec(
      "INSERT INTO users (tenant_id,id,name,active,payload_json,created_at,updated_at) VALUES (?,?,?,1,'{}',?,?)",
      tenantId,
      user.id,
      user.name,
      stamp,
      stamp,
    );
    await exec(
      "INSERT INTO user_branches (tenant_id,user_id,branch_id) VALUES (?,?,?)",
      tenantId,
      user.id,
      branchId,
    );
  }
  // A small chart of accounts, mapped and approved the way Setup Centre leaves it.
  for (const [key, id, type] of [
    ["CUSTOMER_RECEIVABLE", "receivable", "ASSET"],
    ["SALES_REVENUE", "revenue", "INCOME"],
    ["TAX_PAYABLE", "vat", "LIABILITY"],
    ["SERVICE_CHARGE", "service", "INCOME"],
    ["CASH", "drawer-cash", "CASH"],
    ["PAYMENT_CLEARING", "clearing", "ASSET"],
  ] as const) {
    await exec(
      "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json) VALUES (?,?,?,?,?,'KES',1,'{}')",
      tenantId,
      id,
      id,
      id,
      type,
    );
    await exec(
      "INSERT INTO setup_account_mappings (tenant_id,id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at) VALUES (?,?,'TENANT',?,'REQUIRED',?,'CONFIGURED','APPROVED',?,?)",
      tenantId,
      key,
      key,
      id,
      supervisor.id,
      stamp,
    );
  }
  const methods = [
    { id: "cash", code: "CASH", displayName: "Cash", category: "CASH", requiresReference: false },
    {
      id: "mpesa",
      code: "MPESA",
      displayName: "M-Pesa",
      category: "DIGITAL_WALLET",
      requiresReference: true,
    },
    { id: "card", code: "CARD", displayName: "Card", category: "CARD", requiresReference: true },
  ];
  for (const [index, method] of methods.entries())
    await exec(
      "INSERT INTO payment_methods (tenant_id,id,code,category,active,payload_json) VALUES (?,?,?,?,1,?)",
      tenantId,
      method.id,
      method.code,
      method.category,
      JSON.stringify({
        ...method,
        tenantId,
        enabled: true,
        sortOrder: index + 1,
        requiresCustomer: false,
        supportsRefund: true,
        supportsSplit: true,
        metadata: {},
      }),
    );
  // Two delivery apps, one by a name no code can know.
  for (const [code, displayName] of [
    ["APP_ONE", "Uber Eats"],
    ["APP_TWO", "Chapa Chakula"],
  ])
    await exec(
      "INSERT INTO order_channels (tenant_id,id,code,channel_type,active,payload_json) VALUES (?,?,?,'MARKETPLACE',1,?)",
      tenantId,
      `channel-${code}`,
      code,
      JSON.stringify({
        id: `channel-${code}`,
        tenantId,
        code,
        displayName,
        channelType: "MARKETPLACE",
        enabled: true,
        requiresCustomer: false,
        requiresTable: false,
        requiresAddress: false,
        isExternallyPaid: true,
        sortOrder: 60,
        metadata: { payoutAccounts: { marketplaceReceivableAccountId: "receivable" } },
      }),
    );
  await hydrateSeededTenantsForTests(db, {});
  // Ledger posting on, as in production.
  repo = new D1AuthoritativeTransactionRepository(db, { requireInvoiceLedger: true });
});

afterEach(() => {
  vi.useRealTimers();
  db?.close();
  setConfigurationRepositoryForTests();
});

describe("a full day of sales", () => {
  it("trades through the day and closes it with totals that match the sales", async () => {
    // Morning: the cashier counts KES 5,000 into the drawer.
    let state = await run(cashier, "openPaymentDrawer", {
      input: {
        tenantId,
        branchId,
        employeeId: cashier.id,
        openingFloatMinor: 500_000,
        currency: "KES",
        deviceId: `${branchId}-POS`,
        actor: cashier.name,
      },
    });
    expect(drawerOf(state).status).toBe("OPEN");

    // Orders across the channels a branch runs.
    const takeaway = await placeOrder("TAKEAWAY", [
      line("Nyama Choma", 1200, 1),
      line("Passion Juice", 250, 2, "BAR"),
    ]);
    const dineIn = await placeOrder("DINE_IN", [
      line("Chips Masala", 350, 2),
      line("Bottled Water", 100, 2, "NONE"),
    ]);
    const delivery = await placeOrder("DELIVERY", [line("Nyama Choma", 1200, 2)]);
    const split = await placeOrder("DINE_IN", [line("Pilau", 800, 3)]);
    const mistake = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    for (const order of [takeaway, dineIn, delivery, split]) await cook(order.id);

    // A wrong order is cancelled with a reason before it is billed.
    state = await run(supervisor, "cancelOrder", {
      orderId: mistake.id,
      input: { reason: "Rung up on the wrong table" },
    });
    expect(state.orders.find((row) => row.id === mistake.id)!.status).toBe("CANCELLED");

    // Bills and payments.
    const takeawayBill = await bill(takeaway.id);
    const dineInBill = await bill(dineIn.id);
    const deliveryBill = await bill(delivery.id);
    const splitBill = await bill(split.id);
    // Cash with change: the customer hands over more than the bill.
    state = await settle(takeawayBill.id, "cash", takeawayBill.total + 300);
    state = await settle(dineInBill.id, "mpesa", dineInBill.total, "QHT4K2LM9X");
    state = await settle(deliveryBill.id, "card", deliveryBill.total, "AUTH-482913");
    // One table pays part by M-Pesa and the rest in cash.
    state = await settle(splitBill.id, "mpesa", 1000, "QHT4K2LM9Y");
    state = await settle(splitBill.id, "cash", splitBill.total - 1000);
    for (const id of [takeawayBill.id, dineInBill.id, deliveryBill.id, splitBill.id])
      expect(state.bills.find((row) => row.id === id)!.paymentStatus).toBe("PAID");

    // Cash in and out of the drawer during the day.
    const drawerId = drawerOf(state).id;
    // A pay-out by a cashier waits for a supervisor (cash controls); no limit is set here.
    state = await run(cashier, "recordDrawerCashMovement", {
      drawerSessionId: drawerId,
      type: "PAID_OUT",
      amountMinor: 50_000,
      reason: "Charcoal delivery",
    });
    state = await run(supervisor, "decideDrawerPayout", {
      requestId: state.paymentOperations!.cashRequests![0]!.id,
      decision: "APPROVE",
    });
    state = await run(cashier, "recordDrawerCashMovement", {
      drawerSessionId: drawerId,
      type: "CASH_DROP",
      amountMinor: 200_000,
      reason: "Midday safe drop",
    });

    const cashTaken = takeawayBill.total + (splitBill.total - 1000);
    const expectedCashMinor = 500_000 + minor(cashTaken) - 50_000 - 200_000;
    expect(drawerOf(state).expectedCashMinor).toBe(expectedCashMinor);

    // Evening: the supervisor counts the drawer and closes the day on Period Close.
    state = await run(supervisor, "closeBusinessDay", {
      businessDate,
      drawerCounts: [{ drawerSessionId: drawerId, countedByCurrency: { KES: expectedCashMinor } }],
      confirmed: true,
    });
    const day = state.paymentOperations!.dayCloses.find((row) => row.status === "CLOSED")!;
    const sold = [takeawayBill, dineInBill, deliveryBill, splitBill].reduce(
      (sum, row) => sum + minor(row.total),
      0,
    );
    expect(day.snapshot!.invoicedMinor).toBe(sold);
    expect(day.snapshot!.settledMinor).toBe(sold);
    expect(day.snapshot!.collectedMinor).toBe(sold);
    const persisted = await repo.loadState(tenantId);
    expect(summary(persisted, "Sales summary").rows[0]).toEqual([
      "Gross sales (with tax)",
      { minor: sold },
    ]);
    expect(summary(persisted, "Sales per category").totals?.[0]).toEqual([
      "Gross sales",
      12,
      { minor: sold },
    ]);
    const sales = summary(persisted, "Sales per payment method");
    expect(sales.columns).toEqual(["Payment method", "Transactions", "Amount"]);
    expect(sales.rows).toEqual([
      ["Cash", 2, { minor: minor(cashTaken) }],
      ["M-Pesa", 2, { minor: minor(dineInBill.total + 1000) }],
      ["Card", 1, { minor: minor(deliveryBill.total) }],
    ]);
    expect(sales.totals?.[0]).toEqual(["Total billed", 5, { minor: sold }]);
    expect(summary(persisted, "Payments received (money in)").totals).toEqual([
      ["Total", 5, { minor: sold }],
    ]);
    expect(summary(persisted, "Payments made (money out)").totals).toEqual([
      ["Total", 1, { minor: 50000 }],
    ]);
    expect(day.snapshot!.cashVarianceMinor).toBe(0);
    const tenders = Object.fromEntries(
      day.snapshot!.tenders.map((row) => [row.method, row.amountMinor]),
    );
    expect(tenders).toMatchObject({
      CASH: minor(cashTaken),
      MPESA: minor(dineInBill.total) + 100_000,
      CARD: minor(deliveryBill.total),
    });
  });
});

describe("the end of the day when things go wrong", () => {
  async function openDrawer(actor: ServerActor, floatMinor = 100_000) {
    return run(actor, "openPaymentDrawer", {
      input: {
        tenantId,
        branchId,
        employeeId: actor.id,
        openingFloatMinor: floatMinor,
        currency: "KES",
        deviceId: `${branchId}-POS`,
        actor: actor.name,
      },
    });
  }

  async function paidOrder(methodId: string, reference?: string) {
    const order = await placeOrder("TAKEAWAY", [line("Pilau", 800, 2)]);
    await cook(order.id);
    const invoice = await bill(order.id);
    const state = await settle(invoice.id, methodId, invoice.total, reference);
    return state.receipts.find((row) => row.invoiceId === invoice.id)!;
  }

  async function approvedRefund(
    receipt: TransactionState["receipts"][number],
    method: string,
    amount: number,
  ) {
    let state = await run(cashier, "requestRefund", {
      input: {
        tenantId,
        branchId,
        branch: receipt.branch,
        orderId: receipt.orderId,
        invoiceId: receipt.invoiceId,
        receiptId: receipt.id,
        amount,
        method,
        reason: "Dish sent back cold",
        requestedBy: cashier.name,
        requestKey: randomUUID(),
      },
    });
    const refund = state.refunds[0]!;
    state = await run(supervisor, "approveRefund", { refundId: refund.id, branchId });
    expect(state.refunds[0]!.status).toBe("APPROVED");
    return refund.id;
  }

  const closeWith = (drawers: { id: string; expectedCashMinor: number }[]) =>
    run(supervisor, "closeBusinessDay", {
      businessDate,
      drawerCounts: drawers.map((drawer) => ({
        drawerSessionId: drawer.id,
        countedByCurrency: { KES: drawer.expectedCashMinor },
      })),
      confirmed: true,
    });

  it("pays a cash refund out of the drawer, counts it, and lets the day close", async () => {
    await openDrawer(cashier);
    const receipt = await paidOrder("cash");
    const refundId = await approvedRefund(receipt, "CASH", 800);

    // Approval alone used to leave the refund stuck: the day could never close again.
    let state = await repo.loadState(tenantId);
    await expect(closeWith([drawerOf(state)])).rejects.toThrow(/approved but not paid out yet/);

    state = await run(supervisor, "payOutRefund", { refundId, branchId });
    const refund = state.refunds.find((row) => row.id === refundId)!;
    expect(refund).toMatchObject({ status: "COMPLETED", completedBy: supervisor.name });
    const drawer = drawerOf(state);
    // Float 1,000 + sale 1,600 - refund 800.
    expect(drawer.expectedCashMinor).toBe(100_000 + 160_000 - 80_000);

    state = await closeWith([drawer]);
    const day = state.paymentOperations!.dayCloses.find(
      (row) => row.businessDate === businessDate,
    )!;
    expect(day.status).toBe("CLOSED");
    expect(day.snapshot).toMatchObject({ refundsMinor: 80_000, cashVarianceMinor: 0 });
    expect(summary(state, "Sales summary").totals?.[0]).toEqual([
      "Billed, after returns and credit",
      { minor: 80000 },
    ]);
    expect(summary(state, "Payments made (money out)").totals).toEqual([
      ["Total", 1, { minor: 80000 }],
    ]);
  });

  it("requests and pays a manually confirmed M-Pesa refund without removing cash from the drawer", async () => {
    await openDrawer(cashier);
    const receipt = await paidOrder("mpesa", "QHT4K2LMRA");
    const refundId = await approvedRefund(receipt, receipt.paymentBreakdown[0]!.method, 800);
    await expect(run(supervisor, "payOutRefund", { refundId, branchId })).rejects.toThrow(
      /reversal reference/,
    );
    let state = await run(supervisor, "payOutRefund", {
      refundId,
      branchId,
      reference: "REV-QHT4K2LMRA",
    });
    expect(state.refunds.find((row) => row.id === refundId)).toMatchObject({ status: "COMPLETED" });
    expect(drawerOf(state).expectedCashMinor).toBe(100_000);
    state = await closeWith([drawerOf(state)]);
    expect(
      state.paymentOperations!.dayCloses.find((row) => row.businessDate === businessDate)?.snapshot,
    ).toMatchObject({ refundsMinor: 80_000, cashVarianceMinor: 0 });
  });

  it("lets a supervisor close a day where two cashiers each took cash", async () => {
    const second: ServerActor = {
      ...cashier,
      id: "day-cashier-2",
      name: "Second Cashier",
      permissions: [...cashier.permissions, permissions.cashClose],
    };
    await openDrawer(cashier);
    await openDrawer(second, 50_000);
    let state = await repo.loadState(tenantId);
    const [first, other] = [cashier, second].map((actor) =>
      state.paymentOperations!.drawerSessions.find((drawer) => drawer.employeeId === actor.id)!,
    );
    const count = (drawer: typeof first) => ({
      drawerSessionId: drawer!.id,
      countedByCurrency: { KES: drawer!.currencyBalances.KES!.expectedCashMinor },
    });

    await expect(closeWith(state.paymentOperations!.drawerSessions)).rejects.toThrow(
      /2 cashiers still have open drawers/,
    );
    // A cashier still cannot sign off their own count in a supervisor-led branch.
    await expect(run(second, "closeCashierShift", count(other))).rejects.toThrow(
      /one person closes the day/,
    );

    state = await run(supervisor, "closeCashierShift", count(other));
    expect(
      state.paymentOperations!.drawerSessions.find((drawer) => drawer.id === other!.id)!.status,
    ).toBe("CLOSED");
    state = await closeWith(
      state.paymentOperations!.drawerSessions.filter((drawer) => drawer.id === first!.id),
    );
    expect(state.paymentOperations!.dayCloses[0]!.status).toBe("CLOSED");
    expect(state.paymentOperations!.dayCloses[0]!.snapshot!.dailyReport!.drawers).toHaveLength(2);
  });

  it("keeps the day open while a served order has no bill", async () => {
    await openDrawer(cashier);
    const order = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    await cook(order.id);
    const state = await repo.loadState(tenantId);
    await expect(closeWith([drawerOf(state)])).rejects.toThrow(/OPEN_ORDER/);
  });
});

describe("voids, split bills, merged bills and late-night sales", () => {
  async function openDrawer() {
    return run(cashier, "openPaymentDrawer", {
      input: {
        tenantId,
        branchId,
        employeeId: cashier.id,
        openingFloatMinor: 100_000,
        currency: "KES",
        deviceId: `${branchId}-POS`,
        actor: cashier.name,
      },
    });
  }
  async function closeDay(date = businessDate) {
    const drawer = drawerOf(await repo.loadState(tenantId));
    const state = await run(supervisor, "closeBusinessDay", {
      businessDate: date,
      drawerCounts: [
        { drawerSessionId: drawer.id, countedByCurrency: { KES: drawer.expectedCashMinor } },
      ],
      confirmed: true,
    });
    return state.paymentOperations!.dayCloses.find((row) => row.businessDate === date)!;
  }

  it("splits one table's bill, takes each part by a different method, and closes", async () => {
    await openDrawer();
    const order = await placeOrder("DINE_IN", [line("Pilau", 800, 3)]);
    await cook(order.id);
    const invoice = await bill(order.id);
    let state = await run(cashier, "splitBill", {
      billId: invoice.id,
      splits: [
        { label: "Guest 1", amount: 1000 },
        { label: "Guest 2", amount: invoice.total - 1000 },
      ],
    });
    const [first, second] = state.bills.filter((row) => row.splitFromBillId === invoice.id);
    state = await settle(first!.id, "cash", first!.total);
    // One guest paying does not mark the whole table's order paid.
    expect(state.orders.find((row) => row.id === order.id)!.status).toBe("PARTIALLY_PAID");
    state = await settle(second!.id, "mpesa", second!.total, "QHT4K2LM9Z");
    expect(summary(state, "Sales per category").totals?.[0]).toEqual([
      "Gross sales",
      3,
      { minor: minor(invoice.total) },
    ]);
    expect(state.orders.find((row) => row.id === order.id)!.status).toBe("PAID");

    const day = await closeDay();
    expect(day.snapshot).toMatchObject({
      invoicedMinor: minor(invoice.total),
      settledMinor: minor(invoice.total),
      collectedMinor: minor(invoice.total),
      cashVarianceMinor: 0,
    });
  });

  it("merges two tables into one bill, and paying it pays both orders", async () => {
    await openDrawer();
    const a = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    const b = await placeOrder("DINE_IN", [line("Chips Masala", 350, 2)]);
    await cook(a.id);
    await cook(b.id);
    const [billA, billB] = [await bill(a.id), await bill(b.id)];
    let state = await run(cashier, "mergeBills", {
      billIds: [billA.id, billB.id],
      reason: "Customer requested one bill",
    });
    const merged = state.bills.find((row) => row.sourceBillIds?.includes(billA.id))!;
    expect(merged.total).toBe(billA.total + billB.total);
    state = await settle(merged.id, "cash", merged.total);
    // Before the fix only the first order was marked paid, and the day could not close.
    for (const id of [a.id, b.id])
      expect(state.orders.find((row) => row.id === id)!.status).toBe("PAID");

    const day = await closeDay();
    expect(day.snapshot).toMatchObject({
      invoicedMinor: minor(merged.total),
      collectedMinor: minor(merged.total),
      cashVarianceMinor: 0,
    });
  });

  it("voids items, a whole order and a whole invoice, and the day closes on what was sold", async () => {
    await openDrawer();
    const kept = await placeOrder("DINE_IN", [line("Pilau", 800, 1), line("Chips Masala", 350, 2)]);
    await cook(kept.id);
    const invoice = await bill(kept.id);
    const chips = invoice.lines.find((row) => row.name === "Chips Masala")!;
    // An issued invoice is already in the ledger, so voiding an item replaces it with a
    // corrected invoice rather than editing its amounts (which the ledger refused).
    let state = await run(supervisor, "voidOrder", {
      invoiceId: invoice.id,
      lineIds: [chips.id],
      reason: "Chips never came out",
    });
    expect(state.bills.find((row) => row.id === invoice.id)!.status).toBe("VOID");
    const corrected = state.bills.find((row) => row.replacesBillId === invoice.id)!;
    expect(corrected).toMatchObject({ status: "OPEN", total: 800, paid: 0 });
    expect(corrected.businessDate).toBe(invoice.businessDate);
    expect(corrected.lines.map((row) => row.name)).toEqual(["Pilau"]);
    // A second item void on the corrected invoice works the same way.
    const second = await placeOrder("DINE_IN", [
      line("Pilau", 800, 1),
      line("Soda", 100, 1, "BAR"),
    ]);
    await cook(second.id);
    const secondBill = await bill(second.id);
    state = await run(supervisor, "voidOrder", {
      invoiceId: secondBill.id,
      lineIds: [secondBill.lines.find((row) => row.name === "Soda")!.id],
      reason: "Soda was warm",
    });
    const secondCorrected = state.bills.find((row) => row.replacesBillId === secondBill.id)!;
    await expect(
      run(supervisor, "voidOrder", { invoiceId: secondBill.id, reason: "Again" }),
    ).rejects.toThrow(/already void/);
    state = await run(supervisor, "voidOrder", {
      invoiceId: secondCorrected.id,
      reason: "Guest walked out",
    });
    expect(state.orders.find((row) => row.id === second.id)!.status).toBe("CANCELLED");

    state = await settle(corrected.id, "cash", corrected.total);
    expect(state.orders.find((row) => row.id === kept.id)!.status).toBe("PAID");

    // A whole order voided before it was billed.
    const unbilled = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    await run(supervisor, "voidOrder", { orderId: unbilled.id, reason: "Wrong table" });
    // Paid invoices still need a refund, not a void.
    await expect(
      run(supervisor, "voidOrder", { invoiceId: corrected.id, reason: "Too late" }),
    ).rejects.toThrow(/refund/);

    const day = await closeDay();
    expect(day.snapshot).toMatchObject({
      invoicedMinor: 80_000,
      settledMinor: 80_000,
      collectedMinor: 80_000,
      cashVarianceMinor: 0,
    });
  });

  it("keeps a billed order closed to changes when its food is marked served", async () => {
    await openDrawer();
    const order = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    const billed = await bill(order.id);
    const state = await run(cashier, "markOrderServed", { orderId: order.id });
    const served = state.orders.find((row) => row.id === order.id)!;
    expect(served.lines[0]!.productionStatus).toBe("SERVED");
    expect(served.status).toBe(
      (await repo.loadState(tenantId)).orders.find((row) => row.id === order.id)!.status,
    );
    expect(served.status).not.toBe("SERVED");
    const more = { ...draft("DINE_IN", [...served.lines, line("Soda", 80, 1, "BAR")]) };
    for (const action of ["updateOrderDraft", "upsertAndSendKitchen", "amendKitchenOrder"])
      await expect(run(supervisor, action, { orderId: order.id, draft: more })).rejects.toThrow();
    const paid = await settle(billed.id, "cash", billed.total);
    expect(paid.orders.find((row) => row.id === order.id)).toMatchObject({
      status: "PAID",
      total: 800,
    });
  });

  it("removes sent food only with permission and a reason, and never serves what was not sent", async () => {
    const order = await placeOrder("DINE_IN", [line("Pilau", 800, 2)]);
    const change = (quantity: number, extra = {}) => ({
      orderId: order.id,
      draft: draft("DINE_IN", [{ ...order.lines[0]!, quantity }]),
      ...extra,
    });
    await expect(
      run(cashier, "amendKitchenOrder", change(1, { reason: "Guest changed mind" })),
    ).rejects.toThrow(/Only someone who can cancel/);
    await expect(run(supervisor, "amendKitchenOrder", change(1))).rejects.toThrow(/Say why/);
    // Adding is part of serving a table.
    await run(cashier, "amendKitchenOrder", change(3));
    const state = await run(
      supervisor,
      "amendKitchenOrder",
      change(1, { reason: "Guest changed mind" }),
    );
    expect(state.productionAmendments[0]).toMatchObject({
      type: "CANCEL_ITEM",
      reason: "Guest changed mind",
    });
    const held = await run(cashier, "holdOrder", {
      draft: draft("DINE_IN", [line("Chips", 300, 1)]),
    });
    const waiting = held.orders.find((row) => row.status === "HELD")!;
    await expect(run(supervisor, "markOrderServed", { orderId: waiting.id })).rejects.toThrow(
      /to the kitchen/,
    );
  });

  it("enters food that already went out with its real time and no kitchen ticket", async () => {
    const earlier = new Date(Date.now() - 60_000).toISOString();
    const late = {
      draft: draft("DINE_IN", [line("Pilau", 800, 1)]),
      alreadyServed: { orderedAt: earlier },
    };
    // Skipping the kitchen ticket is for people who serve.
    await expect(run(cashier, "upsertAndSendKitchen", late)).rejects.toThrow(/can serve orders/);
    const serving = { ...cashier, permissions: [...cashier.permissions, "orders.serve"] };
    const state = await run(serving as typeof cashier, "upsertAndSendKitchen", late);
    const order = state.orders[0]!;
    expect(order).toMatchObject({ orderedAt: earlier, status: "SERVED", total: 800 });
    expect(Date.parse(order.createdAt)).toBeGreaterThan(Date.parse(earlier));
    expect(order.lines[0]!.productionStatus).toBe("SERVED");
    expect((state.kitchenPrintObligations ?? []).filter((row) => row.orderId === order.id)).toEqual(
      [],
    );
    // The same money as any other order.
    const billed = await bill(order.id);
    expect(billed).toMatchObject({ total: 800 });

    // An order placed as usual still prints, and its time can be put right afterwards.
    const usual = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    const printed = (await repo.loadState(tenantId)).kitchenPrintObligations ?? [];
    expect(printed.some((row) => row.orderId === usual.id)).toBe(true);
    const set = (orderedAt: string) =>
      run(cashier, "setOrderTime", { orderId: usual.id, orderedAt });
    await expect(set(new Date(Date.now() + 60_000).toISOString())).rejects.toThrow(/after/);
    await expect(set(new Date(Date.now() - 3 * 86_400_000).toISOString())).rejects.toThrow(
      /same day/,
    );
    await expect(set("nonsense")).rejects.toThrow(/Enter the time/);
    const corrected = (await set(earlier)).orders.find((row) => row.id === usual.id)!;
    expect(corrected).toMatchObject({
      orderedAt: earlier,
      createdAt: usual.createdAt,
      businessDate: usual.businessDate,
      total: usual.total,
    });
    // More food for a table the kitchen already has is an ordinary order.
    await expect(
      run(serving as typeof cashier, "upsertAndSendKitchen", {
        orderId: usual.id,
        draft: draft("DINE_IN", [...usual.lines, line("Chips", 300, 1)]),
        alreadyServed: { orderedAt: earlier },
      }),
    ).rejects.toThrow(/already has this order/);
  });

  it("cancelling a billed order closes its bill, and is refused once money was taken", async () => {
    await openDrawer();
    const cancel = (orderId: string) =>
      run(supervisor, "cancelOrder", { orderId, input: { reason: "Guest walked out" } });
    const statusOf = (state: TransactionState, id: string) =>
      state.bills.find((row) => row.id === id)!.status;

    // One order, one unpaid bill: the bill can no longer be paid.
    const single = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    await cook(single.id);
    const singleBill = await bill(single.id);
    let state = await cancel(single.id);
    expect(state.orders.find((row) => row.id === single.id)!.status).toBe("CANCELLED");
    expect(statusOf(state, singleBill.id)).toBe("VOID");
    await expect(settle(singleBill.id, "cash", singleBill.total)).rejects.toThrow();

    // Two orders on one bill: the other table keeps a bill for its own food.
    const a = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    const b = await placeOrder("DINE_IN", [line("Chips Masala", 350, 2)]);
    await cook(a.id);
    await cook(b.id);
    const [billA, billB] = [await bill(a.id), await bill(b.id)];
    state = await run(cashier, "mergeBills", {
      billIds: [billA.id, billB.id],
      reason: "One bill",
    });
    const merged = state.bills.find((row) => row.sourceBillIds?.includes(billA.id))!;
    state = await cancel(a.id);
    expect(statusOf(state, merged.id)).toBe("VOID");
    const left = state.bills.find((row) => row.replacesBillId === merged.id)!;
    expect(left).toMatchObject({ status: "OPEN", total: 700 });
    await settle(left.id, "cash", left.total);

    // A split bill: every unpaid part goes, but not once one guest has paid.
    const split = async () => {
      const order = await placeOrder("DINE_IN", [line("Pilau", 800, 3)]);
      await cook(order.id);
      const whole = await bill(order.id);
      const after = await run(cashier, "splitBill", {
        billId: whole.id,
        splits: [
          { label: "Guest 1", amount: 1000 },
          { label: "Guest 2", amount: whole.total - 1000 },
        ],
      });
      return {
        order,
        parts: after.bills.filter((row) => row.splitFromBillId === whole.id),
      };
    };
    const unpaid = await split();
    state = await cancel(unpaid.order.id);
    for (const part of unpaid.parts) expect(statusOf(state, part.id)).toBe("VOID");
    const paid = await split();
    await settle(paid.parts[0]!.id, "cash", paid.parts[0]!.total);
    await expect(cancel(paid.order.id)).rejects.toThrow(/refund/);
    state = await settle(paid.parts[1]!.id, "cash", paid.parts[1]!.total);

    const day = await closeDay();
    expect(day.snapshot).toMatchObject({
      invoicedMinor: 70_000 + 240_000,
      settledMinor: 70_000 + 240_000,
      cashVarianceMinor: 0,
    });
  });

  it("files sales made after midnight under the trading day until the 4 AM cutoff", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 9 PM in Nairobi on 14 December.
    vi.setSystemTime(new Date("2026-12-14T18:00:00.000Z"));
    await openDrawer();
    const evening = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    await cook(evening.id);
    // 1:30 AM on the 15th: the table pays, still on the 14th's trading day.
    vi.setSystemTime(new Date("2026-12-14T22:30:00.000Z"));
    const eveningBill = await bill(evening.id);
    const late = await placeOrder("TAKEAWAY", [line("Chips Masala", 350, 1)]);
    await cook(late.id);
    const lateBill = await bill(late.id);
    await settle(eveningBill.id, "cash", eveningBill.total);
    let state = await settle(lateBill.id, "cash", lateBill.total);
    for (const id of [evening.id, late.id])
      expect(state.orders.find((row) => row.id === id)!.businessDate).toBe("2026-12-14");
    for (const id of [eveningBill.id, lateBill.id])
      expect(state.bills.find((row) => row.id === id)!.businessDate).toBe("2026-12-14");
    expect(state.receipts.every((row) => row.businessDate === "2026-12-14")).toBe(true);

    // 3:45 AM: the supervisor closes the 14th.
    vi.setSystemTime(new Date("2026-12-15T00:45:00.000Z"));
    const day = await closeDay("2026-12-14");
    expect(day.snapshot).toMatchObject({ invoicedMinor: 115_000, collectedMinor: 115_000 });

    // 4:15 AM: a new sale belongs to the 15th.
    vi.setSystemTime(new Date("2026-12-15T01:15:00.000Z"));
    await openDrawer();
    const morning = await placeOrder("TAKEAWAY", [line("Pilau", 800, 1)]);
    state = await repo.loadState(tenantId);
    expect(state.orders.find((row) => row.id === morning.id)!.businessDate).toBe("2026-12-15");
  });
});

describe("tables, split bills put back together, voids and an old drawer", () => {
  async function openDrawerAt(stampIso?: string) {
    if (stampIso) vi.setSystemTime(new Date(stampIso));
    return run(cashier, "openPaymentDrawer", {
      input: {
        tenantId,
        branchId,
        employeeId: cashier.id,
        openingFloatMinor: 10_000,
        currency: "KES",
        deviceId: `${branchId}-POS`,
        actor: cashier.name,
      },
    });
  }
  async function tableOrder(table: string, lines: ReturnType<typeof line>[]) {
    const before = (await repo.loadState(tenantId)).orders.map((order) => order.id);
    const state = await run(cashier, "upsertAndSendKitchen", {
      draft: { ...draft("DINE_IN", lines, `Table ${table}`), table },
    });
    const order = state.orders.find((row) => !before.includes(row.id))!;
    await cook(order.id);
    return order;
  }
  const busyTables = (state: TransactionState) =>
    [
      ...new Set(
        state.orders
          .filter(
            (order) =>
              order.table &&
              !order.tableReleasedAt &&
              !["CANCELLED", "PAID", "REFUNDED"].includes(order.status),
          )
          .map((order) => order.table),
      ),
    ].sort();

  it("puts a split bill back together, takes payment, and frees the table", async () => {
    await openDrawerAt();
    const order = await tableOrder("T05", [line("Pilau", 800, 2), line("Chips Masala", 350, 1)]);
    const invoice = await bill(order.id);
    let state = await run(cashier, "splitBill", {
      billId: invoice.id,
      splits: [
        { label: "Person 1", amount: 1000 },
        { label: "Person 2", amount: 600 },
        { label: "Person 3", amount: invoice.total - 1600 },
      ],
    });
    const parts = state.bills.filter((row) => row.splitFromBillId === invoice.id);
    // Each part carries every item, so merging them back used to fail on repeated items.
    state = await run(cashier, "mergeBills", {
      billIds: parts.map((row) => row.id),
      reason: "Guests paying together after all",
    });
    const merged = state.bills.find((row) => row.sourceBillIds?.includes(parts[0]!.id))!;
    expect(merged).toMatchObject({ status: "OPEN", total: invoice.total });
    expect(merged.lines.map((row) => row.id).sort()).toEqual(
      invoice.lines.map((row) => row.id).sort(),
    );
    expect(busyTables(state)).toEqual(["T05"]);
    state = await settle(merged.id, "cash", merged.total);
    expect(state.orders.find((row) => row.id === order.id)!.status).toBe("PAID");
    // Paying the bill in full frees the table on its own.
    expect(busyTables(state)).toEqual([]);
  });

  it("explains why a split bill with a payment on one part can't be merged", async () => {
    await openDrawerAt();
    const order = await tableOrder("T06", [line("Pilau", 800, 1)]);
    const invoice = await bill(order.id);
    let state = await run(cashier, "splitBill", {
      billId: invoice.id,
      splits: [
        { label: "A", amount: 400 },
        { label: "B", amount: 400 },
      ],
    });
    const [first, second] = state.bills.filter((row) => row.splitFromBillId === invoice.id);
    state = await settle(first!.id, "cash", 400);
    await expect(
      run(cashier, "mergeBills", { billIds: [first!.id, second!.id], reason: "Together" }),
    ).rejects.toThrow(/already has a payment/);
    // The table stays busy until the last part is paid, then frees itself.
    expect(busyTables(state)).toEqual(["T06"]);
    state = await settle(second!.id, "cash", 400);
    expect(busyTables(state)).toEqual([]);
  });

  it("voids a split bill as a whole, and refuses single items until it is merged back", async () => {
    await openDrawerAt();
    const order = await tableOrder("T07", [line("Pilau", 800, 1), line("Soda", 100, 2, "BAR")]);
    const invoice = await bill(order.id);
    let state = await run(cashier, "splitBill", {
      billId: invoice.id,
      splits: [
        { label: "A", amount: 500 },
        { label: "B", amount: invoice.total - 500 },
      ],
    });
    const parts = state.bills.filter((row) => row.splitFromBillId === invoice.id);
    await expect(
      run(supervisor, "voidOrder", {
        invoiceId: parts[0]!.id,
        lineIds: [order.lines.find((row) => row.name === "Soda")!.id],
        reason: "Sodas never came",
      }),
    ).rejects.toThrow(/Merge its parts back/);
    state = await run(supervisor, "voidOrder", { invoiceId: parts[0]!.id, reason: "Guests left" });
    for (const part of parts)
      expect(state.bills.find((row) => row.id === part.id)!.status).toBe("VOID");
    expect(state.orders.find((row) => row.id === order.id)!.status).toBe("CANCELLED");
    expect(busyTables(state)).toEqual([]);
  });

  it("voids one table's items from a merged bill and reissues it for the rest", async () => {
    await openDrawerAt();
    const a = await tableOrder("T08", [line("Pilau", 800, 1)]);
    const b = await tableOrder("T09", [line("Chips Masala", 350, 2)]);
    const [billA, billB] = [await bill(a.id), await bill(b.id)];
    let state = await run(cashier, "mergeBills", {
      billIds: [billA.id, billB.id],
      reason: "One bill for both tables",
    });
    const merged = state.bills.find((row) => row.sourceBillIds?.includes(billA.id))!;
    state = await run(supervisor, "voidOrder", {
      invoiceId: merged.id,
      lineIds: [b.lines[0]!.id],
      reason: "Chips sent back",
    });
    expect(state.bills.find((row) => row.id === merged.id)!.status).toBe("VOID");
    const corrected = state.bills.find((row) => row.replacesBillId === merged.id)!;
    expect(corrected).toMatchObject({ status: "OPEN", total: 800 });
    expect(state.orders.find((row) => row.id === b.id)!.status).toBe("CANCELLED");
    state = await settle(corrected.id, "cash", 800);
    expect(state.orders.find((row) => row.id === a.id)!.status).toBe("PAID");
  });

  it("clears a table by hand without touching its unpaid bill", async () => {
    await openDrawerAt();
    const order = await tableOrder("T01", [line("Pilau", 800, 1)]);
    const invoice = await bill(order.id);
    await expect(run(cashier, "clearTable", { table: "T01", reason: "" })).rejects.toThrow(
      /reason/,
    );
    let state = await run(cashier, "clearTable", { table: "T01", reason: "Guests have left" });
    expect(busyTables(state)).toEqual([]);
    const after = state.orders.find((row) => row.id === order.id)!;
    expect(after).toMatchObject({
      status: "BILL_REQUESTED",
      tableRelease: { reason: "Guests have left" },
    });
    expect(state.bills.find((row) => row.id === invoice.id)).toMatchObject({
      status: "OPEN",
      paid: 0,
      total: invoice.total,
    });
    await expect(run(cashier, "clearTable", { table: "T01", reason: "Again" })).rejects.toThrow(
      /no open orders/,
    );
    // The bill can still be paid after the table is free.
    state = await settle(invoice.id, "cash", invoice.total);
    expect(state.orders.find((row) => row.id === order.id)!.status).toBe("PAID");
  });

  it("lets a supervisor end a drawer left open from an earlier day, then close today", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await openDrawerAt("2026-12-15T16:20:00.000Z");
    vi.setSystemTime(new Date("2026-12-24T08:20:00.000Z"));
    const order = await placeOrder("TAKEAWAY", [line("Pilau", 800, 1)]);
    await cook(order.id);
    const invoice = await bill(order.id);
    let state = await settle(invoice.id, "cash", invoice.total);
    const drawer = drawerOf(state);
    await expect(
      run(supervisor, "closeBusinessDay", {
        businessDate: "2026-12-24",
        drawerCounts: [],
        confirmed: true,
      }),
    ).rejects.toThrow(/opened on 2026-12-15, is still open/);
    state = await run(supervisor, "closeCashierShift", {
      drawerSessionId: drawer.id,
      countedByCurrency: { KES: drawer.expectedCashMinor },
    });
    expect(drawerOf(state).status).toBe("CLOSED");
    state = await run(supervisor, "closeBusinessDay", {
      businessDate: "2026-12-24",
      drawerCounts: [],
      confirmed: true,
    });
    expect(
      state.paymentOperations!.dayCloses.find((row) => row.businessDate === "2026-12-24")!.status,
    ).toBe("CLOSED");
  });
});

describe("splitting a bill by item, evenly and by amount", () => {
  async function openDrawer() {
    return run(cashier, "openPaymentDrawer", {
      input: {
        tenantId,
        branchId,
        employeeId: cashier.id,
        openingFloatMinor: 10_000,
        currency: "KES",
        deviceId: `${branchId}-POS`,
        actor: cashier.name,
      },
    });
  }
  async function tableBill(lines: ReturnType<typeof line>[]) {
    const before = (await repo.loadState(tenantId)).orders.map((order) => order.id);
    const state = await run(cashier, "upsertAndSendKitchen", {
      draft: { ...draft("DINE_IN", lines, "Table T05"), table: "T05" },
    });
    const order = state.orders.find((row) => !before.includes(row.id))!;
    await cook(order.id);
    return { order, invoice: await bill(order.id) };
  }

  it("gives each person their own items, takes payment from each, and closes the day", async () => {
    await openDrawer();
    const { order, invoice } = await tableBill([
      line("Pilau", 800, 1),
      line("Chips Masala", 350, 2),
      line("Soda", 100, 3, "BAR"),
    ]);
    const id = (name: string) => invoice.lines.find((row) => row.name === name)!.id;
    let state = await run(cashier, "splitBill", {
      billId: invoice.id,
      splits: [
        // The amounts the till sends are ignored for an item split; the items decide.
        { label: "Amina", amount: 1, lineIds: [id("Pilau"), id("Soda")] },
        { label: "Brian", amount: 1, lineIds: [id("Chips Masala")] },
      ],
    });
    const parts = state.bills.filter((row) => row.splitFromBillId === invoice.id);
    const amina = parts.find((row) => row.customer === "Amina")!;
    const brian = parts.find((row) => row.customer === "Brian")!;
    expect(amina).toMatchObject({ total: 1100, splitMethod: "ITEM" });
    expect(brian).toMatchObject({ total: 700, splitMethod: "ITEM" });
    expect(amina.lines.map((row) => row.name).sort()).toEqual(["Pilau", "Soda"]);
    expect(brian.lines.map((row) => row.name)).toEqual(["Chips Masala"]);

    state = await settle(amina.id, "mpesa", amina.total, "QHT4K2LM9W");
    expect(state.orders.find((row) => row.id === order.id)!.status).toBe("PARTIALLY_PAID");
    state = await settle(brian.id, "cash", brian.total);
    expect(state.orders.find((row) => row.id === order.id)!.status).toBe("PAID");

    const drawer = drawerOf(state);
    state = await run(supervisor, "closeBusinessDay", {
      businessDate,
      drawerCounts: [
        { drawerSessionId: drawer.id, countedByCurrency: { KES: drawer.expectedCashMinor } },
      ],
      confirmed: true,
    });
    const day = state.paymentOperations!.dayCloses.find((row) => row.status === "CLOSED")!;
    expect(day.snapshot).toMatchObject({
      invoicedMinor: 180_000,
      collectedMinor: 180_000,
      cashVarianceMinor: 0,
    });
  });

  it("refuses an item split that leaves an item out or gives one twice", async () => {
    await openDrawer();
    const { invoice } = await tableBill([line("Pilau", 800, 1), line("Soda", 100, 1, "BAR")]);
    const [pilau, soda] = invoice.lines.map((row) => row.id);
    await expect(
      run(cashier, "splitBill", {
        billId: invoice.id,
        splits: [
          { label: "A", amount: 1, lineIds: [pilau] },
          { label: "B", amount: 1, lineIds: [pilau] },
        ],
      }),
    ).rejects.toThrow(/exactly one person/);
    await expect(
      run(cashier, "splitBill", {
        billId: invoice.id,
        splits: [
          { label: "A", amount: 1, lineIds: [soda] },
          { label: "B", amount: 1, lineIds: [] },
        ],
      }),
    ).rejects.toThrow(/exactly one person/);
  });

  it("splits evenly, puts the parts back together, and splits again by item", async () => {
    await openDrawer();
    const { order, invoice } = await tableBill([
      line("Pilau", 800, 1),
      line("Chips Masala", 350, 1),
    ]);
    // 1,150 between three people: 383.34, 383.33 and 383.33.
    let state = await run(cashier, "splitBill", {
      billId: invoice.id,
      splits: [
        { label: "A", amount: 383.34 },
        { label: "B", amount: 383.33 },
        { label: "C", amount: 383.33 },
      ],
    });
    const even = state.bills.filter((row) => row.splitFromBillId === invoice.id);
    expect(even.map((row) => row.splitMethod)).toEqual(["EQUAL", "EQUAL", "EQUAL"]);
    // A share of the bill prints as one line, not every item at a smaller total.
    const printedShare = billingRecordToPrintOrder(even[0]!, [], state.orders);
    expect(printedShare.lines).toHaveLength(1);
    expect(printedShare.lines[0]!.name).toMatch(/^Share of INV-/);
    state = await run(cashier, "mergeBills", {
      billIds: even.map((row) => row.id),
      reason: "Paying by item instead",
    });
    const merged = state.bills.find((row) => row.sourceBillIds?.includes(even[0]!.id))!;
    expect(merged).toMatchObject({ total: 1150, status: "OPEN" });
    state = await run(cashier, "splitBill", {
      billId: merged.id,
      splits: [
        { label: "A", amount: 1, lineIds: [merged.lines.find((row) => row.name === "Pilau")!.id] },
        {
          label: "B",
          amount: 1,
          lineIds: [merged.lines.find((row) => row.name === "Chips Masala")!.id],
        },
      ],
    });
    const byItem = state.bills.filter((row) => row.splitFromBillId === merged.id);
    expect(byItem.map((row) => row.total).sort((a, b) => a - b)).toEqual([350, 800]);
    expect(
      byItem.map((row) => billingRecordToPrintOrder(row, [], state.orders).lines[0]!.name).sort(),
    ).toEqual(["Chips Masala", "Pilau"]);
    for (const part of byItem) state = await settle(part.id, "cash", part.total);
    expect(state.orders.find((row) => row.id === order.id)!.status).toBe("PAID");
  });
});

const isReversalOfCollection = (
  state: TransactionState,
  row: NonNullable<TransactionState["paymentOperations"]>["journals"][number],
) =>
  state.paymentOperations!.journals.find((item) => item.id === row.reversalOfId)?.sourceType ===
  "PAYMENT_COLLECTION";

describe("money paid above the bill", () => {
  /** Settles with more than the bill, keeping the extra, as the till sends it. */
  const overpay = async (method: string, extra: number, reference: string, price = 1200) => {
    const order = await placeOrder("DINE_IN", [line("Pilau", price, 1)]);
    await cook(order.id);
    const invoice = await bill(order.id);
    const state = await run(cashier, "settleInvoice", {
      input: {
        tenantId,
        invoiceId: invoice.id,
        paymentMethodId: method,
        amount: invoice.total + extra,
        reference,
        keepOverpayment: true,
        cashier: "typed",
      },
    });
    return { invoice, state, extra: state.paymentOperations!.overpayments![0]! };
  };
  const openDrawer = () =>
    run(cashier, "openPaymentDrawer", {
      input: {
        tenantId,
        branchId,
        employeeId: cashier.id,
        openingFloatMinor: 500_000,
        currency: "KES",
      },
    });
  const use = (actor: ServerActor, overpaymentId: string, input: Record<string, unknown>) =>
    run(actor, "settleOverpayment", { overpaymentId, ...input });
  const extraOf = (state: TransactionState, id: string) =>
    state.paymentOperations!.overpayments!.find((row) => row.id === id)!;
  const statement = () =>
    new FinancialLedgerService(db, supervisor).statement({
      from: businessDate,
      to: businessDate,
    } as Parameters<FinancialLedgerService["statement"]>[0]);
  const owed = async (code: string) => {
    const row = (await statement()).lines.find((item) => item.code === code);
    return row ? 0 - row.closingSignedMinor : 0;
  };

  it("keeps every report in agreement, whatever is done with the extra", async () => {
    await openDrawer();
    const cashBack = await overpay("mpesa", 300, "QHT4K2LMAA");
    expect(cashBack.invoice.total).toBe(1200);
    // The bill is paid with exactly its total; the payment keeps the full amount received.
    expect(cashBack.state.bills.find((row) => row.id === cashBack.invoice.id)).toMatchObject({
      paid: 1200,
      status: "PAID",
    });
    expect(cashBack.state.paymentOperations!.transactions[0]).toMatchObject({
      amountMinor: 150_000,
      unallocatedAmountMinor: 0,
    });
    expect(cashBack.extra).toMatchObject({ amountMinor: 30_000, status: "OPEN" });
    expect(await owed("2400")).toBe(30_000);

    const other = await overpay("mpesa", 500, "QHT4K2LMBB");
    const tip = await overpay("card", 200, "AUTH-1");
    const sentBack = await overpay("mpesa", 400, "QHT4K2LMCC");
    const kept = await overpay("mpesa", 250, "QHT4K2LMDD");

    // Cash back, by someone who may approve it: from the drawer, not an expense.
    let state = await use(supervisor, cashBack.extra.id, { type: "CASH" });
    expect(extraOf(state, cashBack.extra.id).status).toBe("SETTLED");
    expect(drawerOf(state).expectedCashMinor).toBe(500_000 - 30_000);

    // Part pays another bill, the rest goes back in cash.
    const second = await placeOrder("DINE_IN", [line("Soda", 350, 1, "BAR")]);
    await cook(second.id);
    const secondBill = await bill(second.id);
    state = await use(cashier, other.extra.id, {
      type: "INVOICE",
      invoiceId: secondBill.id,
      amountMinor: 35_000,
    });
    expect(state.bills.find((row) => row.id === secondBill.id)!.paymentStatus).toBe("PAID");
    expect(extraOf(state, other.extra.id).status).toBe("OPEN");
    state = await use(supervisor, other.extra.id, { type: "CASH" });
    expect(extraOf(state, other.extra.id).status).toBe("SETTLED");

    await use(supervisor, tip.extra.id, { type: "TIP", customerConsent: true });

    // A refund that fails gives the money back to be used; the next one succeeds.
    state = await use(supervisor, sentBack.extra.id, { type: "REFUND", phone: "0712345678" });
    const first = extraOf(state, sentBack.extra.id).settlements[0]!;
    expect(first.status).toBe("PENDING");
    expect(await owed("2400")).toBe(25_000 + 40_000);
    await run(supervisor, "finishOverpaymentRefund", {
      overpaymentId: sentBack.extra.id,
      settlementId: first.id,
      outcome: "FAILED",
      reason: "Wrong number",
    });
    state = await use(supervisor, sentBack.extra.id, { type: "REFUND", phone: "0712345679" });
    state = await run(supervisor, "finishOverpaymentRefund", {
      overpaymentId: sentBack.extra.id,
      settlementId: extraOf(state, sentBack.extra.id).settlements[1]!.id,
      outcome: "SENT",
      reference: "QHT4K2LMZZ",
    });
    expect(extraOf(state, sentBack.extra.id).settlements.map((row) => row.status)).toEqual([
      "FAILED",
      "COMPLETED",
    ]);

    await run(cashier, "keepOverpaymentAsCredit", {
      overpaymentId: kept.extra.id,
      customerName: "Achieng",
      customerPhone: "0722000000",
    });

    // Sales are the food sold, nothing more: five meals and a soda.
    const sales = 5 * 120_000 + 35_000;
    const report = await statement();
    const byCode = new Map(report.lines.map((row) => [row.code, row.closingSignedMinor]));
    expect(report.incomeStatement.incomeMinor).toBe(sales);
    // Cash given back is not a cost.
    expect(report.incomeStatement.expenseMinor).toBe(0);
    expect(-byCode.get("2400")!).toBe(25_000);
    expect(-byCode.get("2500")!).toBe(20_000);
    expect(report.lines.find((row) => row.code === "2400")).toMatchObject({
      type: "LIABILITY",
      name: "Customer overpayments and credits",
    });
    expect(byCode.get("receivable")).toBe(0);
    // Cash flow: 300 and 150 left the drawer.
    expect(report.cashMovement!.periodMinor).toBe(-45_000);
    // All money taken by M-Pesa and card, less what was sent back.
    expect(byCode.get("clearing")).toBe(5 * 120_000 + 30_000 + 50_000 + 20_000 + 25_000);
    expect(report.balanceSheet.differenceMinor).toBe(0);
    expect(report.trial.balanced).toBe(true);

    state = await repo.loadState(tenantId);
    expect(summary(state, "Sales per payment method").totals?.[0]).toEqual([
      "Total billed",
      6,
      { minor: sales },
    ]);
    const rowsOf = (title: string) =>
      Object.fromEntries(summary(state, title).rows.map((row) => [String(row[0]), row[2]]));
    expect(rowsOf("Payments received (money in)")).toMatchObject({
      "M-Pesa": { minor: 4 * 120_000 + 30_000 + 50_000 + 40_000 + 25_000 },
      Card: { minor: 140_000 },
    });
    expect(rowsOf("Payments made (money out)")).toMatchObject({
      Cash: { minor: 45_000 },
      "M-Pesa": { minor: 40_000 },
    });
    expect(rowsOf("Extra money from customers (not sales)")).toEqual({
      "Paid above the bill": { minor: 165_000 },
      "Returned in cash": { minor: 45_000 },
      "Sent back": { minor: 40_000 },
      "Used on other bills": { minor: 35_000 },
      "Left as tips": { minor: 20_000 },
    });

    // The drawer balances at close without anyone explaining a shortage.
    expect(drawerOf(state).expectedCashMinor).toBe(455_000);
    state = await run(supervisor, "closeBusinessDay", {
      businessDate,
      drawerCounts: [{ drawerSessionId: drawerOf(state).id, countedByCurrency: { KES: 455_000 } }],
      confirmed: true,
    });
    const day = state.paymentOperations!.dayCloses.find(
      (row) => row.businessDate === businessDate,
    )!;
    expect(day.snapshot).toMatchObject({
      invoicedMinor: sales,
      settledMinor: sales,
      collectedMinor: sales,
      cashVarianceMinor: 0,
    });
    expect(day.snapshot!.dailyReport!.overpayments).toEqual({
      currency: "KES",
      openingMinor: 0,
      receivedMinor: 165_000,
      receivedCount: 5,
      cashReturnedMinor: 45_000,
      usedOnBillsMinor: 35_000,
      tipsMinor: 20_000,
      refundedMinor: 40_000,
      reversedMinor: 0,
      closingMinor: 25_000,
      waitingApprovalCount: 0,
      refundsPendingMinor: 0,
    });
    expect(day.snapshot!.dailyReport!.mpesa).toMatchObject({
      receivedMinor: 4 * 120_000 + 145_000,
      onBillsMinor: 4 * 120_000,
      extraMinor: 145_000,
    });
  });

  it("can never use the same money twice", async () => {
    await openDrawer();
    const { extra } = await overpay("mpesa", 300, "QHT4K2LMAA");
    await expect(use(supervisor, extra.id, { type: "CASH", amountMinor: 30_001 })).rejects.toThrow(
      /Only/,
    );
    // A waiting request already holds the money.
    let state = await use(cashier, extra.id, { type: "CASH", amountMinor: 20_000 });
    const waiting = extraOf(state, extra.id).settlements[0]!;
    expect(waiting.status).toBe("AWAITING_APPROVAL");
    expect(drawerOf(state).expectedCashMinor).toBe(500_000);
    await expect(
      use(supervisor, extra.id, { type: "TIP", customerConsent: true, amountMinor: 20_000 }),
    ).rejects.toThrow(/Only/);
    // The drawer can't be counted while cash is promised from it.
    await expect(
      run(supervisor, "closeBusinessDay", {
        businessDate,
        drawerCounts: [
          { drawerSessionId: drawerOf(state).id, countedByCurrency: { KES: 500_000 } },
        ],
        confirmed: true,
      }),
    ).rejects.toThrow();
    // Not by the person who asked, and only once.
    const decide = (actor: ServerActor, decision: string) =>
      run(actor, "decideOverpayment", {
        overpaymentId: extra.id,
        settlementId: waiting.id,
        decision,
        reason: "Checked",
      });
    await expect(decide(cashier, "APPROVE")).rejects.toThrow(/can't approve/);
    state = await decide(supervisor, "APPROVE");
    expect(drawerOf(state).expectedCashMinor).toBe(480_000);
    await expect(decide(supervisor, "APPROVE")).rejects.toThrow(/already been decided/);
    // The same command sent again changes nothing.
    const again = {
      actor: supervisor,
      action: "settleOverpayment",
      payload: { overpaymentId: extra.id, type: "CASH" },
      idempotencyKey: "same-key",
      requestHash: "same-hash",
      correlationId: "same",
    };
    await repo.commitMutation(again);
    const repeated = await repo.commitMutation(again);
    expect(repeated.duplicate).toBe(true);
    state = await repo.loadState(tenantId);
    expect(drawerOf(state).expectedCashMinor).toBe(470_000);
    expect(await owed("2400")).toBe(0);
    await expect(use(supervisor, extra.id, { type: "CASH" })).rejects.toThrow();
    // The code that paid it can't pay another bill either.
    const next = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    const nextBill = await bill(next.id);
    await expect(settle(nextBill.id, "mpesa", 800, "QHT4K2LMAA")).rejects.toThrow(/already paid/);
  });

  describe("on a delivery-app order", () => {
    /** Food of 1,000 the app asks the customer 1,120 for, on delivery. */
    const appOrder = async (channel: string, number: string, customer: string) => {
      const before = (await repo.loadState(tenantId)).orders.map((row) => row.id);
      let state = await run(cashier, "upsertAndSendKitchen", {
        draft: draft(channel, [line("Pilau", 1000, 1)], customer),
        appOrder: { externalOrderId: number, dueOnDeliveryMinor: 112_000 },
      });
      const order = state.orders.find((row) => !before.includes(row.id))!;
      await cook(order.id);
      state = await repo.loadState(tenantId);
      return state.paymentOperations!.custodyObligations.find((row) => row.orderId === order.id)!;
    };
    const collect = (
      obligationId: string,
      paymentMethodId: string,
      amountMinor: number,
      reference: string,
      keepOverpayment = true,
    ) =>
      run(cashier, "recordDirectCompanyCollection", {
        input: {
          obligationId,
          paymentMethodId,
          amountMinor,
          ...(reference ? { reference } : {}),
          ...(keepOverpayment ? { keepOverpayment } : {}),
        },
      });

    it("counts the app's own extra as sales and what is sent above it as named credit", async () => {
      await openDrawer();
      const uber = await appOrder("APP_ONE", "4F2A1", "Achieng");
      const other = await appOrder("APP_TWO", "CC-77", "Chapa Chakula");
      await collect(uber.id, "mpesa", 120_000, "QHT4K2LMAA");
      let state = await collect(other.id, "mpesa", 115_000, "QHT4K2LMBB");
      expect(
        state.paymentOperations!.overpayments!.map((row) => ({
          appOrder: row.appOrder,
          customerName: row.customerName,
          amountMinor: row.amountMinor,
          heldAs: row.heldAs,
          reference: row.reference,
          name: overpaymentName(row),
        })),
      ).toEqual([
        {
          appOrder: { app: "Chapa Chakula", orderNumber: "CC-77" },
          customerName: undefined,
          amountMinor: 3_000,
          heldAs: "CUSTOMER_CREDIT",
          reference: "QHT4K2LMBB",
          name: "Chapa Chakula order CC-77",
        },
        {
          appOrder: { app: "Uber Eats", orderNumber: "4F2A1" },
          customerName: "Achieng",
          amountMinor: 8_000,
          heldAs: "CUSTOMER_CREDIT",
          reference: "QHT4K2LMAA",
          name: "Achieng",
        },
      ]);
      expect(state.paymentOperations!.custodyObligations.map((row) => row.collectedMinor)).toEqual([
        112_000, 112_000,
      ]);

      const report = await statement();
      const byCode = new Map(report.lines.map((row) => [row.code, row.closingSignedMinor]));
      expect(report.incomeStatement.incomeMinor).toBe(224_000);
      expect(-byCode.get("2400")!).toBe(11_000);
      expect(byCode.get("clearing")).toBe(235_000);
      expect(byCode.get("receivable")).toBe(0);
      expect(report.balanceSheet.differenceMinor).toBe(0);
      expect(report.trial.balanced).toBe(true);
      expect(summary(state, "Sales per payment method").totals?.[0]).toEqual([
        "Total billed",
        2,
        { minor: 224_000 },
      ]);
      const rowsOf = (title: string) =>
        Object.fromEntries(summary(state, title).rows.map((row) => [String(row[0]), row[2]]));
      expect(rowsOf("Sales per payment method")).toMatchObject({ "M-Pesa": { minor: 224_000 } });
      expect(rowsOf("Payments received (money in)")).toMatchObject({
        "M-Pesa": { minor: 235_000 },
      });
      expect(rowsOf("Extra money from customers (not sales)")).toMatchObject({
        "Paid above the bill": { minor: 11_000 },
      });
      expect(
        dayMoneyReceived(
          state,
          {
            tenantId,
            branchId,
            businessDate,
            timeZone: "Africa/Nairobi",
            businessDayCutoffMinutes: 240,
            currency: "KES",
          },
          [],
          getConfigurationRepository().listPaymentMethods(tenantId, false),
        ).rows,
      ).toEqual([expect.objectContaining({ appOrdersMinor: 224_000 })]);

      // The credit then works like any other: a tip, or another bill.
      const [, credit] = state.paymentOperations!.overpayments!;
      const next = await placeOrder("DINE_IN", [line("Soda", 80, 1, "BAR")]);
      await cook(next.id);
      const nextBill = await bill(next.id);
      state = await use(cashier, credit!.id, { type: "INVOICE", invoiceId: nextBill.id });
      expect(state.bills.find((row) => row.id === nextBill.id)!.paymentStatus).toBe("PAID");
      expect(await owed("2400")).toBe(3_000);
    });

    it("refuses cash above the amount, and leaves it undecided when credit is off", async () => {
      await openDrawer();
      const order = await appOrder("APP_ONE", "4F2A2", "Achieng");
      // Cash above it is change.
      await expect(collect(order.id, "cash", 120_000, "")).rejects.toThrow(/exceeds/);
      // Never by accident.
      await expect(collect(order.id, "mpesa", 120_000, "QHT4K2LMAA", false)).rejects.toThrow(
        /exceeds/,
      );
      await run(supervisor, "configureDailyClosing", {
        branchId,
        mode: "SUPERVISOR_DAILY_CLOSE",
        materialVarianceMinor: 50_000,
        recipientUserIds: [],
        overpayments: { credit: false },
      });
      const state = await collect(order.id, "mpesa", 120_000, "QHT4K2LMAA");
      expect(state.paymentOperations!.overpayments).toMatchObject([
        { heldAs: "UNRESOLVED", amountMinor: 8_000, appOrder: { orderNumber: "4F2A2" } },
      ]);
      // Paid in full: nothing more can be collected.
      await expect(collect(order.id, "mpesa", 1_000, "QHT4K2LMBB")).rejects.toThrow();
    });

    it("puts cash in the collector's drawer and hands it back when the order is cancelled", async () => {
      const first = await appOrder("APP_ONE", "4F2A3", "Achieng");
      await expect(collect(first.id, "cash", 112_000, "")).rejects.toThrow(/Open a cash drawer/);
      let state = await openDrawer();
      const float = drawerOf(state).expectedCashMinor;
      const payload = {
        input: { obligationId: first.id, paymentMethodId: "cash", amountMinor: 112_000 },
      };
      // The same request twice, as after a lost connection, is one collection.
      for (let attempt = 0; attempt < 2; attempt += 1)
        state = (
          await repo.commitMutation({
            actor: cashier,
            action: "recordDirectCompanyCollection",
            payload,
            idempotencyKey: "app-cash-once",
            requestHash: "app-cash-once",
            correlationId: "app-cash-once",
          })
        ).state;
      state = await repo.loadState(tenantId);
      expect(drawerOf(state).expectedCashMinor).toBe(float + 112_000);
      const received = () =>
        Object.fromEntries(
          summary(state, "Payments received (money in)").rows.map((row) => [
            String(row[0]),
            row[2],
          ]),
        );
      expect(received()).toMatchObject({ Cash: { minor: 112_000 } });

      const cancel = (actor: ServerActor, obligation: { orderId: string }, more = {}) =>
        run(actor, "cancelOrder", {
          orderId: obligation.orderId,
          input: { reason: "Customer refused it", ...more },
        });
      await expect(cancel(supervisor, first)).rejects.toThrow(/already paid.*1,120/);
      const limited = {
        ...cashier,
        permissions: [...cashier.permissions, permissions.ordersCancel],
      };
      await expect(cancel(limited, first, { returnMoney: true })).rejects.toThrow(
        /approve refunds/,
      );
      expect(drawerOf(await repo.loadState(tenantId)).expectedCashMinor).toBe(float + 112_000);
      state = await cancel(supervisor, first, { returnMoney: true });
      expect(state.orders.find((row) => row.id === first.orderId)!.status).toBe("CANCELLED");
      expect(drawerOf(state).expectedCashMinor).toBe(float);
      expect(
        state.paymentOperations!.custodyObligations.find((row) => row.id === first.id),
      ).toMatchObject({ status: "CANCELLED", collectedMinor: 0 });

      // M-Pesa with something extra: all of it goes back, against the code of the return.
      const second = await appOrder("APP_ONE", "4F2A4", "Wanjiru");
      await collect(second.id, "mpesa", 120_000, "QHT4K2LMAA");
      await expect(cancel(supervisor, second, { returnMoney: true })).rejects.toThrow(/code/);
      state = await cancel(supervisor, second, { returnMoney: true, returnReference: "rev" });
      expect(state.paymentOperations!.overpayments![0]!.status).toBe("REVERSED");
      expect(
        state.paymentOperations!.transactions.find((row) => row.direction === "REVERSAL")!.metadata,
      ).toMatchObject({ returnReference: "REV" });
      await expect(
        cancel(supervisor, second, { returnMoney: true, returnReference: "rev" }),
      ).rejects.toThrow();

      // Nothing was sold, kept or owed, and the drawer counts true.
      const report = await statement();
      const byCode = new Map(report.lines.map((row) => [row.code, row.closingSignedMinor]));
      expect(report.incomeStatement.incomeMinor).toBe(0);
      for (const code of ["2400", "clearing", "receivable"]) expect(byCode.get(code) ?? 0).toBe(0);
      expect(report.trial.balanced).toBe(true);
      expect(report.balanceSheet.differenceMinor).toBe(0);
      expect(
        dayMoneyReceived(
          state,
          {
            tenantId,
            branchId,
            businessDate,
            timeZone: "Africa/Nairobi",
            businessDayCutoffMinutes: 240,
            currency: "KES",
          },
          [],
          getConfigurationRepository().listPaymentMethods(tenantId, false),
        ),
      ).toMatchObject({ appOrdersMinor: 0, appCashMinor: 0 });
      const paidOut = summary(state, "Payments made (money out)");
      expect(Object.fromEntries(paidOut.rows.map((row) => [String(row[0]), row[2]]))).toMatchObject(
        { Cash: { minor: 112_000 }, "M-Pesa": { minor: 120_000 } },
      );
    });
  });

  describe("tips paid to staff", () => {
    const tipOf = async (extra: number, reference: string) => {
      const left = await overpay("mpesa", extra, reference);
      await run(supervisor, "settleOverpayment", {
        overpaymentId: left.extra.id,
        type: "TIP",
        customerConsent: true,
      });
    };
    const pay = (
      actor: ServerActor,
      lines: Array<[string, number]>,
      how: Record<string, unknown> = { type: "CASH" },
    ) =>
      run(actor, "payOutTips", {
        lines: lines.map(([employeeId, amountMinor]) => ({ employeeId, amountMinor })),
        ...how,
      });

    it("clears what is owed without a cost, in every report", async () => {
      await openDrawer();
      await tipOf(500, "QHT4K2LMAA");
      expect(await owed("2500")).toBe(50_000);
      let state = await pay(supervisor, [
        [cashier.id, 20_000],
        [chef.id, 10_000],
      ]);
      expect(drawerOf(state).expectedCashMinor).toBe(470_000);
      state = await pay(supervisor, [[chef.id, 15_000]], {
        type: "SENT",
        paymentMethodId: "mpesa",
        reference: "QHT4K2LMZZ",
      });
      expect(state.paymentOperations!.tipPayouts!.map((row) => row.lines)).toEqual([
        [{ employeeId: chef.id, employeeName: chef.name, amountMinor: 15_000 }],
        [
          { employeeId: cashier.id, employeeName: cashier.name, amountMinor: 20_000 },
          { employeeId: chef.id, employeeName: chef.name, amountMinor: 10_000 },
        ],
      ]);
      // An ordinary pay-out is still a cost.
      state = await run(supervisor, "recordDrawerCashMovement", {
        drawerSessionId: drawerOf(state).id,
        type: "PAID_OUT",
        amountMinor: 7_000,
        reason: "Charcoal",
      });

      const report = await statement();
      const byCode = new Map(report.lines.map((row) => [row.code, row.closingSignedMinor]));
      expect(report.incomeStatement.incomeMinor).toBe(120_000);
      expect(report.incomeStatement.expenseMinor).toBe(7_000);
      expect(-byCode.get("2500")!).toBe(5_000);
      expect(byCode.get("clearing")).toBe(170_000 - 15_000);
      expect(report.cashMovement!.periodMinor).toBe(-37_000);
      expect(report.balanceSheet.differenceMinor).toBe(0);
      expect(report.trial.balanced).toBe(true);

      const rowsOf = (title: string) =>
        Object.fromEntries(summary(state, title).rows.map((row) => [String(row[0]), row[2]]));
      expect(rowsOf("Payments made (money out)")).toMatchObject({
        Cash: { minor: 30_000 },
        "M-Pesa": { minor: 15_000 },
        "Drawer cash movement": { minor: 7_000 },
      });
      expect(rowsOf("Tips paid to staff (not sales or expenses)")).toEqual({
        [cashier.name]: { minor: 20_000 },
        [chef.name]: { minor: 25_000 },
      });

      state = await run(supervisor, "closeBusinessDay", {
        businessDate,
        drawerCounts: [
          { drawerSessionId: drawerOf(state).id, countedByCurrency: { KES: 463_000 } },
        ],
        confirmed: true,
      });
      const day = state.paymentOperations!.dayCloses.find(
        (row) => row.businessDate === businessDate,
      )!;
      expect(day.snapshot!.cashVarianceMinor).toBe(0);
      expect(day.snapshot!.dailyReport!.tips).toEqual({
        currency: "KES",
        openingMinor: 0,
        leftMinor: 50_000,
        paidMinor: 45_000,
        closingMinor: 5_000,
      });
    });

    it("undoes a mistaken pay-out: cash back in the drawer, tips owed again", async () => {
      await openDrawer();
      await tipOf(500, "QHT4K2LMAA");
      const sent = { type: "SENT", paymentMethodId: "mpesa", reference: "QHT4K2LMZZ" };
      await pay(supervisor, [[cashier.id, 20_000]]);
      let state = await pay(supervisor, [[chef.id, 15_000]], sent);
      const [bySms, inCash] = state.paymentOperations!.tipPayouts!;
      const undo = (actor: ServerActor, tipPayoutId: string, reason = "Wrong person") =>
        run(actor, "undoTipPayout", { tipPayoutId, reason });
      await expect(undo(cashier, inCash!.id)).rejects.toThrow();
      await expect(undo(supervisor, inCash!.id, " ")).rejects.toThrow(/Say why/);
      await expect(undo(supervisor, "TIPOUT-NONE")).rejects.toThrow(/not found/);
      await undo(supervisor, inCash!.id);
      await expect(undo(supervisor, inCash!.id)).rejects.toThrow(/already undone/);
      expect(drawerOf(await repo.loadState(tenantId)).expectedCashMinor).toBe(500_000);
      expect(await owed("2500")).toBe(35_000);
      await undo(supervisor, bySms!.id);
      expect(await owed("2500")).toBe(50_000);
      // The code can be entered again, for the right person, and no more than is owed.
      await expect(pay(supervisor, [[chef.id, 50_001]])).rejects.toThrow(/Only/);
      state = await pay(supervisor, [[cashier.id, 15_000]], sent);

      const report = await statement();
      const byCode = new Map(report.lines.map((row) => [row.code, row.closingSignedMinor]));
      expect(report.incomeStatement.expenseMinor).toBe(0);
      expect(-byCode.get("2500")!).toBe(35_000);
      expect(byCode.get("clearing")).toBe(170_000 - 15_000);
      expect(report.cashMovement!.periodMinor).toBe(0);
      expect(report.balanceSheet.differenceMinor).toBe(0);
      expect(report.trial.balanced).toBe(true);
      // Undone the same day, neither side shows as money in or out.
      const table = summary(state, "Tips paid to staff (not sales or expenses)");
      expect(table.rows).toEqual([[cashier.name, 1, { minor: 15_000 }]]);
      // Undone on a later day, it takes one pay-out and its money back that day.
      const later = structuredClone(state);
      const moved = later.paymentOperations!.tipPayouts!.find((row) => row.id === inCash!.id)!;
      moved.businessDate = "2020-01-01";
      moved.createdAt = "2020-01-01T09:00:00.000Z";
      expect(summary(later, "Tips paid to staff (not sales or expenses)").rows).toEqual([
        [cashier.name, 0, { minor: -5_000 }],
      ]);
      const out = summary(state, "Payments made (money out)");
      expect(out.rows.map((row) => [row[0], row[2]])).toEqual([["M-Pesa", { minor: 15_000 }]]);

      state = await run(supervisor, "closeBusinessDay", {
        businessDate,
        drawerCounts: [
          { drawerSessionId: drawerOf(state).id, countedByCurrency: { KES: 500_000 } },
        ],
        confirmed: true,
      });
      const day = state.paymentOperations!.dayCloses.find(
        (row) => row.businessDate === businessDate,
      )!;
      expect(day.snapshot!.cashVarianceMinor).toBe(0);
      expect(day.snapshot!.dailyReport!.tips).toEqual({
        currency: "KES",
        openingMinor: 0,
        leftMinor: 50_000,
        paidMinor: 50_000,
        undoneMinor: 35_000,
        closingMinor: 35_000,
      });
    });

    it("never pays more than is owed, twice, to a stranger or from an empty drawer", async () => {
      await openDrawer();
      await tipOf(500, "QHT4K2LMAA");
      await expect(pay(cashier, [[cashier.id, 100]])).rejects.toThrow();
      await expect(pay(supervisor, [[chef.id, 50_001]])).rejects.toThrow(/Only/);
      await expect(pay(supervisor, [["someone-else", 100]])).rejects.toThrow(/active staff/);
      await expect(pay(supervisor, [[chef.id, -100]])).rejects.toThrow();
      await expect(pay(supervisor, [])).rejects.toThrow(/Choose who/);
      await expect(
        pay(supervisor, [
          [chef.id, 100],
          [chef.id, 100],
        ]),
      ).rejects.toThrow(/once/);
      await expect(
        pay(supervisor, [[chef.id, 100]], { type: "CASH", drawerSessionId: "elsewhere" }),
      ).rejects.toThrow(/open cash drawer/);
      const stranger = { ...supervisor, branchId: "elsewhere", assignedBranchIds: ["elsewhere"] };
      await expect(pay(stranger, [[chef.id, 100]])).rejects.toThrow();

      const sent = { type: "SENT", paymentMethodId: "mpesa", reference: "QHT4K2LMZZ" };
      await pay(supervisor, [[chef.id, 30_000]], sent);
      await expect(pay(supervisor, [[chef.id, 100]], sent)).rejects.toThrow(/already used/);
      // The last characters of a code count too, for a day.
      const short = { ...sent, reference: "x7z" };
      await pay(supervisor, [[chef.id, 100]], short);
      await expect(pay(supervisor, [[chef.id, 100]], short)).rejects.toThrow(/already used/);
      await expect(pay(supervisor, [[chef.id, 19_901]])).rejects.toThrow(/Only/);
      // The same command sent again pays nothing more.
      const again = {
        actor: supervisor,
        action: "payOutTips",
        payload: {
          type: "CASH",
          lines: [{ employeeId: chef.id, amountMinor: 10_000 }],
        },
        idempotencyKey: "tips-once",
        requestHash: "tips-once",
        correlationId: "tips-once",
      };
      await repo.commitMutation(again);
      expect((await repo.commitMutation(again)).duplicate).toBe(true);
      expect(await owed("2500")).toBe(9_900);
      expect(drawerOf(await repo.loadState(tenantId)).expectedCashMinor).toBe(490_000);
      // More tips than the drawer holds.
      await tipOf(6_000, "QHT4K2LMBB");
      await expect(pay(supervisor, [[chef.id, 500_000]])).rejects.toThrow(/does not hold/);
    });
  });

  it("refunds a sale only up to its bill, and reverses a payment only while its extra is unused", async () => {
    await openDrawer();
    const { extra, state } = await overpay("mpesa", 300, "QHT4K2LMAA");
    const refund = (amountMinor: number) =>
      paymentOrchestrator.requestRefund(state, {
        tenantId,
        transactionId: extra.paymentTransactionId,
        amountMinor,
        currency: "KES",
        reason: "Cold food",
        requestedBy: cashier.name,
      });
    expect(() => refund(120_001)).toThrow(/exceeds/);
    expect(() => refund(120_000)).not.toThrow();
    const reverse = (from: TransactionState) =>
      paymentOrchestrator.reverseTransaction(from, {
        tenantId,
        transactionId: extra.paymentTransactionId,
        actor: supervisor.name,
        reason: "Never arrived",
      });
    expect(extraOf(reverse(state), extra.id).status).toBe("REVERSED");
    // Money that reached the till on its own, put on a bill, with the rest kept afterwards.
    const direct = structuredClone(state);
    const operations = direct.paymentOperations!;
    operations.overpayments = [];
    operations.transactions = operations.transactions.map((row) => ({
      ...row,
      status: "CONFIRMED" as const,
      unallocatedAmountMinor: 30_000,
      metadata: {},
    }));
    const held = holdUnallocatedAsOverpayment(direct, supervisor, {
      transactionId: extra.paymentTransactionId,
    });
    const balance = (from: TransactionState) =>
      from
        .paymentOperations!.journals.filter(
          (row) => row.sourceType !== "PAYMENT_COLLECTION" && !isReversalOfCollection(from, row),
        )
        .flatMap((row) => row.lines)
        .filter((row) => row.accountId === "CUSTOMER_OVERPAYMENTS")
        .reduce((sum, row) => sum + row.creditMinor - row.debitMinor, 0);
    expect(balance(held)).toBe(30_000);
    expect(balance(reverse(held))).toBe(0);
    const used = await use(supervisor, extra.id, { type: "CASH", amountMinor: 100 });
    expect(() => reverse(used)).toThrow(/already used/);
  });

  it("follows the business's own choices and limit", async () => {
    await openDrawer();
    const configure = (overpayments: Record<string, unknown>) =>
      run(supervisor, "configureDailyClosing", {
        branchId,
        mode: "SUPERVISOR_DAILY_CLOSE",
        materialVarianceMinor: 50_000,
        recipientUserIds: [],
        overpayments,
      });
    await configure({ tip: false, approvalLimitMinor: 20_000 });
    const { extra } = await overpay("mpesa", 500, "QHT4K2LMAA");
    await expect(use(supervisor, extra.id, { type: "TIP", customerConsent: true })).rejects.toThrow(
      /switched off/,
    );
    // Within the limit the cashier needs nobody; above it, someone.
    let state = await use(cashier, extra.id, { type: "CASH", amountMinor: 20_000 });
    expect(extraOf(state, extra.id).settlements[0]!.status).toBe("COMPLETED");
    state = await use(cashier, extra.id, { type: "CASH", amountMinor: 30_000 });
    expect(extraOf(state, extra.id).settlements[1]!.status).toBe("AWAITING_APPROVAL");
    state = await run(supervisor, "decideOverpayment", {
      overpaymentId: extra.id,
      settlementId: extraOf(state, extra.id).settlements[1]!.id,
      decision: "REJECT",
      reason: "Pay by M-Pesa instead",
    });
    await configure({ tip: true });
    // A tip always needs the customer's word.
    await expect(use(cashier, extra.id, { type: "TIP" })).rejects.toThrow(/agreed/);
    // Another branch or business can't touch it.
    const stranger = { ...supervisor, branchId: "elsewhere", assignedBranchIds: ["elsewhere"] };
    await expect(use(stranger, extra.id, { type: "CASH" })).rejects.toThrow();
    expect(await owed("2400")).toBe(30_000);
  });

  it("cuts the amount to the bill when the till did not ask to keep the extra", async () => {
    await openDrawer();
    const order = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    await cook(order.id);
    const invoice = await bill(order.id);
    const state = await settle(invoice.id, "mpesa", 900, "QHT4K2LMAA");
    expect(state.paymentOperations!.transactions[0]!.amountMinor).toBe(80_000);
    expect(state.paymentOperations!.overpayments ?? []).toEqual([]);
  });

  it("carries credit to the next day without counting it as new money", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-14T12:00:00.000Z"));
    businessDate = "2026-12-14";
    await openDrawer();
    const { extra } = await overpay("mpesa", 1000, "QHT4K2LMAA");
    vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
    businessDate = "2026-12-15";
    const order = await placeOrder("DINE_IN", [line("Pilau", 800, 1)]);
    await cook(order.id);
    const invoice = await bill(order.id);
    const state = await use(cashier, extra.id, {
      type: "INVOICE",
      invoiceId: invoice.id,
      amountMinor: 80_000,
    });
    expect(summary(state, "Payments received (money in)").totals).toEqual([
      ["Total", 0, { minor: 0 }],
    ]);
    expect(summary(state, "Sales per payment method").rows).toContainEqual([
      "Customer credit",
      1,
      { minor: 80_000 },
    ]);
    const scope = { tenantId, branchId, currency: "KES" };
    expect(overpaymentDaySummary(state, { ...scope, businessDate: "2026-12-14" })).toMatchObject({
      openingMinor: 0,
      receivedMinor: 100_000,
      closingMinor: 100_000,
    });
    expect(overpaymentDaySummary(state, { ...scope, businessDate: "2026-12-15" })).toMatchObject({
      openingMinor: 100_000,
      receivedMinor: 0,
      usedOnBillsMinor: 80_000,
      closingMinor: 20_000,
    });
    expect(await owed("2400")).toBe(20_000);
  });
});
