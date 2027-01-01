import { expect, it } from "vitest";
import { endOfDay } from "./end-of-day";
import { tradingHours, validReportRange } from "@/finance/end-of-day";
import { workbookSheets } from "@/finance/end-of-day-export";
import { createEmptyTransactionState, type BillingRecord } from "@/lib/transaction-engine";

const businessDate = "2026-12-20";
const scope = {
  tenantId: "one",
  branchId: "west",
  currency: "KES",
  timeZone: "Africa/Nairobi",
  branch: "West",
  businessDate,
  cutoff: 240,
  users: new Map<string, string>(),
  methods: [],
  ...tradingHours(businessDate, 240),
};
const stamp = "2026-12-21T00:59:59.999Z";
const bill: BillingRecord = {
  id: "B1",
  tenantId: "one",
  branchId: "west",
  branch: "West",
  issuedAt: stamp,
  dueAt: stamp,
  customer: "Guest",
  orderIds: ["order"],
  subtotal: 250,
  tax: 0,
  total: 250,
  paid: 0,
  status: "PENDING",
  paymentStatus: "UNPAID",
  lines: [{ id: "line", quantity: 2, unitPrice: 125, name: "=1+1", category: "Sides" }],
};

it("applies inclusive seconds, overnight trading hours and server bounds", () => {
  expect(tradingHours(businessDate, 0)).toEqual({
    from: businessDate + "T00:00:00",
    to: businessDate + "T23:59:59",
  });
  expect(scope.to).toBe("2026-12-21T03:59:59");
  expect(validReportRange(scope.to, scope.from)).toBe(false);
  expect(validReportRange("2026-02-30T00:00:00", scope.to)).toBe(false);
  expect(validReportRange("2026-01-01T00:00:00", scope.to)).toBe(false);
  const state = createEmptyTransactionState("one");
  state.bills.push(
    bill,
    { ...bill, id: "next", issuedAt: "2026-12-21T01:00:00Z" },
    { ...bill, tenantId: "two" },
    { ...bill, branchId: "east" },
  );
  expect(endOfDay(state, scope).sections.Detailed[0].rows).toHaveLength(1);
  expect(
    endOfDay(state, { ...scope, businessDate: undefined, from: scope.to }).sections.Detailed[0]
      .rows,
  ).toHaveLength(1);
  expect(() => endOfDay(state, { ...scope, tenantId: "two" })).toThrow();
});

it("distinguishes documented credit from unpaid invoices and marketplace receivables", () => {
  const state = createEmptyTransactionState("one");
  state.bills.push(
    bill,
    { ...bill, id: "unpaid" },
    {
      ...bill,
      id: "provider",
      status: "PROVIDER_RECEIVABLE",
      paymentStatus: "PROVIDER_RECEIVABLE",
    },
    { ...bill, id: "void", status: "VOID" },
  );
  state.paymentOperations!.customerAccountEntries.push({
    id: "charge",
    sourceId: bill.id,
    tenantId: "one",
    branchId: "west",
    type: "INVOICE",
    amountMinor: 25000,
    currency: "KES",
    customerAccountId: "account",
    occurredAt: stamp,
    actor: "manager",
  });
  const report = endOfDay(state, scope);
  const summary = report.sections.Summary;
  expect(summary[0].rows[0][1]).toEqual({ minor: 50000 });
  expect(summary[0].rows.at(-1)![1]).toEqual({ minor: 25000 });
  expect(summary[0].totals?.[0][1]).toEqual({ minor: 25000 });
  expect(summary[1].rows).toContainEqual(["Owed by delivery apps", 0, { minor: 25000 }]);
  expect(summary[1].rows).toContainEqual(["House account", 1, { minor: 25000 }]);
  expect(summary[3].totals).toEqual([["Total", 0, { minor: 0 }]]);
  expect(summary.at(-1)?.rows).toContainEqual(["Voided invoices", 1, { minor: 25000 }]);
  const sheets = workbookSheets(report);
  expect(sheets.map((s) => s.sheet)).toEqual(["Summary", "Detailed", "Analysis", "Shifts"]);
  expect(sheets[1].data.flat()).toContainEqual({ value: "=1+1", type: String });
});

