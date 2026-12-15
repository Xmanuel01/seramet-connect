import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyTransactionState, type BillingRecord } from "@/lib/transaction-engine";
import type { ServerActor } from "@/lib/seramet-auth";
import { allPermissionCodes } from "@/platform/permissions";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import { businessDateForTimestamp } from "@/lib/business-date";
import { FinancialLedgerService } from "@/finance/financial-ledger-service";
import { DocumentListService } from "@/server/documents-api";
import { balanceSheet, profitAndLoss } from "@/finance/StatementsPage";
import { SerametPrintService } from "@/lib/seramet-print-service";
import { PeriodCloseService } from "@/finance/period-close-service";
import { PayrollLedgerService } from "@/finance/payroll-ledger-service";
import { postedJournalStatements } from "@/server/database/posted-journal";
import { receiptRecordToPrintOrder } from "@/lib/print-order-adapter";

// A whole trading day through the same server commands the till sends, with ledger posting
// on as in production: float, sales, change, a refund, a payout, a safe drop, a short count
// and the close. The books must balance and match the cash in the drawer.

let db: SqliteD1TestDatabase;
let repo: D1AuthoritativeTransactionRepository;
const tenantId = "day-tenant";
const branchId = "day-branch";
const actor: ServerActor = {
  id: "day-cashier",
  name: "Flow cashier",
  tenantId,
  branchId,
  branch: branchId,
  role: "Manager",
  roleIds: [],
  permissions: [...allPermissionCodes],
  assignedBranchIds: [branchId],
  assignedBranches: [{ id: branchId, name: branchId }],
  branchScope: { type: "BRANCH", branchId },
};

// Refunds are approved by a different employee from the one who requested them.
const approver: ServerActor = { ...actor, id: "day-manager", name: "Flow manager" };

let businessDate = "";
let command = 0;

function invoice(id: string, totalMinor: number): BillingRecord {
  // No VAT or service here: every sale is food at its menu price.
  const stamp = new Date().toISOString();
  const businessDate = businessDateForTimestamp(stamp, "Africa/Nairobi", 240);
  return {
    id,
    tenantId,
    branchId,
    branch: branchId,
    orderIds: [`${id}-order`],
    customer: "Walk-in",
    status: "OPEN",
    paymentStatus: "UNPAID",
    issuedAt: stamp,
    dueAt: stamp,
    businessDate,
    lines: [
      {
        id: `${id}-line`,
        name: "Meal",
        category: "Mains",
        quantity: 1,
        unitPrice: totalMinor / 100,
      },
    ],
    subtotal: totalMinor / 100,
    tax: 0,
    total: totalMinor / 100,
    paid: 0,
    financialComponents: {
      version: 1,
      currency: "KES",
      grossSalesMinor: totalMinor,
      discountsMinor: 0,
      netSalesMinor: totalMinor,
      serviceChargeMinor: 0,
      taxMinor: 0,
      totalMinor,
    },
  };
}

async function run(action: string, payload: unknown, by: ServerActor = actor) {
  command += 1;
  return repo.commitMutation({
    actor: by,
    action,
    payload,
    idempotencyKey: `day-command-${command}`,
    requestHash: `day-hash-${command}`,
    correlationId: `day-correlation-${command}`,
  });
}

async function statement(from = businessDate, to = from) {
  return new FinancialLedgerService(db, actor).statement({ branchId, from, to });
}

