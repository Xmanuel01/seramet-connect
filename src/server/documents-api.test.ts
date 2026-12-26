import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DocumentListService } from "@/server/documents-api";
import { invoiceBalanceFromState, summarizeInvoiceBalances } from "@/lib/invoice-overview";
import { invoiceCollectionStatus } from "@/lib/invoice-settlement-display";
import type {
  BillingRecord,
  MarketplaceReceivable,
  TransactionState,
} from "@/lib/transaction-engine";
import type { CustodyObligation } from "@/payments/types";
import type { ServerActor } from "@/lib/seramet-auth";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";

const tenant = "docs-tenant";
const other = "docs-other";
const stamp = "2026-11-02T10:00:00.000Z";

function actor(branchId = "westlands", permissionList: string[] = allPermissionCodes): ServerActor {
  return {
    id: "docs-actor",
    name: "Test cashier",
    tenantId: tenant,
    roleIds: ["role"],
    permissions: [...permissionList],
    assignedBranchIds: [branchId],
    assignedBranches: [{ id: branchId, name: branchId }],
    branchScope: { type: "BRANCH", branchId },
    branchId,
    branch: branchId,
    role: "Cashier",
  };
}

function seed(db: SqliteD1TestDatabase) {
  const sql = db.sqlite;
  for (const id of [tenant, other])
    sql
      .prepare(
        "INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?, 'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
      )
      .run(id, id, id, id, stamp, stamp);
  for (const [t, branch] of [
    [tenant, "westlands"],
    [tenant, "ngong"],
    [other, "elsewhere"],
  ])
    sql
      .prepare(
        "INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,?,?,?, 'Africa/Nairobi',240,1,'{}')",
      )
      .run(t, branch, branch, branch);
  const invoice = (
    t: string,
    id: string,
    branch: string,
    date: string,
    status: string,
    total: number,
    paid: number,
  ) =>
    sql
      .prepare(
        "INSERT INTO invoices (tenant_id,id,branch_id,invoice_number,status,business_date,currency,total_minor,paid_minor,version,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?, 'KES',?,?,1,?,?,?)",
      )
      .run(
        t,
        id,
        branch,
        id,
        status,
        date,
        total,
        paid,
        JSON.stringify({ id, status }),
        stamp,
        stamp,
      );
  invoice(tenant, "INV-1", "westlands", "2026-11-02", "PAID", 1000, 1000);
  invoice(tenant, "INV-2", "westlands", "2026-11-02", "OPEN", 1000, 0);
  invoice(tenant, "INV-3", "westlands", "2026-11-02", "OPEN", 1000, 400);
  invoice(tenant, "INV-4", "westlands", "2026-10-15", "PAID", 500, 500);
  invoice(tenant, "INV-5", "westlands", "2026-11-02", "SPLIT", 2000, 0);
  invoice(tenant, "INV-6", "ngong", "2026-11-02", "PAID", 700, 700);
  invoice(other, "INV-X", "elsewhere", "2026-11-02", "PAID", 900, 900);
  for (const [id, invoiceId, date] of [
    ["RCP-1", "INV-1", "2026-11-02"],
    ["RCP-4", "INV-4", "2026-10-15"],
  ])
    sql
      .prepare(
        "INSERT INTO receipts (tenant_id,id,branch_id,receipt_number,invoice_id,payment_transaction_id,business_date,original,reprint_count,payload_json,created_at) VALUES (?,?,?,?,?,NULL,?,1,0,?,?)",
      )
      .run(tenant, id, "westlands", id, invoiceId, date, JSON.stringify({ id, invoiceId }), stamp);
}