it("counts an order entered late in the hour the customer ordered, and lists it", () => {
  const state = createEmptyTransactionState("one");
  state.bills.push({ ...bill, status: "PAID", paymentStatus: "PAID", orderIds: ["late"] });
  const entered = Date.parse(stamp);
  const orderedAt = new Date(entered - 2 * 60 * 60_000).toISOString();
  const order = {
    id: "late",
    tenantId: "one",
    branchId: "west",
    branch: "West",
    status: "PAID",
    paymentStatus: "PAID",
    cashier: "Amina",
    channel: "Table",
    createdAt: stamp,
    updatedAt: stamp,
    businessDate: bill.businessDate,
    lines: [],
    total: 250,
  };
  const hours = (orders: unknown[]) => {
    state.orders = orders as typeof state.orders;
    return endOfDay(state, scope).sections.Analysis;
  };
  const hourOf = (sections: ReturnType<typeof hours>) =>
    Number(/(\d{2}):00$/.exec(String(sections[0]!.rows[0]![0]))![1]);
  const usual = hours([order]);
  const late = hours([{ ...order, orderedAt }]);
  expect(usual.map((section) => section.title)).not.toContain("Orders entered late");
  expect((hourOf(usual) - hourOf(late) + 24) % 24).toBe(2);
  // Merged with an order entered on time, each keeps its own hour and the total is unchanged.
  state.bills[0]!.orderIds = ["late", "usual"];
  const merged = hours([
    { ...order, orderedAt, total: 100 },
    { ...order, id: "usual", total: 150 },
  ]);
  expect(merged[0]!.rows.map((row) => row[1])).toEqual([{ minor: 10000 }, { minor: 15000 }]);
  expect(late.find((section) => section.title === "Orders entered late")!.rows).toEqual([
    [expect.any(String), expect.any(String), "late", "Amina", { minor: 25000 }],
  ]);
});

it("puts money taken here for an app order under how it was paid, and only the rest as owed", () => {
  const state = createEmptyTransactionState("one");
  state.bills.push({
    ...bill,
    status: "PROVIDER_RECEIVABLE",
    paymentStatus: "PROVIDER_RECEIVABLE",
  });
  const transaction = {
    id: "TX1",
    tenantId: "one",
    branchId: "west",
    paymentMethodId: "mpesa",
    direction: "COLLECTION",
    status: "CONFIRMED",
    amountMinor: 10000,
    currency: "KES",
    occurredAt: stamp,
    metadata: { collectionPurpose: "DIRECT_COMPANY_COLLECTION" },
  };
  // Cash still with the rider has not reached the restaurant.
  const withRider = {
    ...transaction,
    id: "TX2",
    amountMinor: 5000,
    metadata: { collectionPurpose: "RIDER_CUSTODY" },
  };
  state.paymentOperations!.transactions.push(transaction as never, withRider as never);
  state.paymentOperations!.custodyObligations.push({
    id: "O1",
    tenantId: "one",
    branchId: "west",
    orderId: "order",
    status: "PARTIALLY_COLLECTED",
    paymentTransactionIds: ["TX1", "TX2"],
  } as never);
  const methods = [
    {
      id: "mpesa",
      code: "MPESA",
      displayName: "M-Pesa",
      category: "DIGITAL_WALLET" as const,
      enabled: true,
      tenantId: "one",
    },
  ];
  const [, byMethod] = endOfDay(state, { ...scope, methods }).sections.Summary;
  expect(byMethod.rows).toEqual([
    ["M-Pesa", 1, { minor: 10000 }],
    ["Owed by delivery apps", 0, { minor: 15000 }],
  ]);
  expect(byMethod.totals?.[0]).toEqual(["Total billed", 1, { minor: 25000 }]);
});

it("uses configured names and IDs, retains historical activity and excludes credit from collections", () => {
  const state = createEmptyTransactionState("one");
  const method = {
    id: "terms",
    code: "A",
    displayName: "Office tab",
    category: "CREDIT" as const,
    enabled: true,
    tenantId: "one",
  };
  const methods = [
    method,
    { ...method, id: "new", code: "B", category: "CUSTOM" as const, displayName: "New voucher" },
    { ...method, id: "old", code: "C", displayName: "Archived", enabled: false },
    { ...method, id: "other", code: "D", displayName: "Hidden", enabled: false },
    { ...method, id: "foreign", code: "E", displayName: "Private", tenantId: "two" },
  ];
  state.bills.push(bill);
  for (const [id, paymentMethodId, amountMinor] of [
    ["a", "terms", 10000],
    ["b", "old", 15000],
  ] as const) {
    state.paymentOperations!.customerAccountEntries.push({
      id,
      paymentMethodId,
      amountMinor,
      sourceId: bill.id,
      tenantId: "one",
      branchId: "west",
      type: "INVOICE",
      currency: "KES",
      customerAccountId: "account",
      occurredAt: stamp,
      actor: "manager",
    });
  }
  const report = endOfDay(state, { ...scope, methods });
  const summary = report.sections.Summary;
  expect(summary[1].rows).toEqual([
    ["Office tab", 1, { minor: 10000 }],
    ["New voucher", 0, { minor: 0 }],
    ["Archived", 1, { minor: 15000 }],
  ]);
  expect(summary.at(-1)?.rows).toContainEqual(["Total credit sales", 2, { minor: 25000 }]);
  expect(summary[3].totals).toEqual([["Total", 0, { minor: 0 }]]);
  expect(workbookSheets(report)[0].data).toContainEqual([
    { value: "Office tab", type: String },
    { value: 1, type: Number },
    expect.objectContaining({ value: 100, type: Number }),
  ]);
});

