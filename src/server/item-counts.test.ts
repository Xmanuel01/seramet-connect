import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import type { ServerActor, SerametEnv } from "@/lib/seramet-auth";
import type { TransactionLine, TransactionState } from "@/lib/transaction-engine";
import {
  sellableOf,
  type CountableItem,
  type ItemCount,
  type ItemCountMovement,
} from "@/item-counts/types";
import { saleCountStatements, soldChanges } from "@/item-counts/sale-counts";
import { createTransactionRepository } from "@/server/database/create-transaction-repository";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import type { D1Database } from "@/server/database/d1";
import { createPostgresTestDatabase } from "@/testing/postgres-test-database";
import { createMigratedTestDatabase } from "@/server/database/sqlite-test-adapter";
import { RestaurantRegistrationService } from "@/server/registration-service";

let signedIn: ServerActor;
vi.mock("@/lib/seramet-auth", async (original) => ({
  ...(await original<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(async () => signedIn),
}));
import { handleSerametApiRequest } from "@/lib/seramet-api";

let db: D1Database;

async function openDatabase(engine: string) {
  if (engine === "PostgreSQL") return createPostgresTestDatabase();
  const sqlite = createMigratedTestDatabase();
  return { db: sqlite as D1Database, close: () => sqlite.close() };
}
let tenantId = "";
let branchId = "";
let owner: ServerActor;

const env = () => ({ SERAMET_DB: db, SERAMET_ENVIRONMENT: "development" }) as SerametEnv;

async function api<T = Record<string, unknown>>(path: string, body?: unknown, actor = owner) {
  signedIn = actor;
  const response = await handleSerametApiRequest(
    new Request(`http://localhost/api/seramet/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", "x-seramet-branch-id": branchId },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env(),
  );
  return { status: response!.status, body: (await response!.json()) as T & { message?: string } };
}

const counts = async () =>
  (await api<{ counts: ItemCount[] }>(`item-counts?branchId=${branchId}`)).body.counts;
const countNamed = async (name: string) => (await counts()).find((row) => row.name === name)!;
const history = async (id: string) =>
  (await api<{ movements: ItemCountMovement[] }>(`item-counts/${id}/history?branchId=${branchId}`))
    .body.movements;

const save = (input: Record<string, unknown>, actor = owner) =>
  api("item-counts/save", { branchId, kind: "FOOD", lowBelow: null, ...input }, actor);
const record = (input: Record<string, unknown>, actor = owner) =>
  api(
    "item-counts/record",
    { branchId, idempotencyKey: `record:${crypto.randomUUID()}`, ...input },
    actor,
  );

const line = (productId: string, quantity: number, id = productId): TransactionLine => ({
  id: `line-${id}`,
  productId,
  name: productId,
  category: "MAIN",
  quantity,
  unitPrice: 100,
  productionStation: "KITCHEN",
});

const draft = (lines: TransactionLine[]) => ({
  tenantId,
  branchId,
  branch: branchId,
  customer: "Guest",
  channel: "TAKEAWAY",
  cashier: "Restaurant Owner",
  waiter: "Restaurant Owner",
  lines,
});

async function command(action: string, payload: unknown, idempotencyKey?: string) {
  const { revision } = (
    await api<{ revision: number }>(`transactions?branchId=${branchId}&records=open`)
  ).body;
  return api<{ state?: TransactionState }>("transactions/mutate", {
    action,
    payload,
    idempotencyKey: idempotencyKey ?? `command:${crypto.randomUUID()}`,
    expectedRevision: revision,
  });
}
const sell = (lines: TransactionLine[], key?: string) =>
  command("upsertAndSendKitchen", { draft: draft(lines) }, key);
const orders = async () =>
  (await api<{ state: TransactionState }>(`transactions?branchId=${branchId}`)).body.state.orders;

// Production runs on PostgreSQL, so every rule is checked there too.
describe.sequential.each(["SQLite", "PostgreSQL"])("portions and goods on %s", (engine) => {
  let close: () => unknown;
  // A new PostgreSQL applies every migration, which takes a few seconds.
  vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });
  beforeEach(async () => {
    ({ db, close } = await openDatabase(engine));
    const now = Math.floor(Date.now() / 1000);
    const provisioned = await new RestaurantRegistrationService(db).register(
      {
        provider: "supabase",
        subject: "owner-subject-counts",
        sessionId: "owner-session-counts",
        email: "owner-counts@example.test",
        emailVerified: true,
        issuedAt: now,
        expiresAt: now + 3600,
      },
      {
        idempotencyKey: "registration-counts-0001",
        administratorName: "Restaurant Owner",
        legalName: "Counts Grill Limited",
        tradingName: "Counts Grill",
        countryCode: "KE",
        currency: "KES",
        timezone: "Africa/Nairobi",
        locale: "en-KE",
        brandCode: "PRIMARY",
        branchCode: "MAIN",
        branchName: "Main Branch",
      },
    );
    ({ tenantId, branchId } = provisioned);
    await db
      .prepare("UPDATE branches SET lifecycle_state='ACTIVE',is_bootstrap=0 WHERE tenant_id=?")
      .bind(tenantId)
      .run();
    owner = {
      id: provisioned.userId,
      name: "Restaurant Owner",
      tenantId,
      roleIds: [],
      permissions: allPermissionCodes.filter(
        (code) => code !== permissions.platformTenantsProvision,
      ),
      assignedBranchIds: [branchId],
      assignedBranches: [{ id: branchId, name: "Main Branch", isPrimary: true }],
      primaryBranchId: branchId,
      branchScope: { type: "BRANCH", branchId },
      branchId,
      branch: "Main Branch",
      role: "Account Owner",
      authLevel: "FULL",
    };
    await db
      .prepare(
        "INSERT INTO order_channels (tenant_id,id,code,channel_type,active,payload_json) VALUES (?,'channel-takeaway','TAKEAWAY','TAKEAWAY',1,?)",
      )
      .bind(
        tenantId,
        JSON.stringify({
          id: "channel-takeaway",
          tenantId,
          code: "TAKEAWAY",
          displayName: "Takeaway",
          channelType: "TAKEAWAY",
          enabled: true,
          requiresCustomer: false,
          requiresTable: false,
          requiresAddress: false,
          isExternallyPaid: false,
          sortOrder: 10,
          metadata: {},
        }),
      )
      .run();
    const stamp = new Date().toISOString();
    for (const id of ["beans-plain", "beans-chapati", "beans-rice", "soda", "shot", "bottle"]) {
      await db
        .prepare(
          "INSERT INTO menu_catalog_items (tenant_id,id,code,sku,name,category_code,description,selling_price_minor,currency,service_charge_applicable,sellable,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,'MAIN','',10000,'KES',0,1,1,'{}',?,?)",
        )
        .bind(tenantId, id, id, id, id, stamp, stamp)
        .run();
      await db
        .prepare(
          "INSERT INTO menu_item_branch_settings (tenant_id,branch_id,menu_item_id,selling_price_minor,available,channel_availability_json,updated_at) VALUES (?,?,?,10000,1,'{}',?)",
        )
        .bind(tenantId, branchId, id, stamp)
        .run();
    }
    await hydrateSeededTenantsForTests(db, {});
  });
  afterEach(async () => {
    setConfigurationRepositoryForTests();
    await close();
  });

  const beans = (quantity: number, extra: Record<string, unknown> = {}) =>
    save({
      name: "Maharagwe",
      quantity,
      items: ["beans-plain", "beans-chapati", "beans-rice"].map((menuItemId) => ({
        menuItemId,
        unitsPerSale: 1,
      })),
      ...extra,
    });

  it("shares one pot between dishes, and warns, stops and resumes at the right numbers", async () => {
    expect((await beans(7)).status).toBe(200);
    expect(await countNamed("Maharagwe")).toMatchObject({ quantity: 7, warnBelow: 5, level: "OK" });
    expect((await sell([line("beans-chapati", 2)])).status).toBe(200);
    // Five left is not yet "below 5".
    expect(await countNamed("Maharagwe")).toMatchObject({ quantity: 5, level: "OK" });
    await sell([line("beans-rice", 1)]);
    const low = await countNamed("Maharagwe");
    expect(low).toMatchObject({ quantity: 4, level: "LOW" });
    expect(sellableOf(await counts(), "beans-plain")).toBe(4);
    expect(sellableOf(await counts(), "soda")).toBeUndefined();

    // Together the two dishes need more than the pot has, so nothing is sold.
    const tooMany = await sell([line("beans-plain", 3), line("beans-rice", 2)]);
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.message).toContain("Only 4 left of Maharagwe");
    expect((await countNamed("Maharagwe")).quantity).toBe(4);

    await sell([line("beans-plain", 3)]);
    expect((await countNamed("Maharagwe")).levelSince).toBe(low.levelSince);
    await sell([line("beans-plain", 1)]);
    expect(await countNamed("Maharagwe")).toMatchObject({ quantity: 0, level: "OUT" });
    const soldOut = await sell([line("beans-chapati", 1)]);
    expect(soldOut.body.message).toContain("beans-chapati is sold out");

    const { id } = await countNamed("Maharagwe");
    await record({ countId: id, mode: "ADD", quantity: 25 });
    expect(await countNamed("Maharagwe")).toMatchObject({ quantity: 25, level: "OK" });
    expect((await sell([line("beans-chapati", 1)])).status).toBe(200);
    const [latest] = await history(id);
    expect(latest).toMatchObject({ reason: "SALE", change: -1, after: 24 });
    expect(latest!.orderId).toMatch(/^ORD-/);
  });

  it("counts a sale once when the till sends it twice, and a kitchen entry once", async () => {
    await beans(10);
    const { id } = await countNamed("Maharagwe");
    const lines = [line("beans-plain", 2)];
    await sell(lines, "command:sent-twice-0001");
    await sell(lines, "command:sent-twice-0001");
    expect((await countNamed("Maharagwe")).quantity).toBe(8);
    const entry = { countId: id, mode: "ADD", quantity: 5, idempotencyKey: "record:twice-0001" };
    await record(entry);
    await record(entry);
    expect((await countNamed("Maharagwe")).quantity).toBe(13);
  });

  it("takes nothing for a held order, and gives back what a cancelled one took", async () => {
    await beans(10);
    await command("holdOrder", { draft: draft([line("beans-plain", 3)]) });
    expect((await countNamed("Maharagwe")).quantity).toBe(10);
    await sell([line("beans-chapati", 4)]);
    expect((await countNamed("Maharagwe")).quantity).toBe(6);
    const sold = (await orders()).find((order) => order.status !== "HELD")!;
    const amended = await command("amendKitchenOrder", {
      orderId: sold.id,
      draft: draft([{ ...sold.lines[0]!, quantity: 1 }]),
      reason: "Guest changed their mind",
    });
    expect(amended.status).toBe(200);
    expect((await countNamed("Maharagwe")).quantity).toBe(9);
  });

  it("gives nothing back for an order from before the count", async () => {
    await sell([line("beans-chapati", 4)]);
    await beans(10);
    const [sold] = await orders();
    await command("amendKitchenOrder", {
      orderId: sold!.id,
      draft: draft([{ ...sold!.lines[0]!, quantity: 1 }]),
      reason: "Guest changed their mind",
    });
    expect((await countNamed("Maharagwe")).quantity).toBe(10);
  });

  it("records a sale already made elsewhere even when none are left", async () => {
    await beans(1);
    const repository = createTransactionRepository(db);
    const payload = { draft: draft([line("beans-plain", 3)]) };
    await repository.commitMutation({
      actor: owner,
      action: "upsertAndSendKitchen",
      payload,
      idempotencyKey: "offline:sale-0001",
      requestHash: "offline-sale",
      correlationId: "offline-sale",
    });
    expect(await countNamed("Maharagwe")).toMatchObject({ quantity: -2, level: "OUT" });
    expect(sellableOf(await counts(), "beans-plain")).toBe(0);
  });

  it("lets a restaurant choose to warn without stopping sales", async () => {
    await beans(1);
    const settings = { branchId, foodLowBelow: 3, goodsLowBelow: 6, stopAtZero: false };
    expect((await api("item-counts/settings", settings)).status).toBe(200);
    expect((await sell([line("beans-plain", 2)])).status).toBe(200);
    expect(await countNamed("Maharagwe")).toMatchObject({ quantity: -1, warnBelow: 3 });
  });

  it("lists the menu to choose from, and sells without a limit once counting stops", async () => {
    const menu = await api<{ items: CountableItem[] }>(`item-counts/menu?branchId=${branchId}`);
    expect(menu.body.items).toHaveLength(6);
    expect(menu.body.items).toContainEqual({
      id: "soda",
      name: "soda",
      category: "MAIN",
      fromKitchen: true,
    });
    await beans(1);
    const { id } = await countNamed("Maharagwe");
    expect((await api("item-counts/remove", { branchId, id })).status).toBe(200);
    expect(await counts()).toEqual([]);
    expect((await sell([line("beans-plain", 3)])).status).toBe(200);
  });

  it("counts a bottle and its shots from the same stock", async () => {
    await save({
      kind: "GOODS",
      name: "Gin",
      quantity: 30,
      lowBelow: 10,
      items: [
        { menuItemId: "bottle", unitsPerSale: 25 },
        { menuItemId: "shot", unitsPerSale: 1 },
      ],
    });
    await sell([line("shot", 6)]);
    expect(sellableOf(await counts(), "bottle")).toBe(0);
    expect(sellableOf(await counts(), "shot")).toBe(24);
    expect((await sell([line("bottle", 1)])).status).toBe(400);
  });

  it("lets only the right people change each kind", async () => {
    await beans(10);
    await save({
      kind: "GOODS",
      name: "Soda",
      quantity: 24,
      items: [{ menuItemId: "soda", unitsPerSale: 1 }],
    });
    const role = (...codes: string[]) =>
      ({ ...owner, permissions: [permissions.posAccess, ...codes] }) as ServerActor;
    const chef = role(permissions.kitchenPortionsRecord);
    const cashier = role();
    const food = (await countNamed("Maharagwe")).id;
    const goods = (await countNamed("Soda")).id;
    expect((await record({ countId: food, mode: "ADD", quantity: 1 }, chef)).status).toBe(200);
    expect((await record({ countId: goods, mode: "ADD", quantity: 1 }, chef)).status).toBe(403);
    expect((await record({ countId: food, mode: "ADD", quantity: 1 }, cashier)).status).toBe(403);
    expect((await beans(5, { name: "Second pot" }).then((r) => r.status)) === 200).toBe(true);
    expect(
      (await save({ name: "Mine", items: [{ menuItemId: "soda", unitsPerSale: 1 }] }, chef)).status,
    ).toBe(403);
    // Everyone sees the numbers.
    expect((await api(`item-counts?branchId=${branchId}`, undefined, cashier)).status).toBe(200);
  });

  it("refuses unclear entries and an outdated edit", async () => {
    await beans(10);
    const count = await countNamed("Maharagwe");
    const refused = async (input: Record<string, unknown>) =>
      (await record({ countId: count.id, ...input })).status;
    expect(await refused({ mode: "ADD", quantity: 0 })).toBe(400);
    expect(await refused({ mode: "ADD", quantity: 2.5 })).toBe(400);
    expect(await refused({ mode: "ADD", quantity: -4 })).toBe(400);
    expect(await refused({ mode: "REMOVE", quantity: 2 })).toBe(400);
    expect(await refused({ mode: "REMOVE", quantity: 11, note: "Spoiled" })).toBe(400);
    expect(await refused({ mode: "REMOVE", quantity: 2, note: "Spoiled" })).toBe(200);
    expect((await beans(5)).status).toBe(400);
    const edit = {
      id: count.id,
      name: "Beans",
      items: [{ menuItemId: "beans-plain", unitsPerSale: 1 }],
    };
    expect((await save({ ...edit, expectedVersion: count.version })).status).toBe(409);
    const { version } = await countNamed("Maharagwe");
    expect((await save({ ...edit, expectedVersion: version })).status).toBe(200);
    expect(await countNamed("Beans")).toMatchObject({ quantity: 8 });
  });

  it("keeps counting right when many tills sell at once", async () => {
    await beans(5);
    const results = await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const { status } = await sell([line("beans-plain", 1)]);
          if (status !== 409) return status;
        }
        return 409;
      }),
    );
    expect(results.filter((status) => status === 200)).toHaveLength(5);
    expect(results.filter((status) => status === 400)).toHaveLength(3);
    expect((await countNamed("Maharagwe")).quantity).toBe(0);
  });

  const fakeState = (sold: Record<string, number>) =>
    ({
      orders: Object.entries(sold).map(([id, quantity]) => ({
        id,
        branchId,
        status: "SERVED",
        lines: quantity ? [{ ...line("bottle", quantity), sentAt: "x" }] : [],
      })),
    }) as unknown as TransactionState;
  const commit = async (
    before: Record<string, number>,
    after: Record<string, number>,
    enforce = true,
  ) =>
    saleCountStatements(db, {
      before: fakeState(before),
      after: fakeState(after),
      actor: owner,
      idempotencyKey: crypto.randomUUID(),
      stamp: new Date().toISOString(),
      enforce,
    });
  const gin = async (quantity: number, unitsPerSale: number, extra = {}) =>
    save({
      kind: "GOODS",
      name: "Gin",
      quantity,
      items: [{ menuItemId: "bottle", unitsPerSale }],
      ...extra,
    });

  it("refuses the last portion when the kitchen lowers the number during the sale", async () => {
    await gin(1, 1);
    const { id } = await countNamed("Gin");
    const statements = await commit({ A: 0 }, { A: 1 });
    await record({ countId: id, mode: "REMOVE", quantity: 1, note: "Dropped" });
    await expect(db.batch(statements)).rejects.toThrow();
    expect((await countNamed("Gin")).quantity).toBe(0);
    // A sale already made elsewhere is still recorded.
    await db.batch(await commit({ A: 0 }, { A: 1 }, false));
    expect((await countNamed("Gin")).quantity).toBe(-1);
  });

  it("gives back what the sale took, even after the count was changed", async () => {
    await gin(100, 25);
    await db.batch(await commit({ A: 0 }, { A: 2 }));
    const { id, version } = await countNamed("Gin");
    expect((await gin(0, 1, { id, expectedVersion: version, quantity: undefined })).status).toBe(
      200,
    );
    await db.batch(await commit({ A: 2 }, { A: 1 }));
    expect((await countNamed("Gin")).quantity).toBe(75);
    // Items moved to another order keep what they took, and it comes back from there.
    await db.batch(await commit({ A: 1, B: 0 }, { A: 0, B: 1 }));
    expect((await countNamed("Gin")).quantity).toBe(75);
    await db.batch(await commit({ B: 1 }, { B: 0 }));
    expect((await countNamed("Gin")).quantity).toBe(100);
    expect(soldChanges(fakeState({ A: 1 }), fakeState({ A: 1 }))).toEqual([]);
  });
});
