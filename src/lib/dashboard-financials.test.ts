import { describe, expect, it } from "vitest";
import { tradingHours } from "@/finance/end-of-day";
import { endOfDay } from "@/server/end-of-day";
import { buildDashboardFinancials } from "@/lib/dashboard-financials";
import { createEmptyTransactionState, type TransactionState } from "@/lib/transaction-engine";
import type { Branch } from "@/platform/types";

const tenantId = "dashboard-tenant";
const branch: Branch = {
  id: "dashboard-branch",
  tenantId,
  code: "NBO",
  name: "Nairobi",
  address: "",
  phone: "",
  email: "",
  timezone: "Africa/Nairobi",
  currency: "KES",
  active: true,
  metadata: { businessDayCutoffMinutes: 240 },
};

function addSale(
  state: TransactionState,
  input: { id: string; timestamp: string; subtotal: number; tax: number; businessDate?: string },
) {
  const total = input.subtotal + input.tax;
  state.orders.push({
    id: `order-${input.id}`,
    tenantId,
    branchId: branch.id,
    branch: branch.name,
    customer: "Guest",
    channel: "DINE_IN",
    cashier: "Cashier",
    status: "PAID",
    paymentStatus: "PAID",
    createdAt: input.timestamp,
    updatedAt: input.timestamp,
    ...(input.businessDate ? { businessDate: input.businessDate } : {}),
    lines: [],
    subtotal: input.subtotal,
    tax: input.tax,
    total,
  });
  state.bills.push({
    id: `invoice-${input.id}`,
    tenantId,
    branchId: branch.id,
    orderIds: [`order-${input.id}`],
    branch: branch.name,
    customer: "Guest",
    status: "PAID",
    paymentStatus: "PAID",
    issuedAt: input.timestamp,
    dueAt: input.timestamp,
    ...(input.businessDate ? { businessDate: input.businessDate } : {}),
    lines: [],
    subtotal: input.subtotal,
    tax: input.tax,
    total,
    paid: total,
  });
  state.payments.push({
    id: `payment-${input.id}`,
    tenantId,
    branchId: branch.id,
    invoiceId: `invoice-${input.id}`,
    orderId: `order-${input.id}`,
    branch: branch.name,
    method: "CASH",
    provider: "Cash",
    amount: total,
    currency: "KES",
    reference: `cash-${input.id}`,
    cashier: "Cashier",
    terminal: "POS",
    timestamp: input.timestamp,
    ...(input.businessDate ? { businessDate: input.businessDate } : {}),
    reconciliationStatus: "RECONCILED",
    settlementStatus: "NOT_REQUIRED",
  });
}