it("counts a single provider payment allocated across two invoices once, even with matching display names", () => {
  const state = createEmptyTransactionState("one");
  const method = {
    id: "bank",
    code: "WIRE",
    displayName: "Transfer",
    tenantId: "one",
    category: "BANK_TRANSFER" as const,
    enabled: true,
  };
  const common = {
    tenantId: "one",
    branchId: "west",
    currency: "KES",
    createdAt: stamp,
    createdBy: "operator",
  };
  const ops = state.paymentOperations!;
  ops.transactions.push({
    ...common,
    id: "tx",
    paymentMethodId: "bank",
    direction: "COLLECTION",
    amountMinor: 50000,
    unallocatedAmountMinor: 0,
    status: "CONFIRMED",
    providerTransactionId: "ref",
    merchantReference: "ref",
    occurredAt: stamp,
    metadata: { legacyPaymentId: "p2" },
  });
  for (const id of ["1", "2"]) {
    state.bills.push({ ...bill, id, status: "PAID", paymentStatus: "PAID", paid: 250 });
    ops.allocations.push({
      ...common,
      id,
      paymentTransactionId: "tx",
      invoiceId: id,
      amountMinor: 25000,
    });
    state.payments.push({
      ...common,
      id: "p" + id,
      invoiceId: id,
      orderId: id,
      branch: "West",
      method: id === "1" ? "WIRE" : "bank",
      provider: "bank",
      amount: 250,
      reference: "ref",
      cashier: "operator",
      terminal: "till",
      timestamp: stamp,
      reconciliationStatus: "MATCHED",
      settlementStatus: "SETTLED",
    });
  }
  const summary = endOfDay(state, {
    ...scope,
    methods: [method, { ...method, id: "second", code: "ALT" }],
  }).sections.Summary;
  expect(summary[1].rows).toEqual([
    ["Transfer (WIRE)", 1, { minor: 50000 }],
    ["Transfer (ALT)", 0, { minor: 0 }],
  ]);
  expect(summary[3].rows).toEqual([["Transfer (WIRE)", 1, { minor: 50000 }]]);
});

it("keeps gift card and loyalty redemptions out of money received", () => {
  const state = createEmptyTransactionState("one");
  const method = {
    id: "points",
    code: "PTS",
    displayName: "Loyalty points",
    tenantId: "one",
    category: "LOYALTY" as const,
    enabled: true,
  };
  state.bills.push({ ...bill, status: "PAID", paymentStatus: "PAID", paid: 100 });
  state.paymentOperations!.transactions.push({
    id: "redeem",
    tenantId: "one",
    branchId: "west",
    paymentMethodId: "points",
    direction: "COLLECTION",
    amountMinor: 10000,
    unallocatedAmountMinor: 0,
    currency: "KES",
    status: "CONFIRMED",
    occurredAt: stamp,
    createdAt: stamp,
    createdBy: "operator",
    merchantReference: bill.id,
    metadata: { customerValueType: "LOYALTY", customerValueId: "card" },
  });
  const summary = endOfDay(state, { ...scope, methods: [method] }).sections.Summary;
  expect(summary[3].totals).toEqual([["Total", 0, { minor: 0 }]]);
});

it("lists the day's deliveries with a total, without changing sales", () => {
  const state = createEmptyTransactionState("one");
  const order = {
    tenantId: "one",
    branchId: "west",
    branch: "West",
    customer: "Guest",
    channel: "TAKEAWAY",
    status: "SENT_TO_KITCHEN",
    createdAt: stamp,
    lines: [],
    total: 600,
    delivery: {
      status: "UNASSIGNED",
      charge: { amountMinor: 20000, beneficiary: "RIDER", source: "ORDER" },
    },
  };
  state.orders.push(
    ...([
      { ...order, id: "O1" },
      { ...order, id: "O2", status: "CANCELLED" },
      { ...order, id: "O3", createdAt: "2026-12-21T01:00:00Z" },
      { ...order, id: "O4", delivery: undefined },
    ] as unknown as typeof state.orders),
  );
  const channels = [
    { id: "t", code: "TAKEAWAY", displayName: "Take away", channelType: "TAKEAWAY", metadata: {} },
  ] as unknown as NonNullable<Parameters<typeof endOfDay>[1]["channels"]>;
  const report = endOfDay(state, { ...scope, channels });
  const summary = report.sections.Summary.find((s) => s.title.startsWith("Deliveries"))!;
  expect(summary.rows).toEqual([["Take away", 1, { minor: 20000 }, { minor: 60000 }]]);
  expect(summary.totals).toEqual([["Total deliveries", 1, { minor: 20000 }, { minor: 60000 }]]);
  const detail = report.sections.Detailed.find((s) => s.title === "Deliveries")!;
  expect(detail.rows.map((row) => row[1])).toEqual(expect.arrayContaining(["O1", "O2"]));
  expect(detail.rows).toHaveLength(2);
  expect(report.sections.Summary[0]!.rows[0]).toEqual(["Gross sales (with tax)", { minor: 0 }]);
  expect(workbookSheets(report)).toHaveLength(4);
});
