import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerActor } from "@/lib/seramet-auth";
import { allPermissionCodes } from "@/platform/permissions";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";

let actor: ServerActor;
vi.mock("@/lib/seramet-auth", async (original) => ({
  ...(await original<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(async () => actor),
}));
import { handleSerametApiRequest } from "@/lib/seramet-api";

// Replays a production failure from Dec 17: an account owner viewing "All Branches" placed a
// KES 900 takeaway at a single-branch restaurant. The till sent "All Branches" as the order's
// branch, the server could not resolve it and returned the generic 500 "Seramet API failure",
// and the till showed "Connection unstable". The same order goes through once a real branch is
// selected. This keeps the oversight scope a clear 400 and the branch scope a normal sale.

const tenantId = "tenant-replay-single-branch";
const branchId = "branch-replay-single";
const branchName = "Replay Restaurant, Single Branch";
let db: SqliteD1TestDatabase;
let repo: D1AuthoritativeTransactionRepository;
let command = 0;

function owner(scope: "ALL" | "BRANCH"): ServerActor {
  return {
    tenantId,
    branchId,
    branch: branchName,
    id: "user-replay-owner",
    name: "Replay Owner",
    role: "Account Owner",
    roleIds: [],
    permissions: [...allPermissionCodes],
    assignedBranchIds: [branchId],
    assignedBranches: [{ id: branchId, name: branchName }],
    branchScope: scope === "ALL" ? { type: "ALL" } : { type: "BRANCH", branchId },
    authLevel: "FULL",
    salesTerminal: true,
  };
}

async function commit(action: string, payload: unknown) {
  command += 1;
  return (
    await repo.commitMutation({
      actor: owner("BRANCH"),
      action,
      payload,
      idempotencyKey: `replay-${command}`,
      requestHash: `replay-hash-${command}`,
      correlationId: `replay-correlation-${command}`,
    })
  ).state;
}

/** The till's POST to /transactions/mutate, with the headers the browser sends. */
async function postFromTill(scope: "ALL" | "BRANCH", payload: unknown) {
  actor = owner(scope);
  const response = await handleSerametApiRequest(
    new Request("http://localhost/api/seramet/transactions/mutate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-seramet-branch-id": branchId,
        "x-seramet-branch-scope": scope,
      },
      body: JSON.stringify({
        action: "upsertAndSendKitchen",
        payload,
        idempotencyKey: crypto.randomUUID(),
        expectedRevision: await repo.revision(tenantId),
      }),
    }),
    { SERAMET_DB: db, SERAMET_ENVIRONMENT: "development" },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const line = (productId: string, name: string, unitPrice: number) => ({
  id: `${productId}-${crypto.randomUUID()}`,
  productId,
  name,
  category: "ACCOMPANIMENTS",
  quantity: 1,
  unitPrice,
  productionStation: "KITCHEN",
});

const cart = () => [
  line("menu-bhajia", "Bhajia small", 200),
  line("menu-rice-a", "Coconut Rice", 350),
  line("menu-rice-b", "Coconut Rice", 350),
];

const draft = (channel: string, branch: string, extra: Record<string, unknown> = {}) => ({
  tenantId,
  branchId,
  branch,
  customer: channel === "TAKEAWAY" ? "Walk-in" : "Table T01",
  channel,
  cashier: "Replay Owner",
  waiter: "Replay Owner",
  lines: cart(),
  ...extra,
});

beforeEach(async () => {
  db = createMigratedTestDatabase();
  command = 0;
  const exec = (sql: string, ...values: unknown[]) =>
    db
      .prepare(sql)
      .bind(...values)
      .run();
  const stamp = "2026-12-15T15:00:00.000Z";
  await exec(
    "INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
    tenantId,
    tenantId,
    "Replay Restaurant",
    "Replay Restaurant",
    stamp,
    stamp,
  );
  await exec(
    "INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,?,?,?,'Africa/Nairobi',0,1,'{}')",
    tenantId,
    branchId,
    "SINGLE",
    branchName,
  );
  await exec(
    "INSERT INTO users (tenant_id,id,name,active,payload_json,created_at,updated_at) VALUES (?,?,?,1,'{}',?,?)",
    tenantId,
    "user-replay-owner",
    "Replay Owner",
    stamp,
    stamp,
  );
  for (const code of ["KITCHEN", "BAR"])
    await exec(
      "INSERT INTO stations (tenant_id,id,branch_id,code,name,station_type,active,payload_json) VALUES (?,?,?,?,?,?,1,'{}')",
      tenantId,
      `station-${code.toLowerCase()}`,
      branchId,
      code,
      code,
      code,
    );
  for (const [id, name, priceMinor] of [
    ["menu-bhajia", "Bhajia small", 20_000],
    ["menu-rice-a", "Coconut Rice", 35_000],
    ["menu-rice-b", "Coconut Rice", 35_000],
  ] as const) {
    await exec(
      "INSERT INTO menu_catalog_items (tenant_id,id,code,sku,name,category_code,description,selling_price_minor,currency,service_charge_applicable,station_id,sellable,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,'ACCOMPANIMENTS','',?,'KES',0,'station-kitchen',1,1,'{}',?,?)",
      tenantId,
      id,
      id,
      id,
      name,
      priceMinor,
      stamp,
      stamp,
    );
    await exec(
      "INSERT INTO menu_item_branch_settings (tenant_id,branch_id,menu_item_id,selling_price_minor,available,channel_availability_json,station_id,updated_at) VALUES (?,?,?,?,1,'{}','station-kitchen',?)",
      tenantId,
      branchId,
      id,
      priceMinor,
      stamp,
    );
  }
  for (const [index, [id, code, displayName, requiresTable]] of [
    ["channel-dine-in", "DINE_IN", "Dine-in", true],
    ["channel-takeaway", "TAKEAWAY", "Takeaway", false],
  ].entries())
    await exec(
      "INSERT INTO order_channels (tenant_id,id,code,channel_type,active,payload_json) VALUES (?,?,?,?,1,?)",
      tenantId,
      id,
      code,
      code,
      JSON.stringify({
        id,
        tenantId,
        code,
        displayName,
        channelType: code,
        enabled: true,
        requiresCustomer: false,
        requiresTable,
        requiresAddress: false,
        isExternallyPaid: false,
        sortOrder: (index + 1) * 10,
        metadata: { useOnlinePrice: false },
      }),
    );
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
      "user-replay-owner",
      stamp,
    );
  }
  await hydrateSeededTenantsForTests(db, {});
  repo = new D1AuthoritativeTransactionRepository(db, { requireInvoiceLedger: true });

  // The restaurant's trading before the failed order: a drawer left open from an earlier
  // business day and a billed dine-in order with one item voided two days later.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T16:20:57Z"));
  await commit("openPaymentDrawer", {
    input: {
      tenantId,
      branchId,
      employeeId: "user-replay-owner",
      openingFloatMinor: 10_000,
      currency: "KES",
      deviceId: `${branchId}-POS`,
      actor: "Replay Owner",
    },
  });
  vi.setSystemTime(new Date("2026-12-15T16:22:25Z"));
  const dineIn = (
    await commit("upsertAndSendKitchen", {
      draft: draft("DINE_IN", branchName, { table: "T01" }),
    })
  ).orders.at(-1)!;
  await commit("requestBillWithDraft", {
    orderId: dineIn.id,
    draft: { ...draft("DINE_IN", branchName, { table: "T01" }), lines: dineIn.lines },
  });
  vi.setSystemTime(new Date("2026-12-17T15:19:24Z"));
  await commit("voidOrder", {
    orderId: dineIn.id,
    lineIds: [dineIn.lines.find((row) => row.productId === "menu-bhajia")!.id],
    reason: "Item unavailable",
  });
  vi.setSystemTime(new Date("2026-12-17T16:55:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  db?.close();
  setConfigurationRepositoryForTests();
});

describe("takeaway placed from the All Branches view", () => {
  it("asks for a branch with a 400 instead of a generic server failure, and saves nothing", async () => {
    const before = await repo.loadState(tenantId);
    const revision = await repo.revision(tenantId);

    const result = await postFromTill("ALL", { draft: draft("TAKEAWAY", "All Branches") });

    expect(result.status).toBe(400);
    expect(result.body["message"]).toBe(
      "Select a specific branch before saving, dispatching or billing an order.",
    );
    expect(result.body["message"]).not.toBe("Seramet API failure");
    expect(await repo.revision(tenantId)).toBe(revision);
    expect((await repo.loadState(tenantId)).orders).toHaveLength(before.orders.length);
  });

  it("places the same KES 900 takeaway once the branch is selected", async () => {
    const result = await postFromTill("BRANCH", { draft: draft("TAKEAWAY", branchName) });

    expect(result.status).toBe(200);
    const takeaway = (await repo.loadState(tenantId)).orders.find(
      (order) => order.channel === "TAKEAWAY",
    );
    expect(takeaway).toMatchObject({
      status: "SENT_TO_KITCHEN",
      total: 900,
      branchId,
      businessDate: "2026-12-17",
    });
  });
});