beforeEach(async () => {
  db = createMigratedTestDatabase();
  const stamp = new Date().toISOString();
  businessDate = businessDateForTimestamp(stamp, "Africa/Nairobi", 240);
  command = 0;
  const exec = (sql: string, ...values: unknown[]) =>
    db
      .prepare(sql)
      .bind(...values)
      .run();
  await exec(
    "INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
    tenantId,
    tenantId,
    tenantId,
    tenantId,
    stamp,
    stamp,
  );
  await exec(
    "INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,?,?,?,'Africa/Nairobi',240,1,'{}')",
    tenantId,
    branchId,
    branchId,
    branchId,
  );
  await exec(
    "INSERT INTO users (tenant_id,id,name,active,payload_json,created_at,updated_at) VALUES (?,?,'Cashier',1,'{}',?,?)",
    tenantId,
    actor.id,
    stamp,
    stamp,
  );
  // A small chart of accounts, mapped and approved the way Setup Centre leaves it.
  for (const [key, id, type] of [
    ["CUSTOMER_RECEIVABLE", "receivable", "ASSET"],
    ["SALES_REVENUE", "revenue", "INCOME"],
    ["TAX_PAYABLE", "vat", "LIABILITY"],
    ["SERVICE_CHARGE", "service", "INCOME"],
    ["CASH", "drawer-cash", "CASH"],
    ["PAYMENT_CLEARING", "clearing", "ASSET"],
    ["REFUNDS", "refunds", "REVENUE"],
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
      actor.id,
      stamp,
    );
  }
  await exec(
    "INSERT INTO payment_methods (tenant_id,id,code,category,active,payload_json) VALUES (?,?,?,?,1,?)",
    tenantId,
    "cash",
    "CASH",
    "CASH",
    JSON.stringify({
      id: "cash",
      tenantId,
      code: "CASH",
      category: "CASH",
      displayName: "Cash",
      enabled: true,
      metadata: {},
    }),
  );
  await hydrateSeededTenantsForTests(db, {});
  repo = new D1AuthoritativeTransactionRepository(db, { requireInvoiceLedger: true });
});

afterEach(() => {
  db.close();
  setConfigurationRepositoryForTests();
});

async function accountMinor(accountId: string) {
  const row = await db
    .prepare(
      "SELECT COALESCE(SUM(l.debit_minor),0)-COALESCE(SUM(l.credit_minor),0) AS balance FROM journal_lines l JOIN journal_entries e ON e.tenant_id=l.tenant_id AND e.id=l.journal_entry_id WHERE l.tenant_id=? AND l.account_id=? AND e.status='POSTED'",
    )
    .bind(tenantId, accountId)
    .first<{ balance: number }>();
  return Number(row?.balance ?? 0);
}

async function issue(...bills: BillingRecord[]) {
  const state = await repo.loadState(tenantId);
  state.bills.push(...bills);
  await repo.saveState(state, actor, "Issue sales");
}

