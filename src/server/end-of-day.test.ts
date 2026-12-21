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
  expect(summary[0].rows[3][1]).toEqual({ minor: 25000 });
  expect(summary[0].totals?.[0][1]).toEqual({ minor: 25000 });
  expect(summary[1].rows).toContainEqual(["Marketplace receivable", { minor: 25000 }]);
  expect(summary[3].totals).toEqual([["Total", { minor: 0 }]]);
  expect(summary.at(-1)?.rows).toContainEqual(["Voided invoices", 1, { minor: 25000 }]);
  const sheets = workbookSheets(report);
  expect(sheets.map((s) => s.sheet)).toEqual(["Summary", "Detailed", "Analysis", "Shifts"]);
  expect(sheets[1].data.flat()).toContainEqual({ value: "=1+1", type: String });
});