describe("invoice and receipt lists by date", () => {
  let db: SqliteD1TestDatabase;
  beforeEach(() => {
    db = createMigratedTestDatabase();
    seed(db);
  });
  afterEach(() => db.close());

  const today = { from: "2026-11-02", to: "2026-11-02" };

  it("returns only the branch and dates asked for, newest first, without merged or split bills", async () => {
    const page = await new DocumentListService(db, actor()).invoices(today);
    // Same date and time, so the newest id comes first.
    expect(page.rows.map((row) => row.id)).toEqual(["INV-3", "INV-2", "INV-1"]);
    // Older payloads without a business date carry the day they were filed under.
    expect(page.rows.every((row) => row.businessDate === "2026-11-02")).toBe(true);
    expect(page.hasMore).toBe(false);
    const month = await new DocumentListService(db, actor()).invoices({
      from: "2026-10-01",
      to: "2026-11-02",
    });
    expect(month.rows.map((row) => row.id)).toContain("INV-4");
  });

  it("filters by payment state the way the Invoices page does", async () => {
    const service = new DocumentListService(db, actor());
    const ids = async (status: "unpaid" | "paid" | "pending") =>
      (await service.invoices({ ...today, status })).rows.map((row) => row.id).sort();
    expect(await ids("paid")).toEqual(["INV-1"]);
    expect(await ids("unpaid")).toEqual(["INV-2", "INV-3"]);
    expect(await ids("pending")).toEqual([]);
  });

  it("groups marketplace credit under Paid only when customer collection is clear, before paginating", async () => {
    const complete = { amountDueMinor: 600, collectedMinor: 600, status: "REMITTED" };
    const due = { amountDueMinor: 600, collectedMinor: 0, status: "AWAITING_COLLECTION" };
    const partial = { amountDueMinor: 600, collectedMinor: 200, status: "PARTIALLY_COLLECTED" };
    const cases = [
      { id: "APP-PREPAID", credit: 10, expected: "paid" },
      { id: "APP-MIXED", credit: 4, custody: due, expected: "unpaid" },
      { id: "APP-PARTIAL", credit: 4, custody: partial, expected: "unpaid" },
      { id: "APP-COLLECTED", credit: 4, custody: complete, expected: "paid" },
      { id: "APP-CASH", credit: 0, custody: due, expected: "unpaid" },
      { id: "APP-CASH-COLLECTED", credit: 0, custody: complete, expected: "paid" },
      {
        id: "APP-CASH-DISPUTED",
        credit: 4,
        custody: { ...due, status: "DISPUTED" },
        expected: "unpaid",
      },
      {
        id: "APP-CANCELLED-CASH",
        credit: 4,
        custody: { ...due, status: "CANCELLED" },
        expected: "pending",
      },
      { id: "APP-PAYOUT", credit: 10, status: "SETTLED", expected: "paid" },
      { id: "APP-UNKNOWN", credit: 0, expected: "pending" },
      { id: "APP-MISSING-CASH", credit: 4, originalCash: 6, expected: "pending" },
      { id: "APP-MISSING", credit: 0, missing: true, expected: "pending" },
      { id: "APP-VOID", credit: 10, invoiceStatus: "VOID", expected: "other" },
      { id: "APP-DISPUTED", credit: 10, status: "DISPUTED", expected: "pending" },
    ] as const;
    const state = {
      marketplaceReceivables: [] as MarketplaceReceivable[],
      paymentOperations: {
        custodyObligations: [] as CustodyObligation[],
      } as TransactionState["paymentOperations"],
      orders: [],
    };
    const invoice = db.sqlite.prepare(
      "INSERT INTO invoices (tenant_id,id,branch_id,invoice_number,status,business_date,currency,total_minor,paid_minor,version,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?, 'KES',1000,0,1,?,?,?)",
    );
    const record = db.sqlite.prepare(
      "INSERT INTO authoritative_records(tenant_id,entity_type,entity_id,branch_id,status,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
    );
    for (const sample of cases) {
      const row = {
        id: sample.id,
        tenantId: tenant,
        branchId: "westlands",
        status: "invoiceStatus" in sample ? sample.invoiceStatus : "PROVIDER_RECEIVABLE",
        paymentStatus: "PROVIDER_RECEIVABLE",
        total: 10,
        paid: 0,
      } as BillingRecord;
      invoice.run(
        tenant,
        row.id,
        "westlands",
        row.id,
        row.status,
        today.from,
        JSON.stringify(row),
        stamp,
        stamp,
      );
      if (!("missing" in sample)) {
        const receivable = {
          id: `REC-${sample.id}`,
          invoiceId: sample.id,
          orderId: `ORDER-${sample.id}`,
          tenantId: tenant,
          branchId: "westlands",
          currency: "KES",
          status: "status" in sample ? sample.status : "OPEN",
          platformExpectedAmount: sample.credit,
          externallyCollectedAmount: sample.credit,
          settledAmount: "status" in sample && sample.status === "SETTLED" ? sample.credit : 0,
          merchantCollectedAmount: "custody" in sample ? sample.custody.collectedMinor / 100 : 0,
          metadata: "originalCash" in sample ? { cashAmountDue: sample.originalCash } : {},
        } as MarketplaceReceivable;
        state.marketplaceReceivables.push(receivable);
        record.run(
          tenant,
          "state:marketplaceReceivables",
          receivable.id,
          receivable.branchId,
          receivable.status,
          JSON.stringify(receivable),
          stamp,
          stamp,
        );
        if ("custody" in sample) {
          const obligation = {
            id: `CUST-${sample.id}`,
            tenantId: tenant,
            branchId: "westlands",
            orderId: receivable.orderId,
            currency: "KES",
            ...sample.custody,
          } as CustodyObligation;
          state.paymentOperations!.custodyObligations.push(obligation);
          record.run(
            tenant,
            "payments:custodyObligations",
            obligation.id,
            obligation.branchId,
            obligation.status,
            JSON.stringify(obligation),
            stamp,
            stamp,
          );
        }
      }
      const local = invoiceCollectionStatus(row, state);
      expect(local ?? "pending", sample.id).toBe(sample.expected);
    }
    // Explicitly pending direct invoice is not unpaid; void never masquerades as unpaid.
    const direct = {
      id: "DIRECT-PENDING",
      status: "PENDING",
      paymentStatus: "UNPAID",
      total: 10,
      paid: 0,
    };
    invoice.run(
      tenant,
      direct.id,
      "westlands",
      direct.id,
      direct.status,
      today.from,
      JSON.stringify(direct),
      stamp,
      stamp,
    );
    // Identical order identifiers in another branch or tenant must not affect grouping.
    for (const [t, branch] of [
      [tenant, "ngong"],
      [other, "elsewhere"],
    ]) {
      record.run(
        t,
        "payments:custodyObligations",
        `CUST-ISOLATION-${branch}`,
        branch,
        due.status,
        JSON.stringify({ orderId: "ORDER-APP-PREPAID", ...due }),
        stamp,
        stamp,
      );
    }
    const service = new DocumentListService(db, actor());
    const snapshot = await service.invoices(today);
    for (const sample of cases) {
      expect(snapshot.rows.find((row) => row.id === sample.id)?.collectionStatus, sample.id).toBe(
        sample.expected,
      );
    }
    for (const filter of ["paid", "unpaid", "pending"] as const) {
      const returned = [];
      for (let offset = 0; ; offset += 2) {
        const page = await service.invoices({ ...today, status: filter, limit: 2, offset });
        returned.push(...page.rows);
        if (!page.hasMore) break;
      }
      const expected = cases
        .filter((row) => row.expected === filter)
        .map((row) => row.id)
        .sort();
      expect(
        returned
          .filter((row) => row.id.startsWith("APP-"))
          .map((row) => row.id)
          .sort(),
      ).toEqual(expected);
      expect(returned.every((row) => row.collectionStatus === filter)).toBe(true);
    }
    const balances = Object.fromEntries(snapshot.rows.map((row) => [row.id, row.balance]));
    expect(balances["APP-PREPAID"]).toEqual({
      currency: "KES",
      customerDue: 0,
      receivable: 10,
      paid: 0,
    });
    expect(balances["APP-PARTIAL"]).toEqual({
      currency: "KES",
      customerDue: 4,
      receivable: 4,
      paid: 2,
    });
    expect(balances["APP-PAYOUT"]).toEqual({
      currency: "KES",
      customerDue: 0,
      receivable: 0,
      paid: 10,
    });
    expect(balances["APP-MISSING-CASH"]?.customerDue).toBeNull();
    expect(balances["APP-MISSING"]?.receivable).toBeNull();
    for (const row of snapshot.rows.filter((row) => row.id.startsWith("APP-"))) {
      const local = invoiceBalanceFromState(row, state, "KES");
      if (local) expect(local, row.id).toEqual(row.balance);
    }
    const overview = (await service.invoiceOverview(today)).rows[0]!;
    // All rows, not the current status or page; excluded void/split and external branches.
    expect(overview).toMatchObject({
      currency: "KES",
      invoiced: 170,
      outstanding: 48,
      receivables: 44,
      paid: 38,
      openCount: 7,
      unknownCount: 4,
    });
    const fromRows = summarizeInvoiceBalances(
      snapshot.rows.map((invoice) => ({
        invoice: {
          ...invoice,
          total: 10,
          paid: invoice.id === "INV-1" ? 10 : invoice.id === "INV-3" ? 4 : 0,
        },
        balance: invoice.balance,
      })),
      "KES",
    );
    expect(overview).toEqual(fromRows);
    const receivables = await service.invoices({ ...today, status: "receivables", limit: 1 });
    expect(receivables.rows).toHaveLength(1);
    expect(receivables.rows[0]!.balance!.receivable).toBeGreaterThan(0);
    expect(receivables.hasMore).toBe(true);
    expect((await service.invoiceOverview(today)).rows[0]).toEqual(overview);
    // Verify that the operational grouping never changes invoice balances or stored status.
    const saved = db.sqlite
      .prepare("SELECT status, paid_minor FROM invoices WHERE tenant_id=? AND id=?")
      .get(tenant, "APP-PREPAID");
    expect(saved).toMatchObject({ status: "PROVIDER_RECEIVABLE", paid_minor: 0 });
  });

  it("pages through long histories", async () => {
    const service = new DocumentListService(db, actor());
    const first = await service.invoices({ ...today, limit: 2 });
    const second = await service.invoices({ ...today, limit: 2, offset: 2 });
    expect(first.rows).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    expect(second.rows).toHaveLength(1);
    expect(second.hasMore).toBe(false);
    expect(new Set([...first.rows, ...second.rows].map((row) => row.id)).size).toBe(3);
  });

  it("includes closed branches' history in an all-branches view", async () => {
    db.sqlite.prepare("UPDATE branches SET active=0 WHERE id='ngong'").run();
    const owner: ServerActor = {
      ...actor(),
      branchScope: { type: "ALL" },
    };
    const page = await new DocumentListService(db, owner).invoices(today);
    expect(page.rows.map((row) => row.id)).toContain("INV-6");
    expect(page.rows.map((row) => row.id)).not.toContain("INV-X");
  });

  it("lists receipts by date", async () => {
    const page = await new DocumentListService(db, actor()).receipts(today);
    expect(page.rows.map((row) => row.id)).toEqual(["RCP-1"]);
  });

  it("refuses other branches, missing permissions and bad ranges", async () => {
    await expect(
      new DocumentListService(db, actor()).invoices({ ...today, branchId: "elsewhere" }),
    ).rejects.toThrow();
    await expect(
      new DocumentListService(
        db,
        actor(
          "westlands",
          allPermissionCodes.filter((code) => code !== permissions.receiptsView),
        ),
      ).receipts(today),
    ).rejects.toThrow(/access/);
    const service = new DocumentListService(db, actor());
    await expect(service.invoices({ from: "2026-11-03", to: "2026-11-02" })).rejects.toThrow(
      /on or before/,
    );
    await expect(service.invoices({ from: "", to: "2026-11-02" })).rejects.toThrow(/valid/);
    await expect(service.invoices({ from: "2026-02-31", to: "2026-03-02" })).rejects.toThrow(
      /valid/,
    );
    await expect(service.invoices({ ...today, limit: 999 })).rejects.toThrow();
  });
});

describe("date lookups use the branch/date indexes", () => {
  it("reads invoices and receipts by branch and business date without scanning history", () => {
    const db = createMigratedTestDatabase();
    try {
      const plan = (sql: string) =>
        (
          db.sqlite
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(tenant, "2026-11-01", "2026-11-02", "westlands") as {
            detail: string;
          }[]
        )
          .map((row) => row.detail)
          .join("\n");
      const order = "ORDER BY business_date DESC, created_at DESC, id DESC LIMIT 201";
      expect(
        plan(
          `SELECT payload_json FROM invoices WHERE tenant_id=? AND business_date BETWEEN ? AND ? AND branch_id IN (?) AND status NOT IN ('MERGED','SPLIT') ${order}`,
        ),
      ).toContain("idx_invoices_tenant_branch_date");
      expect(
        plan(
          `SELECT payload_json FROM receipts WHERE tenant_id=? AND business_date BETWEEN ? AND ? AND branch_id IN (?) ${order}`,
        ),
      ).toContain("idx_receipts_tenant_branch_date");
    } finally {
      db.close();
    }
  });
});
