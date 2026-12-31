import { beforeEach, expect, it, vi } from "vitest";
import { MemoryTransactionRepository } from "@/lib/seramet-repository";
import { authenticateSerametRequest, type ServerActor } from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import type { D1Database } from "@/server/database/d1";
import { createMigratedTestDatabase } from "@/server/database/sqlite-test-adapter";
import { handlePrintingApi } from "@/server/printing-api";
import { createPostgresTestDatabase } from "@/testing/postgres-test-database";

vi.mock("@/lib/seramet-auth", async (original) => ({
  ...(await original<object>()),
  authenticateSerametRequest: vi.fn(),
}));
vi.setConfig({ testTimeout: 60_000 });

let actor: ServerActor;
let branchId: string;

async function openDatabase(engine: string) {
  if (engine === "PostgreSQL") return createPostgresTestDatabase();
  const sqlite = createMigratedTestDatabase();
  return { db: sqlite as D1Database, close: () => sqlite.close() };
}

beforeEach(() => {
  branchId = crypto.randomUUID();
  actor = {
    id: crypto.randomUUID(),
    name: "Manager",
    tenantId: crypto.randomUUID(),
    branchId,
    branch: "Branch",
    roleIds: [],
    assignedBranchIds: [branchId],
    assignedBranches: [{ id: branchId, name: "Branch" }],
    permissions: [permissions.settingsHardwareView, permissions.settingsHardwareManage],
    branchScope: { type: "BRANCH", branchId },
    role: "Branch Manager",
    authLevel: "FULL",
  } as ServerActor;
  vi.mocked(authenticateSerametRequest).mockResolvedValue(actor);
});

async function seed(db: D1Database) {
  const stamp = new Date().toISOString();
  await db
    .prepare(
      "INSERT INTO tenants(id,slug,legal_name,trading_name,default_currency,timezone,locale,created_at,updated_at) VALUES (?,?,'Test','Test','KES','Africa/Nairobi','en-KE',?,?)",
    )
    .bind(actor.tenantId, actor.tenantId, stamp, stamp)
    .run();
  await db
    .prepare("INSERT INTO branches(tenant_id,id,code,name,timezone) VALUES (?,?,?,?,?)")
    .bind(actor.tenantId, branchId, branchId, "Branch", "Africa/Nairobi")
    .run();
}

const env = (db: D1Database) => ({ SERAMET_DB: db, SERAMET_ENVIRONMENT: "development" });

it.each(["SQLite", "PostgreSQL"])(
  "turns on the whole-order dispatch ticket and sets where a menu category is made, on %s",
  async (engine) => {
    const { db, close } = await openDatabase(engine);
    await seed(db);
    const send = async (path: string, body?: unknown) =>
      (await handlePrintingApi(
        new Request(`http://localhost/api/seramet/printing/${path}`, {
          method: body ? "PUT" : "GET",
          headers: { "Content-Type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        env(db),
        new MemoryTransactionRepository(),
      ))!;
    const dispatchStations = async () =>
      (
        await db
          .prepare("SELECT id,active FROM stations WHERE tenant_id=? AND station_type='DISPATCH'")
          .bind(actor.tenantId)
          .all<{ id: string; active: number }>()
      ).results!;
    const metadata = async () =>
      JSON.parse(
        (await db
          .prepare("SELECT payload_json FROM branches WHERE tenant_id=? AND id=?")
          .bind(actor.tenantId, branchId)
          .first<{ payload_json: string }>())!.payload_json,
      ).metadata;
    await send("kitchen-mode", { kitchenMode: "PRINTER_ONLY" });
    expect(await dispatchStations()).toHaveLength(0);
    await send("kitchen-mode", { kitchenMode: "PRINTER_ONLY", dispatchWholeOrder: true });
    await send("kitchen-mode", { kitchenMode: "PRINTER_ONLY", dispatchWholeOrder: true });
    expect(await dispatchStations()).toMatchObject([{ active: 1 }]);
    expect((await metadata()).dispatchWholeOrder).toBe(true);
    // Saving something else keeps the choice.
    await send("kitchen-mode", { kitchenMode: "KDS_AND_PRINTER" });
    expect((await metadata()).dispatchWholeOrder).toBe(true);
    await send("kitchen-mode", { kitchenMode: "PRINTER_ONLY", dispatchWholeOrder: false });
    expect((await metadata()).dispatchWholeOrder).toBe(false);

    const [kitchen, bar] = [crypto.randomUUID(), crypto.randomUUID()];
    const stamp = new Date().toISOString();
    for (const [id, type] of [
      [kitchen, "KITCHEN"],
      [bar, "BAR"],
    ])
      await db
        .prepare(
          "INSERT INTO stations(tenant_id,id,branch_id,code,name,station_type,active,payload_json) VALUES (?,?,?,?,?,?,1,'{}')",
        )
        .bind(actor.tenantId, id, branchId, type, type, type)
        .run();
    for (const [id, category] of [
      ["beans", "Mains"],
      ["rice", "Mains"],
      ["soda", "Sodas"],
    ]) {
      await db
        .prepare(
          "INSERT INTO menu_catalog_items (tenant_id,id,code,sku,name,category_code,description,selling_price_minor,currency,service_charge_applicable,station_id,sellable,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,'',10000,'KES',0,?,1,1,'{}',?,?)",
        )
        .bind(actor.tenantId, id, id, id, id, category, kitchen, stamp, stamp)
        .run();
      await db
        .prepare(
          "INSERT INTO menu_item_branch_settings (tenant_id,branch_id,menu_item_id,updated_at) VALUES (?,?,?,?)",
        )
        .bind(actor.tenantId, branchId, id, stamp)
        .run();
    }
    expect((await (await send("category-stations")).json()).categories).toEqual([
      { category: "Mains", stationId: kitchen, items: 2 },
      { category: "Sodas", stationId: kitchen, items: 1 },
    ]);
    const moved = await send("category-stations", { branchId, category: "Sodas", stationId: bar });
    expect((await moved.json()).categories).toEqual([
      { category: "Mains", stationId: kitchen, items: 2 },
      { category: "Sodas", stationId: bar, items: 1 },
    ]);
    const counter = await send("category-stations", {
      branchId,
      category: "Mains",
      stationId: null,
    });
    expect((await counter.json()).categories[0]).toEqual({
      category: "Mains",
      stationId: null,
      items: 2,
    });
    await expect(
      send("category-stations", { branchId, category: "Sodas", stationId: crypto.randomUUID() }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      send("category-stations", {
        branchId: crypto.randomUUID(),
        category: "Sodas",
        stationId: bar,
      }),
    ).rejects.toMatchObject({ status: 403 });
    actor.permissions = [permissions.settingsHardwareView];
    await expect(
      send("category-stations", { branchId, category: "Sodas", stationId: bar }),
    ).rejects.toMatchObject({ status: 403 });
    await close();
  },
);
