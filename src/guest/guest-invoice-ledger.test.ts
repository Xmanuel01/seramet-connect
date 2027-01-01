import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuestExperienceService } from "@/guest/guest-service";
import type { ServerActor } from "@/lib/seramet-auth";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import { createDemoFixtureDatabase } from "@/server/database/local-development-database";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import type { SqliteD1TestDatabase } from "@/server/database/sqlite-test-adapter";

const tenantId = "tenant-demo-mona";
const branchId = "branch-demo-westlands";
const restaurantSlug = "mona-swahili-demo";
const branchSlug = "westlands";
const secret = "guest-invoice-ledger-test-capability-secret";

// Production saves every bill through the invoice ledger, which refuses a bill without its
// accounting parts. Guest orders sent none, so every guest checkout failed there.
describe("guest orders in the invoice ledger", () => {
  let db: SqliteD1TestDatabase;
  let repo: D1AuthoritativeTransactionRepository;
  let service: GuestExperienceService;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-21T12:00:00+03:00"));
    db = createDemoFixtureDatabase();
    const stamp = new Date().toISOString();
    for (const [key, type] of [
      ["CUSTOMER_RECEIVABLE", "ASSET"],
      ["SALES_REVENUE", "INCOME"],
      ["TAX_PAYABLE", "LIABILITY"],
      ["SERVICE_CHARGE", "INCOME"],
    ] as const) {
      const accountId = `guest-ledger-${key.toLowerCase()}`;
      db.sqlite
        .prepare(
          `INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json)
           VALUES (?,?,?,?,?,'KES',1,'{}')`,
        )
        .run(tenantId, accountId, accountId, accountId, type);
      db.sqlite
        .prepare(
          `INSERT INTO setup_account_mappings
           (tenant_id,id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,
            updated_by,updated_at)
           VALUES (?,?,'TENANT',?,'REQUIRED',?,'CONFIGURED','APPROVED','test',?)`,
        )
        .run(tenantId, `guest-ledger-mapping-${key}`, key, accountId, stamp);
    }
    // VAT included in the menu prices, as at the branch that reported the failure.
    db.sqlite
      .prepare(
        `INSERT INTO tax_service_rules
         (tenant_id,id,rule_type,code,name,rate_bps,calculation_mode,effective_from,active,
          updated_by,updated_at)
         VALUES (?,'business-vat','TAX','VAT16','VAT 16%',1600,'INCLUSIVE',
          '2026-01-01T00:00:00.000Z',1,'test','2026-01-01T00:00:00.000Z')`,
      )
      .run(tenantId);
    db.sqlite
      .prepare("UPDATE menu_catalog_items SET tax_rule_id=NULL WHERE tenant_id=?")
      .run(tenantId);
    await hydrateSeededTenantsForTests(db, {});
    repo = new D1AuthoritativeTransactionRepository(db, { requireInvoiceLedger: true });
    service = new GuestExperienceService(db, repo, secret);
  });

  afterEach(() => {
    try {
      db?.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves a table QR order with VAT split out of the price", async () => {
    const qr = await service.rotateQrToken(manager(), {
      branchId,
      tableId: "table-demo-w-01",
      mode: "ORDERING_ENABLED",
    });
    const session = await service.createSession({
      restaurantSlug,
      branchSlug,
      sessionType: "QR",
      qrToken: qr.token,
    });
    const quote = await service.createQuote(session.token, {
      serviceMode: "QR_TABLE",
      items: [{ itemId: "menu-demo-biryani", quantity: 2 }],
    });
    expect(quote).toMatchObject({ subtotalMinor: 200_000, taxMinor: 27_586, totalMinor: 200_000 });

    const placed = await service.submitOrder(session.token, {
      quoteId: quote.id,
      idempotencyKey: "guest-ledger-qr-0001",
    });
    expect(placed.orderReference).toBeTruthy();

    const state = await repo.loadState(tenantId);
    const order = state.orders.find((candidate) => candidate.guestContext?.submissionId);
    const bill = state.bills.find((candidate) => candidate.orderIds.includes(order!.id));
    expect(bill).toMatchObject({ subtotal: 1_724.14, tax: 275.86, total: 2_000 });
    expect(bill!.financialComponents).toEqual({
      version: 1,
      currency: "KES",
      grossSalesMinor: 172_414,
      discountsMinor: 0,
      netSalesMinor: 172_414,
      serviceChargeMinor: 0,
      taxMinor: 27_586,
      totalMinor: 200_000,
    });
  });

  it("keeps the service charge out of the tax on a web order", async () => {
    db.sqlite
      .prepare(
        `INSERT INTO tax_service_rules
         (tenant_id,id,rule_type,code,name,rate_bps,calculation_mode,effective_from,active,
          updated_by,updated_at)
         VALUES (?,'service-10','SERVICE_CHARGE','SVC10','Service 10%',1000,'EXCLUSIVE',
          '2026-01-01T00:00:00.000Z',1,'test','2026-01-01T00:00:00.000Z')`,
      )
      .run(tenantId);
    const session = await service.createSession({
      restaurantSlug,
      branchSlug,
      sessionType: "WEB",
    });
    const quote = await service.createQuote(session.token, {
      serviceMode: "PICKUP",
      items: [{ itemId: "menu-demo-biryani", quantity: 1 }],
    });
    await service.submitOrder(session.token, {
      quoteId: quote.id,
      idempotencyKey: "guest-ledger-web-0001",
    });

    const state = await repo.loadState(tenantId);
    const order = state.orders.find((candidate) => candidate.guestContext?.submissionId);
    const bill = state.bills.find((candidate) => candidate.orderIds.includes(order!.id));
    expect(bill!.financialComponents).toMatchObject({
      serviceChargeMinor: quote.serviceChargeMinor,
      taxMinor: quote.taxMinor,
      totalMinor: quote.totalMinor,
    });
    expect(quote.serviceChargeMinor).toBeGreaterThan(0);
    expect(bill!.tax).toBe(quote.taxMinor / 100);
  });
});

function manager(): ServerActor {
  return {
    id: "manager-guest-ledger",
    name: "Configured Manager",
    tenantId,
    roleIds: ["role-demo-branch-manager"],
    permissions: [...allPermissionCodes, permissions.tenantScopeAllBranches],
    assignedBranchIds: [branchId, "branch-demo-ngong-road"],
    assignedBranches: [
      { id: branchId, name: "Westlands" },
      { id: "branch-demo-ngong-road", name: "Ngong Road" },
    ],
    branchScope: { type: "ALL" },
    branchId,
    role: "General Manager",
    branch: "Westlands",
  };
}