describe("dashboard canonical financial periods", () => {
  it("uses branch cutoff dates and canonical settled revenue for every period", () => {
    const state = createEmptyTransactionState(tenantId);
    addSale(state, {
      id: "before-cutoff",
      timestamp: "2026-09-30T00:30:00.000Z",
      subtotal: 100,
      tax: 16,
    });
    addSale(state, {
      id: "after-cutoff",
      timestamp: "2026-09-30T04:30:00.000Z",
      subtotal: 200,
      tax: 32,
    });
    state.orders.push({
      ...state.orders[0]!,
      id: "order-unsettled",
      status: "SERVED",
      paymentStatus: "UNPAID",
      subtotal: 500,
      tax: 80,
      total: 580,
    });

    const today = buildDashboardFinancials({
      state,
      tenantId,
      branches: [branch],
      period: "Today",
      now: new Date("2026-09-30T00:45:00.000Z"),
      currency: "KES",
      fallbackTimeZone: "UTC",
      locale: "en-KE",
    });
    expect(today).toMatchObject({ netSales: 100, collected: 116 });
    expect(today.orders).toHaveLength(2);
    expect(today.branches[0]).toMatchObject({ sales: 100, orders: 2 });
    expect(today.trend.reduce((sum, row) => sum + row.sales, 0)).toBe(100);
    // Ordered activity intentionally includes unsettled orders and tax; it is
    // labeled separately from settled net revenue in the dashboard.
    expect(today.channels.reduce((sum, row) => sum + row.value, 0)).toBe(696);

    const month = buildDashboardFinancials({
      state,
      tenantId,
      branches: [branch],
      period: "Month",
      now: new Date("2026-09-30T08:00:00.000Z"),
      currency: "KES",
      fallbackTimeZone: "UTC",
      locale: "en-KE",
    });
    expect(month.netSales).toBe(300);
    expect(month.collected).toBe(348);
  });

  it("scopes product rankings and payment summaries without counting app balances as cash", () => {
    const state = createEmptyTransactionState(tenantId);
    const timestamp = "2026-09-30T08:00:00Z";
    addSale(state, { id: "cash", timestamp, subtotal: 200, tax: 32 });
    addSale(state, { id: "card", timestamp, subtotal: 100, tax: 16 });
    addSale(state, {
      id: "previous",
      timestamp: "2026-09-29T08:00:00Z",
      subtotal: 300,
      tax: 48,
    });
    state.payments[1]!.method = "CARD";
    state.orders[0]!.lines = [
      {
        id: "line-1",
        productId: "tea",
        name: "Tea",
        category: "Drinks",
        quantity: 2,
        unitPrice: 100,
      },
    ];
    state.orders[1]!.lines = [
      {
        id: "line-2",
        productId: "tea",
        name: "Tea",
        category: "Drinks",
        quantity: 1,
        unitPrice: 100,
      },
    ];
    state.orders[2]!.lines = [
      {
        id: "line-3",
        productId: "tea",
        name: "Tea",
        category: "Drinks",
        quantity: 3,
        unitPrice: 100,
      },
    ];
    state.orders.push({
      ...state.orders[0]!,
      id: "unpaid",
      status: "SERVED",
      paymentStatus: "UNPAID",
    });
    state.orders.push({
      ...state.orders[0]!,
      id: "other-branch",
      branchId: "other-branch",
    });
    state.marketplaceReceivables.push({
      id: "app-balance",
      tenantId,
      branchId: branch.id,
      branch: branch.name,
      orderId: "order-card",
      invoiceId: "invoice-card",
      connectionId: "app",
      providerId: "delivery-app",
      externalOrderId: "external-1",
      currency: "KES",
      grossAmount: 116,
      externallyCollectedAmount: 100,
      platformExpectedAmount: 80,
      settledAmount: 20,
      outstandingAmount: 60,
      status: "PARTIALLY_SETTLED",
      receivableAccount: "app-receivable",
      createdAt: timestamp,
      updatedAt: timestamp,
      metadata: {},
    });
    const report = buildDashboardFinancials({
      state,
      tenantId,
      branches: [branch],
      period: "Today",
      now: new Date(timestamp),
      currency: "KES",
      fallbackTimeZone: "UTC",
      locale: "en-KE",
    });
    expect(report.topProducts).toEqual([
      { id: "product:tea", name: "Tea", quantity: 3, value: 300 },
    ]);
    expect(report.paymentBreakdown).toEqual([
      { method: "CASH", value: 232 },
      { method: "CARD", value: 116 },
    ]);
    expect(report.collected).toBe(348);
    expect(report.marketplaceOutstanding).toBe(60);
  });

  it("uses each branch's own accounting calendar", () => {
    const state = createEmptyTransactionState(tenantId);
    addSale(state, { id: "cutoff", timestamp: "2026-09-30T00:30:00Z", subtotal: 100, tax: 16 });
    const otherBranch = {
      ...branch,
      id: "utc-branch",
      name: "UTC",
      timezone: "UTC",
      metadata: { businessDayCutoffMinutes: 0 },
    };
    state.orders.push({
      ...state.orders[0],
      id: "utc-order",
      branchId: otherBranch.id,
      branch: otherBranch.name,
    });
    state.bills.push({
      ...state.bills[0],
      id: "utc-bill",
      orderIds: ["utc-order"],
      branchId: otherBranch.id,
      branch: otherBranch.name,
    });
    const result = buildDashboardFinancials({
      state,
      tenantId,
      branches: [branch, otherBranch],
      period: "Today",
      now: new Date("2026-09-30T00:45:00Z"),
      currency: "KES",
      fallbackTimeZone: "UTC",
      locale: "en-KE",
    });
    expect(result.netSales).toBe(200);
    expect(result.branches.map((row) => row.sales)).toEqual([100, 100]);
  });

  // Formatters hold memory outside the JavaScript heap: one per order crashed the browser tab.
  it("does not make a date formatter for every order", () => {
    const state = createEmptyTransactionState(tenantId);
    for (let index = 0; index < 300; index += 1)
      addSale(state, {
        id: String(index),
        timestamp: new Date(Date.UTC(2026, 11, 30, 6 + (index % 12))).toISOString(),
        subtotal: 100,
        tax: 0,
      });
    const Original = Intl.DateTimeFormat;
    let made = 0;
    Intl.DateTimeFormat = new Proxy(Original, {
      construct(target, args) {
        made += 1;
        return Reflect.construct(target, args) as object;
      },
    });
    try {
      const result = buildDashboardFinancials({
        state,
        tenantId,
        branches: [branch],
        period: "Today",
        now: new Date("2026-12-30T18:00:00.000Z"),
        currency: "KES",
        fallbackTimeZone: "Africa/Nairobi",
        locale: "en-KE",
      });
      expect(result.hourly).toHaveLength(12);
      expect(result.hourly[0]).toEqual({ h: "09:00", v: 2500 });
      expect(made).toBeLessThan(20);
    } finally {
      Intl.DateTimeFormat = Original;
    }
  });
});

