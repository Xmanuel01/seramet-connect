import { stableId } from "@/onboarding/onboarding-service";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyTransactionState, type BillingRecord } from "@/lib/transaction-engine";
import type { ServerActor } from "@/lib/seramet-auth";
import { allPermissionCodes } from "@/platform/permissions";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import { createMigratedTestDatabase, type SqliteD1TestDatabase } from "./sqlite-test-adapter";
import { D1AuthoritativeTransactionRepository } from "./authoritative-transaction-repository";
import { createTransactionRepository } from "./create-transaction-repository";
import { PaymentOrchestrator } from "@/payments/payment-orchestrator";
import { businessDateForTimestamp } from "@/lib/business-date";
import { FinancialLedgerService } from "@/finance/financial-ledger-service";

let db: SqliteD1TestDatabase;
let repo: D1AuthoritativeTransactionRepository;
const tenantId = "ledger-disposable";
const branchId = "ledger-branch";
const actor: ServerActor = {
  id: "operator",
  name: "Disposable operator",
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
const mappings = {
  CUSTOMER_RECEIVABLE: ["receivable", "ASSET"],
  SALES_REVENUE: ["revenue", "INCOME"],
  TAX_PAYABLE: ["tax", "LIABILITY"],
  SERVICE_CHARGE: ["service", "INCOME"],
} as const;

function invoice(): BillingRecord {
  const stamp = new Date().toISOString();
  return {
    id: "invoice-1",
    tenantId,
    branchId,
    branch: branchId,
    orderIds: [],
    customer: "Walk-in",
    status: "OPEN",
    paymentStatus: "UNPAID",
    issuedAt: stamp,
    dueAt: stamp,
    businessDate: businessDateForTimestamp(stamp, "Africa/Nairobi", 240),
    lines: [],
    subtotal: 110,
    tax: 14,
    total: 124,
    paid: 0,
    financialComponents: {
      version: 1,
      currency: "KES",
      grossSalesMinor: 10000,
      discountsMinor: 0,
      netSalesMinor: 10000,
      serviceChargeMinor: 1000,
      taxMinor: 1400,
      totalMinor: 12400,
    },
  };
}

beforeEach(async () => {
  db = createMigratedTestDatabase();
  const stamp = new Date().toISOString();
  await db
    .prepare(
      "INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
    )
    .bind(tenantId, tenantId, tenantId, tenantId, stamp, stamp)
    .run();
  await db
    .prepare(
      "INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,?,?,?,'Africa/Nairobi',240,1,'{}')",
    )
    .bind(tenantId, branchId, branchId, branchId)
    .run();
  await db
    .prepare(
      "INSERT INTO users (tenant_id,id,name,active,payload_json,created_at,updated_at) VALUES (?,?,'Operator',1,'{}',?,?)",
    )
    .bind(tenantId, actor.id, stamp, stamp)
    .run();
  for (const [key, [id, type]] of Object.entries(mappings)) {
    await db
      .prepare(
        "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json) VALUES (?,?,?,?,?,'KES',1,'{}')",
      )
      .bind(tenantId, id, id, id, type)
      .run();
    await db
      .prepare(
        "INSERT INTO setup_account_mappings (tenant_id,id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at) VALUES (?,?,'TENANT',?,'REQUIRED',?,'CONFIGURED','APPROVED',?,?)",
      )
      .bind(tenantId, key, key, id, actor.id, stamp)
      .run();
  }
  await db
    .prepare(
      "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json) VALUES (?,'cash','cash','Cash','CASH','KES',1,'{}')",
    )
    .bind(tenantId)
    .run();
  await db
    .prepare(
      "INSERT INTO payment_methods (tenant_id,id,code,category,receivable_account_id,cash_account_id,settlement_account_id,active,payload_json) VALUES (?,'cash-method','CASH','CASH','receivable','cash','cash',1,'{}')",
    )
    .bind(tenantId)
    .run();
  await hydrateSeededTenantsForTests(db, {});
  repo = new D1AuthoritativeTransactionRepository(db, { requireInvoiceLedger: true });
});

afterEach(() => {
  db.close();
  setConfigurationRepositoryForTests();
});

async function issued() {
  const state = createEmptyTransactionState(tenantId);
  state.bills.push(invoice());
  await repo.saveState(state, actor, "Issue disposable invoice");
  return repo.loadState(tenantId);
}
async function movements() {
  return (
    await db
      .prepare(
        "SELECT account_id,SUM(debit_minor)-SUM(credit_minor) AS balance FROM journal_lines WHERE tenant_id=? GROUP BY account_id ORDER BY account_id",
      )
      .bind(tenantId)
      .all<{ account_id: string; balance: number }>()
  ).results;
}

describe("authoritative invoice recognition", () => {
  it.each(["RIDER", "BUSINESS"] as const)(
    "posts %s delivery fees separately from food revenue, once",
    async (beneficiary) => {
      const key = beneficiary === "RIDER" ? "DELIVERY_PAYABLE" : "DELIVERY_FEES";
      const type = beneficiary === "RIDER" ? "LIABILITY" : "INCOME";
      await db
        .prepare(
          "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json) VALUES (?,'delivery','delivery','Delivery',?,'KES',1,'{}')",
        )
        .bind(tenantId, type)
        .run();
      await db
        .prepare(
          "INSERT INTO setup_account_mappings (tenant_id,id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at) VALUES (?,?,'TENANT',?,'REQUIRED','delivery','CONFIGURED','APPROVED',?,?)",
        )
        .bind(tenantId, key, key, actor.id, new Date().toISOString())
        .run();
      const bill = invoice();
      bill.subtotal += 150;
      bill.total += 150;
      Object.assign(bill.financialComponents!, {
        deliveryChargeMinor: 15000,
        deliveryPayableMinor: beneficiary === "RIDER" ? 15000 : 0,
        totalMinor: 27400,
      });
      const state = createEmptyTransactionState(tenantId);
      state.bills.push(bill);
      await repo.saveState(state, actor, "Invoice disposable delivery fee");
      await repo.saveState(await repo.loadState(tenantId), actor, "Retry disposable delivery fee");
      expect(await movements()).toEqual([
        { account_id: "delivery", balance: -15000 },
        { account_id: "receivable", balance: 27400 },
        { account_id: "revenue", balance: -10000 },
        { account_id: "service", balance: -1000 },
        { account_id: "tax", balance: -1400 },
      ]);
    },
  );

  const riderFeeBill = (id = "invoice-1") => {
    const bill = { ...invoice(), id };
    bill.subtotal += 150;
    bill.total += 150;
    Object.assign(bill.financialComponents!, {
      deliveryChargeMinor: 15000,
      deliveryPayableMinor: 15000,
      totalMinor: 27400,
    });
    return bill;
  };
  const riderMappings = async () =>
    (
      await db
        .prepare(
          `SELECT m.id AS mapping,m.finance_signoff_status AS signoff,m.signed_off_by,a.code,a.name,a.account_type
           FROM setup_account_mappings m JOIN accounts a ON a.tenant_id=m.tenant_id AND a.id=m.account_id
           WHERE m.tenant_id=? AND m.mapping_key='DELIVERY_PAYABLE'`,
        )
        .bind(tenantId)
        .all()
    ).results;

  it("adds the standard rider account once for a restaurant set up before it existed", async () => {
    const state = createEmptyTransactionState(tenantId);
    state.bills.push(riderFeeBill(), riderFeeBill("invoice-2"));
    await repo.saveState(state, actor, "First rider fees");
    const later = await repo.loadState(tenantId);
    later.bills.push(riderFeeBill("invoice-3"));
    await repo.saveState(later, actor, "Next rider fee");
    expect(await riderMappings()).toEqual([
      {
        mapping: stableId("account-map", "tenant:DELIVERY_PAYABLE"),
        signoff: "APPROVED",
        signed_off_by: actor.id,
        code: "2300",
        name: "Rider delivery payable",
        account_type: "LIABILITY",
      },
    ]);
    expect(await movements()).toEqual([
      { account_id: "account-standard-2300", balance: -45000 },
      { account_id: "receivable", balance: 82200 },
      { account_id: "revenue", balance: -30000 },
      { account_id: "service", balance: -3000 },
      { account_id: "tax", balance: -4200 },
    ]);
  });

  it("keeps another branch's own rider account in the save that creates the standard one", async () => {
    const stamp = new Date().toISOString();
    await db
      .prepare(
        "INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,'other','other','Other','Africa/Nairobi',240,1,'{}')",
      )
      .bind(tenantId)
      .run();
    await db
      .prepare(
        "INSERT INTO accounts (tenant_id,id,branch_id,code,name,account_type,currency,active,payload_json) VALUES (?,'other-rider','other','R2','Other riders','LIABILITY','KES',1,'{}')",
      )
      .bind(tenantId)
      .run();
    await db
      .prepare(
        "INSERT INTO setup_account_mappings (tenant_id,id,branch_id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at) VALUES (?,'other-rider','other','BRANCH:other','DELIVERY_PAYABLE','REQUIRED','other-rider','CONFIGURED','APPROVED',?,?)",
      )
      .bind(tenantId, actor.id, stamp)
      .run();
    const state = createEmptyTransactionState(tenantId);
    state.bills.push(riderFeeBill(), {
      ...riderFeeBill("invoice-2"),
      branchId: "other",
      branch: "other",
    });
    await repo.saveState(state, actor, "Rider fees in two branches");
    expect(await movements()).toEqual(
      expect.arrayContaining([
        { account_id: "account-standard-2300", balance: -15000 },
        { account_id: "other-rider", balance: -15000 },
      ]),
    );
  });

  it("leaves an account already using code 2300 for something else alone", async () => {
    await db
      .prepare(
        "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json) VALUES (?,'loan','2300','Bank loan','EQUITY','KES',1,'{}')",
      )
      .bind(tenantId)
      .run();
    const state = createEmptyTransactionState(tenantId);
    state.bills.push(riderFeeBill());
    await repo.saveState(state, actor, "Rider fee beside a used code");
    expect(await riderMappings()).toMatchObject([{ code: "2300-STD" }]);
  });

  it.each(["PENDING", "REJECTED"])(
    "does not post a rider fee past a %s payable mapping",
    async (signoff) => {
      await db
        .prepare(
          "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json) VALUES (?,'rider','rider','Rider','LIABILITY','KES',1,'{}')",
        )
        .bind(tenantId)
        .run();
      await db
        .prepare(
          "INSERT INTO setup_account_mappings (tenant_id,id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at) VALUES (?,'rider','TENANT','DELIVERY_PAYABLE','REQUIRED','rider','CONFIGURED',?,?,?)",
        )
        .bind(tenantId, signoff, actor.id, new Date().toISOString())
        .run();
      const state = createEmptyTransactionState(tenantId);
      state.bills.push(riderFeeBill());
      await expect(repo.saveState(state, actor, "Unapproved rider fee")).rejects.toThrow(
        /no approved rider delivery payable account/,
      );
      expect(await movements()).toEqual([]);
      expect((await repo.loadState(tenantId)).bills).toHaveLength(0);
    },
  );

  it("posts exact net sales, service and tax against receivables in the invoice transaction", async () => {
    await issued();
    expect(await movements()).toEqual([
      { account_id: "receivable", balance: 12400 },
      { account_id: "revenue", balance: -10000 },
      { account_id: "service", balance: -1000 },
      { account_id: "tax", balance: -1400 },
    ]);
    expect(
      await db
        .prepare("SELECT source_type,source_id,status FROM journal_entries WHERE tenant_id=?")
        .bind(tenantId)
        .first(),
    ).toEqual({ source_type: "POS_INVOICE", source_id: "invoice-1", status: "POSTED" });
  });

  it("stores the invoice's lines with each line's share of tax", async () => {
    const state = createEmptyTransactionState(tenantId);
    state.bills.push({
      ...invoice(),
      orderIds: ["order-1"],
      lines: [
        {
          id: "l1",
          productId: "menu-chapati",
          name: "Chapati",
          category: "Sides",
          quantity: 2,
          unitPrice: 30,
        },
        {
          id: "l2",
          productId: "menu-tea",
          name: "Tea",
          category: "Drinks",
          quantity: 1,
          unitPrice: 40,
        },
      ],
    });
    await repo.saveState(state, actor, "Issue invoice with lines");
    const lines = await db
      .prepare(
        `SELECT id,order_id,description,quantity_minor,amount_minor,tax_minor,payload_json
         FROM invoice_lines WHERE tenant_id=? AND invoice_id=? ORDER BY id`,
      )
      .bind(tenantId, "invoice-1")
      .all<{
        id: string;
        order_id: string;
        description: string;
        quantity_minor: number;
        amount_minor: number;
        tax_minor: number;
        payload_json: string;
      }>();
    const rows = lines.results ?? [];
    expect(rows.map((row) => [row.id, row.order_id, row.description])).toEqual([
      ["invoice-1:l1", "order-1", "Chapati"],
      ["invoice-1:l2", "order-1", "Tea"],
    ]);
    expect(rows[0]!.quantity_minor).toBe(2_000_000);
    // Net sales 10,000 and tax 1,400 split across the lines exactly.
    expect(rows.reduce((sum, row) => sum + row.amount_minor - row.tax_minor, 0)).toBe(10000);
    expect(rows.reduce((sum, row) => sum + row.tax_minor, 0)).toBe(1400);
    expect(JSON.parse(rows[1]!.payload_json)).toMatchObject({ productId: "menu-tea" });
  });

  it("collects disposable cash through the existing orchestrator without recognizing revenue twice", async () => {
    let state = await issued();
    const orchestrator = new PaymentOrchestrator();
    state = orchestrator.openDrawer(state, {
      tenantId,
      branchId,
      employeeId: actor.id,
      openingFloatMinor: 0,
      currency: "KES",
      actor: actor.name,
    });
    await repo.saveState(state, actor, "Open disposable drawer");
    state = orchestrator.recordCash(state, {
      tenantId,
      branchId,
      drawerSessionId: state.paymentOperations!.drawerSessions[0]!.id,
      paymentMethodId: "cash-method",
      invoiceId: "invoice-1",
      amountMinor: 12400,
      cashTenderedMinor: 12400,
      currency: "KES",
      actor: actor.name,
    });
    await repo.saveState(state, actor, "Collect disposable cash");
    expect(await movements()).toEqual([
      { account_id: "cash", balance: 12400 },
      { account_id: "receivable", balance: 0 },
      { account_id: "revenue", balance: -10000 },
      { account_id: "service", balance: -1000 },
      { account_id: "tax", balance: -1400 },
    ]);
    const date = invoice().businessDate!;
    const statement = await new FinancialLedgerService(db, actor).statement({
      branchId,
      from: date,
      to: date,
    });
    expect(JSON.stringify(statement)).not.toContain("SETTLED_SALES_NOT_IN_GL");
    await repo.saveState(state, actor, "Repeated state causes no duplicate journal");
    expect(
      await db
        .prepare(
          "SELECT COUNT(*) AS count FROM journal_entries WHERE tenant_id=? AND source_type='POS_INVOICE'",
        )
        .bind(tenantId)
        .first("count"),
    ).toBe(1);
  });

  it("settles with onboarding-created methods that carry no accounts of their own", async () => {
    const stamp = new Date().toISOString();
    for (const [key, id, type] of [
      ["CASH", "drawer-cash", "CASH"],
      ["PAYMENT_CLEARING", "clearing", "ASSET"],
    ] as const) {
      await db
        .prepare(
          "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json) VALUES (?,?,?,?,?,'KES',1,'{}')",
        )
        .bind(tenantId, id, id, id, type)
        .run();
      await db
        .prepare(
          "INSERT INTO setup_account_mappings (tenant_id,id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at) VALUES (?,?,'TENANT',?,'REQUIRED',?,'CONFIGURED','APPROVED',?,?)",
        )
        .bind(tenantId, key, key, id, actor.id, stamp)
        .run();
    }
    // Exactly what onboarding and Settings create: code, category and display name only.
    for (const [id, code, category] of [
      ["onboarded-cash", "HOUSE_CASH", "CASH"],
      ["onboarded-mpesa", "MPESA", "DIGITAL_WALLET"],
    ] as const) {
      await db
        .prepare(
          "INSERT INTO payment_methods (tenant_id,id,code,category,active,payload_json) VALUES (?,?,?,?,1,?)",
        )
        .bind(
          tenantId,
          id,
          code,
          category,
          JSON.stringify({
            id,
            tenantId,
            code,
            category,
            displayName: code,
            enabled: true,
            metadata: {},
          }),
        )
        .run();
    }
    const configuration = await hydrateSeededTenantsForTests(db, {});
    const methods = configuration.listPaymentMethods(tenantId, false);
    expect(methods.find((row) => row.id === "onboarded-mpesa")).toMatchObject({
      receivableAccountId: "receivable",
      settlementAccountId: "clearing",
    });
    expect(methods.find((row) => row.id === "onboarded-cash")).toMatchObject({
      receivableAccountId: "receivable",
      settlementAccountId: "drawer-cash",
    });

    let state = await issued();
    const orchestrator = new PaymentOrchestrator();
    state = orchestrator.openDrawer(state, {
      tenantId,
      branchId,
      employeeId: actor.id,
      openingFloatMinor: 0,
      currency: "KES",
      actor: actor.name,
    });
    await repo.saveState(state, actor, "Open disposable drawer");
    state = orchestrator.recordCash(state, {
      tenantId,
      branchId,
      drawerSessionId: state.paymentOperations!.drawerSessions[0]!.id,
      paymentMethodId: "onboarded-cash",
      invoiceId: "invoice-1",
      amountMinor: 12400,
      cashTenderedMinor: 15000,
      currency: "KES",
      actor: actor.name,
    });
    await repo.saveState(state, actor, "Collect cash with an onboarding-created method");
    expect((await movements())!.find((row) => row.account_id === "receivable")?.balance).toBe(0);
  });

  it.each(["SPLIT", "MERGED", "VOID"] as const)(
    "reverses an unpaid %s invoice exactly once",
    async (status) => {
      const state = await issued();
      state.bills[0]!.status = status;
      await repo.saveState(state, actor, "Reverse unpaid invoice");
      await repo.saveState(state, actor, "Repeat reversal");
      expect((await movements())!.every((row) => row.balance === 0)).toBe(true);
      expect(
        await db
          .prepare(
            "SELECT COUNT(*) AS count FROM journal_entries WHERE source_type='POS_INVOICE_REVERSAL'",
          )
          .first("count"),
      ).toBe(1);
      state.bills[0]!.status = "OPEN";
      await expect(repo.saveState(state, actor, "Invalid resurrection")).rejects.toThrow(
        /cannot be reopened/,
      );
    },
  );

  it("does not rewrite posted amounts or manufacture missing historical components", async () => {
    const state = await issued();
    state.bills[0]!.financialComponents = undefined;
    const before = await movements();
    await expect(repo.saveState(state, actor, "Missing components")).rejects.toThrow(
      /components are required/,
    );
    expect(await movements()).toEqual(before);
    state.bills[0] = invoice();
    state.bills[0]!.total = 125;
    state.bills[0]!.subtotal = 111;
    state.bills[0]!.financialComponents!.totalMinor = 12500;
    state.bills[0]!.financialComponents!.netSalesMinor = 10100;
    state.bills[0]!.financialComponents!.grossSalesMinor = 10100;
    await expect(repo.saveState(state, actor, "Rewrite posted invoice")).rejects.toThrow(
      /Posted invoice amounts cannot change/,
    );
    expect(await movements()).toEqual(before);
  });

  it("requires actual posted journal evidence, not only a persisted posting flag", async () => {
    const state = createEmptyTransactionState(tenantId);
    state.bills.push({ ...invoice(), status: "DRAFT_BILL" });
    await repo.saveState(state, actor, "Create disposable draft");
    const row = await db
      .prepare("SELECT payload_json FROM invoices WHERE tenant_id=? AND id=?")
      .bind(tenantId, "invoice-1")
      .first<{ payload_json: string }>();
    const payload = JSON.parse(row!.payload_json);
    payload.invoiceLedger.posted = true;
    await db
      .prepare("UPDATE invoices SET payload_json=? WHERE tenant_id=? AND id=?")
      .bind(JSON.stringify(payload), tenantId, "invoice-1")
      .run();
    state.bills[0]!.status = "OPEN";
    await expect(
      repo.saveState(state, actor, "Cannot trust incomplete posting evidence"),
    ).rejects.toThrow(/Persisted invoice posting is missing/);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM journal_entries").first("count")).toBe(
      0,
    );
  });

  it.each(["withdraws approval", "disables account", "adds pending branch override"])(
    "rolls back issuance when finance %s after validation but before commit",
    async (action) => {
      const batch = db.batch.bind(db);
      vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
        if (action === "withdraws approval")
          await db
            .prepare(
              "UPDATE setup_account_mappings SET finance_signoff_status='REJECTED' WHERE tenant_id=? AND mapping_key='SALES_REVENUE'",
            )
            .bind(tenantId)
            .run();
        if (action === "disables account")
          await db
            .prepare("UPDATE accounts SET active=0 WHERE tenant_id=? AND id='revenue'")
            .bind(tenantId)
            .run();
        if (action === "adds pending branch override")
          await db
            .prepare(
              "INSERT INTO setup_account_mappings (tenant_id,id,branch_id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at) VALUES (?,'racing-override',?,?,'SALES_REVENUE','REQUIRED','revenue','CONFIGURED','PENDING',?,?)",
            )
            .bind(tenantId, branchId, `BRANCH:${branchId}`, actor.id, new Date().toISOString())
            .run();
        return batch(statements);
      });
      const state = createEmptyTransactionState(tenantId);
      state.bills.push(invoice());
      await expect(
        repo.saveState(state, actor, "Approval revoked at commit boundary"),
      ).rejects.toThrow();
      expect(await db.prepare("SELECT COUNT(*) AS count FROM invoices").first("count")).toBe(0);
      expect(await db.prepare("SELECT COUNT(*) AS count FROM journal_entries").first("count")).toBe(
        0,
      );
      expect(await repo.revision(tenantId)).toBe(0);
    },
  );

  it("cannot reuse an orphan draft journal when posting approval is withdrawn", async () => {
    const bill = invoice();
    await db
      .prepare(
        "INSERT INTO journal_entries (tenant_id,id,branch_id,source_type,source_id,business_date,status,description,correlation_id,payload_json,created_at) VALUES (?,'POS_INVOICE:invoice-1',?,'POS_INVOICE','invoice-1',?,'DRAFT','Disposable orphan','fixture','{}',?)",
      )
      .bind(tenantId, branchId, bill.businessDate!, bill.issuedAt)
      .run();
    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
      await db
        .prepare(
          "UPDATE setup_account_mappings SET finance_signoff_status='REJECTED' WHERE tenant_id=? AND mapping_key='SALES_REVENUE'",
        )
        .bind(tenantId)
        .run();
      return batch(statements);
    });
    const state = createEmptyTransactionState(tenantId);
    state.bills.push(bill);
    await expect(
      repo.saveState(state, actor, "Do not trust orphan posting state"),
    ).rejects.toThrow();
    expect(await db.prepare("SELECT COUNT(*) AS count FROM invoices").first("count")).toBe(0);
    expect(
      await db
        .prepare("SELECT status FROM journal_entries WHERE id='POS_INVOICE:invoice-1'")
        .first("status"),
    ).toBe("DRAFT");
    expect(await db.prepare("SELECT COUNT(*) AS count FROM journal_lines").first("count")).toBe(0);
    expect(await repo.revision(tenantId)).toBe(0);
  });

  it.each(["PENDING", "REJECTED"])(
    "requires approved mappings, not %s signoff",
    async (signoff) => {
      await db
        .prepare(
          "UPDATE setup_account_mappings SET finance_signoff_status=? WHERE mapping_key='SALES_REVENUE'",
        )
        .bind(signoff)
        .run();
      await expect(issued()).rejects.toThrow(/no approved sales income account/);
      expect(await db.prepare("SELECT COUNT(*) AS count FROM invoices").first("count")).toBe(0);
      expect(
        await db.prepare("SELECT COUNT(*) AS count FROM mutation_commits").first("count"),
      ).toBe(0);
    },
  );

  it.each(["inactive", "currency", "classification"])(
    "rejects an invalid %s revenue account",
    async (fault) => {
      if (fault === "inactive")
        await db.prepare("UPDATE accounts SET active=0 WHERE id='revenue'").run();
      if (fault === "currency")
        await db.prepare("UPDATE accounts SET currency='USD' WHERE id='revenue'").run();
      if (fault === "classification")
        await db.prepare("UPDATE accounts SET account_type='ASSET' WHERE id='revenue'").run();
      await expect(issued()).rejects.toThrow(/no approved sales income account/);
      expect(await db.prepare("SELECT COUNT(*) AS count FROM journal_entries").first("count")).toBe(
        0,
      );
    },
  );

  it("revalidates account approval when an unposted draft becomes an invoice", async () => {
    const state = createEmptyTransactionState(tenantId);
    state.bills.push({ ...invoice(), status: "DRAFT_BILL" });
    await repo.saveState(state, actor, "Unposted invoice draft");
    expect(await db.prepare("SELECT COUNT(*) AS count FROM journal_entries").first("count")).toBe(
      0,
    );
    await db
      .prepare(
        "UPDATE setup_account_mappings SET finance_signoff_status='REJECTED' WHERE mapping_key='SALES_REVENUE'",
      )
      .run();
    state.bills[0]!.status = "OPEN";
    await expect(
      repo.saveState(state, actor, "Approval withdrawn before issuance"),
    ).rejects.toThrow(/no approved sales income account/);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM journal_entries").first("count")).toBe(
      0,
    );
  });

  it("does not use another branch's account or fall back past a pending branch override", async () => {
    await db
      .prepare(
        "INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,'other','other','Other','Africa/Nairobi',240,1,'{}')",
      )
      .bind(tenantId)
      .run();
    await db.prepare("UPDATE accounts SET branch_id='other' WHERE id='revenue'").run();
    await expect(issued()).rejects.toThrow(/no approved sales income account/);
    await db.prepare("UPDATE accounts SET branch_id=NULL WHERE id='revenue'").run();
    await db
      .prepare(
        "INSERT INTO setup_account_mappings (tenant_id,id,branch_id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at) VALUES (?,'override',?,?,'SALES_REVENUE','REQUIRED','revenue','CONFIGURED','PENDING',?,?)",
      )
      .bind(tenantId, branchId, `BRANCH:${branchId}`, actor.id, new Date().toISOString())
      .run();
    await expect(issued()).rejects.toThrow(/no approved sales income account/);
  });

  it("keeps house-account credit control without a second revenue posting", async () => {
    const state = new PaymentOrchestrator().chargeHouseAccount(await issued(), {
      paymentMethodId: "credit-terms",
      tenantId,
      branchId,
      customerId: "disposable-customer",
      invoiceId: "invoice-1",
      amountMinor: 12400,
      currency: "KES",
      receivableAccountId: "receivable",
      revenueAccountId: "revenue",
      actor: actor.name,
    });
    await repo.saveState(state, actor, "Place invoice on authorized house account");
    expect(
      (await repo.loadState(tenantId)).paymentOperations!.customerAccountEntries[0]
        ?.paymentMethodId,
    ).toBe("credit-terms");
    expect(state.paymentOperations!.customerAccounts[0]!.balanceMinor).toBe(12400);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM journal_entries").first("count")).toBe(
      1,
    );
    expect((await movements())!.find((row) => row.account_id === "revenue")!.balance).toBe(-10000);
  });

  it("rolls back invoice, journal and revision together when final posting fails", async () => {
    db.sqlite.exec(
      "CREATE TRIGGER disposable_reject_post BEFORE UPDATE OF status ON journal_entries WHEN NEW.source_type='POS_INVOICE' BEGIN SELECT RAISE(ABORT,'Disposable posting failure'); END;",
    );
    await expect(issued()).rejects.toThrow(/Disposable posting failure/);
    for (const table of [
      "invoices",
      "journal_entries",
      "journal_lines",
      "mutation_commits",
      "authoritative_records",
    ])
      expect(await db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first("count")).toBe(0);
  });

  it("serializes concurrent invoice issuance without duplicate revenue", async () => {
    const state = createEmptyTransactionState(tenantId);
    state.bills.push(invoice());
    const results = await Promise.allSettled([
      repo.saveState(state, actor, "Concurrent terminal one"),
      repo.saveState(state, actor, "Concurrent terminal two"),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM journal_entries").first("count")).toBe(
      1,
    );
    expect(await db.prepare("SELECT COUNT(*) AS count FROM invoices").first("count")).toBe(1);
  });

  it("rejects even a new invoice in an already closed business period", async () => {
    const bill = invoice();
    const stamp = new Date().toISOString();
    await db
      .prepare(
        "INSERT INTO day_closes (tenant_id,id,branch_id,business_date,status,version,payload_json,created_at,updated_at) VALUES (?,'closed',?,?,'CLOSED',1,'{}',?,?)",
      )
      .bind(tenantId, branchId, bill.businessDate, stamp, stamp)
      .run();
    await expect(issued()).rejects.toThrow(/closed business period/);
    expect(await db.prepare("SELECT COUNT(*) AS count FROM invoices").first("count")).toBe(0);
  });

  it.each(["production", "staging"])(
    "enforces posting on the real %s repository factory",
    async (environment) => {
      await db.prepare("DELETE FROM setup_account_mappings").run();
      const state = createEmptyTransactionState(tenantId);
      state.bills.push(invoice());
      await expect(
        createTransactionRepository(db, { SERAMET_ENVIRONMENT: environment }).saveState(
          state,
          actor,
          "Missing financial setup",
        ),
      ).rejects.toThrow(/no approved customer receivables account/);
    },
  );
});