async function openDrawer(floatMinor: number) {
  const opened = await run("openPaymentDrawer", {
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
  return opened.state.paymentOperations!.drawerSessions.find((d) => d.status === "OPEN")!.id;
}

async function payCash(invoiceId: string, amountMinor: number, tenderedMinor = amountMinor) {
  return run("applyConfiguredPayment", {
    invoiceId,
    paymentMethodId: "cash",
    amountMinor,
    tenderedAmountMinor: tenderedMinor,
  });
}

async function closeDay(drawerId: string, shortMinor = 0) {
  const state = await repo.loadState(tenantId);
  const drawer = state.paymentOperations!.drawerSessions.find((d) => d.id === drawerId)!;
  const expected = drawer.currencyBalances["KES"]!.expectedCashMinor;
  return run("closeBusinessDay", {
    businessDate,
    confirmed: true,
    drawerCounts: [
      {
        drawerSessionId: drawerId,
        countedByCurrency: { KES: expected - shortMinor },
        ...(shortMinor ? { varianceReason: "Short at count" } : {}),
      },
    ],
  });
}

/** Moves the clock to midday of a date in Nairobi, so the business date is that date. */
function tradeOn(date: string) {
  vi.setSystemTime(new Date(`${date}T12:00:00+03:00`));
  businessDate = date;
}

describe("a full trading day", () => {
  afterEach(() => vi.useRealTimers());

  it("balances the books and matches the drawer through to the close", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    tradeOn("2026-11-02");
    // Four sales: two paid in cash, one refunded in part, one left on account.
    await issue(
      invoice("sale-1", 100_000),
      invoice("sale-2", 250_000),
      invoice("sale-3", 80_000),
      invoice("sale-4", 60_000),
    );
    const drawerId = await openDrawer(500_000);
    await payCash("sale-1", 100_000);
    await payCash("sale-2", 250_000, 300_000);
    const third = await payCash("sale-3", 80_000);
    expect(await accountMinor("drawer-cash")).toBe(430_000);

    // A 200.00 cash refund on sale-3: approval alone moves no money.
    const receipt = third.state.receipts.find((row) => row.invoiceId === "sale-3")!;
    const requested = await run("requestRefund", {
      input: {
        tenantId,
        branchId,
        orderId: "sale-3-order",
        invoiceId: "sale-3",
        receiptId: receipt.id,
        branch: branchId,
        amount: 200,
        method: "CASH",
        reason: "Cold food",
      },
    });
    const refundId = requested.state.refunds[0]!.id;
    await run("approveRefund", { refundId }, approver);
    expect(await accountMinor("drawer-cash")).toBe(430_000);
    await expect(closeDay(drawerId)).rejects.toThrow(/approved but not paid out/);
    const paidOut = await run("payOutRefund", { refundId });
    expect(paidOut.state.refunds[0]).toMatchObject({ status: "COMPLETED" });
    expect(await accountMinor("drawer-cash")).toBe(410_000);
    expect(await accountMinor("refunds")).toBe(20_000);
    // Paying it out twice changes nothing.
    await run("payOutRefund", { refundId });
    expect(await accountMinor("refunds")).toBe(20_000);

    // 300.00 paid to a supplier from the till, then 1,000.00 to the safe.
    await run("recordDrawerCashMovement", {
      drawerSessionId: drawerId,
      type: "PAID_OUT",
      amountMinor: 30_000,
      reason: "Charcoal",
    });
    const dropped = await run("recordDrawerCashMovement", {
      drawerSessionId: drawerId,
      type: "CASH_DROP",
      amountMinor: 100_000,
      reason: "Safe drop",
    });
    // Float 5,000 + cash sales 4,300 - refund 200 - payout 300 - safe drop 1,000 = 7,800.
    expect(
      dropped.state.paymentOperations!.drawerSessions[0]!.currencyBalances["KES"]!
        .expectedCashMinor,
    ).toBe(780_000);

    // The count is 50.00 short; sale-4 stays unpaid and carries over.
    const closed = await closeDay(drawerId, 5_000);
    expect(closed.state.paymentOperations!.dayCloses[0]).toMatchObject({ status: "CLOSED" });

    const report = await statement();
    expect(report.trial.balanced).toBe(true);
    expect(report.balanceSheet.differenceMinor).toBe(0);
    expect(report.issues).toEqual([]);
    // Sales 4,900 - refund 200 = 4,700 income; payout 300 + shortage 50 = 350 expense.
    expect(report.incomeStatement).toMatchObject({
      incomeMinor: 470_000,
      expenseMinor: 35_000,
      netResultMinor: 435_000,
    });
    // Cash sales 4,300 - refund 200 - payout 300 - shortage 50.
    expect(await accountMinor("drawer-cash")).toBe(375_000);
    expect(await accountMinor("receivable")).toBe(60_000);

    // The closed day takes no more money; the next day collects sale-4.
    await expect(payCash("sale-4", 60_000)).rejects.toThrow();
    tradeOn("2026-11-03");
    const nextDrawer = await openDrawer(500_000);
    await payCash("sale-4", 60_000);
    await closeDay(nextDrawer);
    expect(await accountMinor("receivable")).toBe(0);
    expect(await accountMinor("drawer-cash")).toBe(435_000);
  });
});

describe("a full trading month", () => {
  afterEach(() => vi.useRealTimers());

  it("trades and closes thirty days and the month statement agrees with the days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let income = 0;
    let cash = 0;
    let expense = 0;
    for (let day = 1; day <= 30; day += 1) {
      tradeOn(`2026-11-${String(day).padStart(2, "0")}`);
      const sales = [120_000 + day * 1_000, 75_000, 40_500];
      await issue(...sales.map((amount, index) => invoice(`m${day}-${index}`, amount)));
      const drawerId = await openDrawer(200_000);
      for (const [index, amount] of sales.entries()) await payCash(`m${day}-${index}`, amount);
      income += sales.reduce((sum, amount) => sum + amount, 0);
      cash += sales.reduce((sum, amount) => sum + amount, 0);
      if (day % 7 === 0) {
        await run("recordDrawerCashMovement", {
          drawerSessionId: drawerId,
          type: "PETTY_CASH",
          amountMinor: 15_000,
          reason: "Cleaning supplies",
        });
        expense += 15_000;
        cash -= 15_000;
      }
      const short = day % 10 === 0 ? 2_000 : 0;
      await closeDay(drawerId, short);
      expense += short;
      cash -= short;
      const daily = await statement();
      expect(daily.trial.balanced).toBe(true);
    }
    const month = await statement("2026-11-01", "2026-11-30");
    expect(month.trial.balanced).toBe(true);
    expect(month.balanceSheet.differenceMinor).toBe(0);
    expect(month.issues).toEqual([]);
    expect(month.incomeStatement).toMatchObject({
      incomeMinor: income,
      expenseMinor: expense,
      netResultMinor: income - expense,
    });
    expect(await accountMinor("drawer-cash")).toBe(cash);
    expect(await accountMinor("receivable")).toBe(0);
    const state = await repo.loadState(tenantId);
    expect(state.paymentOperations!.dayCloses.filter((d) => d.status === "CLOSED")).toHaveLength(
      30,
    );
  }, 240_000);
});