it("counts the food and the app's extra as sales, and the rider's delivery on its own", () => {
  const state = createEmptyTransactionState(tenantId);
  addSale(state, {
    id: "app",
    timestamp: "2027-01-01T07:08:56.000Z",
    subtotal: 556.03,
    tax: 68.97,
  });
  const financialComponents = {
    version: 1 as const,
    currency: "KES",
    grossSalesMinor: 45_603,
    discountsMinor: 0,
    netSalesMinor: 45_603,
    serviceChargeMinor: 0,
    deliveryChargeMinor: 10_000,
    deliveryPayableMinor: 10_000,
    taxMinor: 6_897,
    totalMinor: 62_500,
  };
  state.orders[0]!.financialComponents = financialComponents;
  state.bills[0]!.financialComponents = financialComponents;
  const report = buildDashboardFinancials({
    state,
    tenantId,
    branches: [branch],
    period: "Today",
    now: new Date("2027-01-01T09:00:00.000Z"),
    currency: "KES",
    fallbackTimeZone: "Africa/Nairobi",
    locale: "en-KE",
  });
  expect(report).toMatchObject({
    grossSales: 525,
    netSales: 456.03,
    deliveries: 100,
    orderValue: 525,
    channels: [{ name: "DINE_IN", value: 525 }],
    branches: [{ sales: 456.03 }],
  });
  expect(report.trend.at(-1)!.sales).toBe(456.03);
  expect(report.hourly.map((row) => row.v)).toEqual([525]);

  // The end-of-day report says the same, and still accounts for everything billed.
  const day = endOfDay(state, {
    tenantId,
    branchId: branch.id,
    branch: branch.name,
    businessDate: "2027-01-01",
    ...tradingHours("2027-01-01", 240),
    cutoff: 240,
    currency: "KES",
    timeZone: "Africa/Nairobi",
    methods: [],
    users: new Map(),
  });
  expect(day.sections.Summary[0]!.rows.slice(0, 5)).toEqual([
    ["Gross sales (with tax)", { minor: 52_500 }],
    ["Tax in those sales", { minor: 6_897 }],
    ["Net sales (without tax)", { minor: 45_603 }],
    ["Deliveries", { minor: 10_000 }],
    ["Total billed (gross sales + deliveries)", { minor: 62_500 }],
  ]);
  expect(day.sections.Summary[2]!.totals!.slice(0, 3)).toEqual([
    ["Gross sales", 0, { minor: 52_500 }],
    ["Deliveries", "", { minor: 10_000 }],
    ["Total billed", "", { minor: 62_500 }],
  ]);
});