describe("order station status", () => {
  it("saves each station's part of an order for kitchen analytics", async () => {
    for (const code of ["KITCHEN", "BAR"])
      await db
        .prepare(
          "INSERT INTO stations (tenant_id,id,branch_id,code,name,station_type,active,payload_json) VALUES (?,?,?,?,?,?,1,'{}')",
        )
        .bind(tenantId, `station-${code}`, branchId, code, code === "BAR" ? "Bar" : "Kitchen", code)
        .run();
    const stamp = new Date().toISOString();
    const line = (id: string, station: string, extra: Record<string, unknown> = {}) => ({
      id,
      name: id,
      category: "Food",
      quantity: 1,
      unitPrice: 10,
      productionStation: station,
      sentAt: "2026-12-15T10:00:00.000Z",
      ...extra,
    });
    const state = createEmptyTransactionState(tenantId);
    state.orders.push({
      id: "order-1",
      tenantId,
      branchId,
      branch: branchId,
      customer: "Walk-in",
      channel: "Dine-in",
      cashier: "Operator",
      status: "IN_PROGRESS",
      paymentStatus: "UNPAID",
      createdAt: stamp,
      updatedAt: stamp,
      lines: [
        line("burger", "KITCHEN", {
          productionStatus: "READY",
          productionStartedAt: "2026-12-15T10:02:00.000Z",
          productionReadyAt: "2026-12-15T10:12:00.000Z",
        }),
        line("juice", "bar"),
        line("water", "NONE"),
        line("cake", "PASTRY"),
      ],
      subtotal: 40,
      tax: 0,
      total: 40,
    });
    await repo.saveState(state, actor, "Send order to stations");
    const rows = async () => {
      const result = await db
        .prepare(
          "SELECT station_id,status,payload_json FROM order_station_status WHERE tenant_id=? AND order_id='order-1' ORDER BY station_id",
        )
        .bind(tenantId)
        .all<{ station_id: string; status: string; payload_json: string }>();
      return (result.results ?? []).map((row) => ({
        ...row,
        payload_json: JSON.parse(row.payload_json),
      }));
    };
    expect(await rows()).toEqual([
      {
        station_id: "station-BAR",
        status: "NEW",
        payload_json: { stationCode: "BAR", lineCount: 1, queuedAt: "2026-12-15T10:00:00.000Z" },
      },
      {
        station_id: "station-KITCHEN",
        status: "READY",
        payload_json: {
          stationCode: "KITCHEN",
          lineCount: 1,
          queuedAt: "2026-12-15T10:00:00.000Z",
          startedAt: "2026-12-15T10:02:00.000Z",
          readyAt: "2026-12-15T10:12:00.000Z",
        },
      },
    ]);

    const next = await repo.loadState(tenantId);
    const bar = next.orders[0]!.lines.find((item) => item.id === "juice")!;
    bar.productionStatus = "CANCELLED";
    await repo.saveState(next, actor, "Cancel the juice");
    expect((await rows()).map((row) => [row.station_id, row.status])).toEqual([
      ["station-BAR", "CANCELLED"],
      ["station-KITCHEN", "READY"],
    ]);
  });
});