describe("closing a month with payroll", () => {
  afterEach(() => vi.useRealTimers());

  it("books payroll and advances, closes the month, locks it and reopens it with a reason", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const exec = (sql: string, ...values: unknown[]) =>
      db
        .prepare(sql)
        .bind(...values)
        .run();
    // A cook on 30,000.00 a month, with the cash and clearing accounts Setup Centre maps.
    await exec(
      "INSERT INTO users (tenant_id,id,name,active,payload_json,created_at,updated_at) VALUES (?,?,'Amina Cook',1,'{}',?,?)",
      tenantId,
      "cook-1",
      "2026-10-01T00:00:00Z",
      "2026-10-01T00:00:00Z",
    );
    await exec(
      "INSERT INTO user_branches (tenant_id,user_id,branch_id) VALUES (?,?,?)",
      tenantId,
      "cook-1",
      branchId,
    );
    await exec(
      "INSERT INTO user_primary_branches (tenant_id,user_id,branch_id,assigned_at) VALUES (?,?,?,?)",
      tenantId,
      "cook-1",
      branchId,
      "2026-10-01T00:00:00Z",
    );
    tradeOn("2026-11-03");
    await run("setEmployeeNetPay", {
      employeeId: "cook-1",
      netMonthlyPay: 30_000,
      name: "Amina Cook",
      branchId,
      branch: branchId,
    });
    for (const date of ["2026-11-03", "2026-11-04"]) {
      tradeOn(date);
      await issue(invoice(`n-${date}`, 500_000));
      const drawer = await openDrawer(100_000);
      await payCash(`n-${date}`, 500_000);
      await closeDay(drawer);
    }
    const payroll = new PayrollLedgerService(db, actor);
    const months = new PeriodCloseService(db, actor);

    // A 5,000.00 cash advance on the 10th.
    tradeOn("2026-11-10");
    await payroll.advance(
      branchId,
      {
        userId: "cook-1",
        amountMinor: 500_000,
        source: "CASH",
        reference: "",
        reason: "School fees",
        requestKey: "advance-0001",
      },
      "corr-advance",
    );
    expect(await accountMinor("account-standard-1250")).toBe(500_000);

    // The month cannot close before it ends.
    tradeOn("2026-11-20");
    const early = await months.review(branchId, "2026-11");
    expect(early.checks.map((check) => check.code)).toContain("MONTH_NOT_ENDED");

    // On 1 December: payroll must be approved before the month closes.
    tradeOn("2026-12-01");
    const pending = await months.review(branchId, "2026-11");
    expect(pending.canClose).toBe(false);
    expect(pending.checks.map((check) => check.code)).toEqual(["PAYROLL_NOT_APPROVED"]);
    await expect(months.close(branchId, "2026-11", true)).rejects.toThrow(/payroll/i);

    const approved = await payroll.approve(branchId, "2026-11", "corr-payroll");
    expect(approved.run).toMatchObject({
      status: "APPROVED",
      grossMinor: 3_000_000,
      advancesMinor: 500_000,
      netMinor: 2_500_000,
    });
    // Approving twice books nothing more.
    await payroll.approve(branchId, "2026-11", "corr-payroll-2");
    expect(await accountMinor("account-standard-6400")).toBe(3_000_000);
    expect(await accountMinor("account-standard-1250")).toBe(0);
    expect(await accountMinor("account-standard-2200")).toBe(-2_500_000);

    const ready = await months.review(branchId, "2026-11");
    expect(ready.checks.filter((check) => check.blocking)).toEqual([]);
    expect(ready.checks.map((check) => check.code)).toContain("PAYROLL_NOT_PAID");
    const closed = await months.close(branchId, "2026-11", true);
    expect(closed.record).toMatchObject({ status: "CLOSED" });
    // Sales 10,000.00 less wages 30,000.00.
    expect(closed.record!.snapshot).toMatchObject({
      incomeMinor: 1_000_000,
      expenseMinor: 3_000_000,
      netResultMinor: -2_000_000,
      closedDays: 2,
    });

    // Nothing more can be booked into November, and its days stay closed.
    await expect(
      db.batch(
        postedJournalStatements(db, {
          tenantId,
          id: "late-entry",
          branchId,
          sourceType: "MANUAL",
          sourceId: "late",
          businessDate: "2026-11-15",
          description: "Late entry",
          correlationId: "late",
          currency: "KES",
          payload: {},
          stamp: new Date().toISOString(),
          lines: [
            { accountId: "drawer-cash", debitMinor: 100, creditMinor: 0 },
            { accountId: "revenue", debitMinor: 0, creditMinor: 100 },
          ],
        }),
      ),
    ).rejects.toThrow(/PERIOD_CLOSED/);
    const novemberDay = (await repo.loadState(tenantId)).paymentOperations!.dayCloses.find(
      (day) => day.businessDate === "2026-11-03",
    )!;
    await expect(
      run("reopenDay", { dayCloseId: novemberDay.id, reason: "Recount the drawer" }),
    ).rejects.toThrow();

    // Wages paid by M-Pesa in December clear what November owes.
    const paid = await payroll.pay(
      branchId,
      "2026-11",
      { source: "PAYMENT_CLEARING", reference: "SKL4XYZ" },
      "corr-pay",
    );
    expect(paid.run).toMatchObject({ status: "PAID", paymentReference: "SKL4XYZ" });
    expect(await accountMinor("account-standard-2200")).toBe(0);
    expect(await accountMinor("clearing")).toBe(-2_500_000);

    // Reopening needs a reason and lets November take entries again.
    await expect(months.reopen(branchId, "2026-11", "")).rejects.toThrow(/why/);
    const reopened = await months.reopen(branchId, "2026-11", "Supplier bill arrived late");
    expect(reopened.record).toMatchObject({
      status: "REOPENED",
      reopenReason: "Supplier bill arrived late",
    });
    expect(reopened.record!.history.map((row) => row.action)).toEqual(["CLOSED", "REOPENED"]);
  });
});
