import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { ServerActor } from "@/lib/seramet-auth";
import { TransactionEngine, type TransactionState } from "@/lib/transaction-engine";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import { businessDateForTimestamp } from "@/lib/business-date";

// Recipe stock consumption through the same server commands the till sends. An order that uses
// several stock items, or one item in more than one line, must settle and post each item once
// (it used to fail: the stock movement index allowed one movement per order).

let db: SqliteD1TestDatabase;
let repo: D1AuthoritativeTransactionRepository;
let businessDate = "";
let command = 0;
const tenantId = `stock-${randomUUID()}`;
const branchId = "day-branch";

const base = {
  tenantId,
  branchId,
  branch: branchId,
  roleIds: [] as string[],
  assignedBranchIds: [branchId],
  assignedBranches: [{ id: branchId, name: branchId }],
  branchScope: { type: "BRANCH" as const, branchId },
};
const cashier: ServerActor = {
  ...base,
  id: "day-cashier",
  name: "Brian Cashier",
  role: "Cashier",
  permissions: [
    permissions.ordersCreate,
    permissions.ordersUpdate,
    permissions.paymentsCollect,
    permissions.invoicesManage,
    permissions.cashOpen,
    permissions.cashAdjust,
    permissions.paymentsRefundRequest,
  ].filter(Boolean),
};
const chef: ServerActor = {
  ...base,
  id: "day-chef",
  name: "Grace Chef",
  role: "Chef",
  permissions: [permissions.ordersUpdate].filter(Boolean),
};
const supervisor: ServerActor = {
  ...base,
  id: "day-supervisor",
  name: "Peter Supervisor",
  role: "Manager",
  permissions: [...allPermissionCodes],
};

async function run(actor: ServerActor, action: string, payload: unknown) {
  command += 1;
  const result = await repo.commitMutation({
    actor,
    action,
    payload,
    idempotencyKey: `day-${command}`,
    requestHash: `day-hash-${command}`,
    correlationId: `day-correlation-${command}`,
  });
  return result.state;
}

const line = (name: string, unitPrice: number, quantity: number, station = "KITCHEN") => ({
  id: `line-${name}-${randomUUID()}`,
  productId: `product-${name}`,
  name,
  category: "Food",
  quantity,
  unitPrice,
  productionStation: station,
});

function draft(
  channel: string,
  lines: TransactionState["orders"][number]["lines"],
  customer = "Walk-in",
) {
  return { tenantId, branchId, branch: branchId, customer, channel, cashier: cashier.id, lines };
}

/** Till: Place Order (saves the order and sends it to the kitchen). */
async function placeOrder(channel: string, lines: ReturnType<typeof line>[]) {
  const before = (await repo.loadState(tenantId)).orders.map((order) => order.id);
  const state = await run(cashier, "upsertAndSendKitchen", { draft: draft(channel, lines) });
  return state.orders.find((order) => !before.includes(order.id))!;
}

/** Kitchen screen: Start, Ready, Served on every station of the order. */
async function cook(orderId: string) {
  const order = (await repo.loadState(tenantId)).orders.find((row) => row.id === orderId)!;
  // Lines with no production station (NONE) never appear on a kitchen screen.
  const stations = [...new Set(order.lines.map((row) => row.productionStation!))].filter(
    (station) => station && station.trim().toUpperCase() !== "NONE",
  );
  for (const station of stations)
    for (const status of ["IN_PROGRESS", "READY"])
      await run(chef, "setProductionStationStatus", { orderId, station, status });
  await run(chef, "markOrderServed", { orderId });
}

/** Till: Bill (moves the order to Invoices as unpaid). */
async function bill(orderId: string) {
  const state = await repo.loadState(tenantId);
  const order = state.orders.find((row) => row.id === orderId)!;
  const next = await run(cashier, "requestBillWithDraft", {
    orderId,
    draft: draft(order.channel, order.lines, order.customer),
  });
  return next.bills.find((row) => row.orderIds.includes(orderId))!;
}

/** Invoices: Settle with one method. Amount in major units, as the dialog sends it. */
function settle(invoiceId: string, paymentMethodId: string, amount: number, reference?: string) {
  return run(cashier, "settleInvoice", {
    input: {
      tenantId,
      invoiceId,
      paymentMethodId,
      amount,
      ...(reference ? { reference } : {}),
      cashier: "name typed in the browser",
    },
  });
}

const minor = (major: number) => Math.round(major * 100);
const drawerOf = (state: TransactionState) =>
  state.paymentOperations!.drawerSessions.find((row) => row.branchId === branchId)!;

beforeEach(async () => {
  db = createMigratedTestDatabase();
  command = 0;
  const stamp = new Date().toISOString();
  businessDate = businessDateForTimestamp(stamp, "Africa/Nairobi", 240);
  const exec = (sql: string, ...values: unknown[]) =>
    db
      .prepare(sql)
      .bind(...values)
      .run();
  await exec(
    "INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
    tenantId,
    tenantId,
    "Day Grill",
    "Day Grill",
    stamp,
    stamp,
  );
  await exec(
    "INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,?,?,?,'Africa/Nairobi',240,1,'{}')",
    tenantId,
    branchId,
    "WEST",
    "Westlands",
  );
  for (const user of [cashier, chef, supervisor])
    await exec(
      "INSERT INTO users (tenant_id,id,name,active,payload_json,created_at,updated_at) VALUES (?,?,?,1,'{}',?,?)",
      tenantId,
      user.id,
      user.name,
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
      supervisor.id,
      stamp,
    );
  }
  const methods = [
    { id: "cash", code: "CASH", displayName: "Cash", category: "CASH", requiresReference: false },
    {
      id: "mpesa",
      code: "MPESA",
      displayName: "M-Pesa",
      category: "DIGITAL_WALLET",
      requiresReference: true,
    },
    { id: "card", code: "CARD", displayName: "Card", category: "CARD", requiresReference: true },
  ];
  for (const [index, method] of methods.entries())
    await exec(
      "INSERT INTO payment_methods (tenant_id,id,code,category,active,payload_json) VALUES (?,?,?,?,1,?)",
      tenantId,
      method.id,
      method.code,
      method.category,
      JSON.stringify({
        ...method,
        tenantId,
        enabled: true,
        sortOrder: index + 1,
        requiresCustomer: false,
        supportsRefund: true,
        supportsSplit: true,
        metadata: {},
      }),
    );
  // Stock: a store for the branch, rice and chicken, and recipes that use them.
  await exec(
    "INSERT INTO warehouses (tenant_id,id,branch_id,code,name,active,payload_json) VALUES (?,?,?,?,?,1,'{}')",
    tenantId,
    "store",
    branchId,
    "MAIN",
    "Main store",
  );
  for (const [id, sku, name] of [
    ["item-rice", "RICE", "Rice"],
    ["item-chicken", "CHICKEN", "Chicken"],
  ] as const)
    await exec(
      "INSERT INTO inventory_items (tenant_id,id,sku,name,unit,active,payload_json) VALUES (?,?,?,?,'kg',1,'{}')",
      tenantId,
      id,
      sku,
      name,
    );
  const record = (entityType: string, id: string, payload: Record<string, unknown>) =>
    exec(
      `INSERT INTO authoritative_records (tenant_id,entity_type,entity_id,branch_id,payload_json,version,created_at,updated_at)
       VALUES (?,?,?,?,?,1,?,?)`,
      tenantId,
      entityType,
      id,
      (payload["branchId"] as string | undefined) ?? null,
      JSON.stringify({ id, ...payload }),
      stamp,
      stamp,
    );
  for (const [sku, name, averageCost] of [
    ["RICE", "Rice", 180],
    ["CHICKEN", "Chicken", 650],
  ] as const)
    await record("state:inventory", `INV-${sku}`, {
      tenantId,
      branchId,
      branch: branchId,
      sku,
      name,
      category: "Dry store",
      stock: 100,
      par: 10,
      unit: "kg",
      averageCost,
      supplier: "Supplier",
      updatedAt: stamp,
    });
  await record("state:recipes", "RCP-PILAU", {
    tenantId,
    productId: "product-PILAU",
    dish: "PILAU",
    yieldLabel: "1 plate",
    ingredients: [{ sku: "RICE", quantity: 0.25 }],
    updatedAt: stamp,
  });
  await record("state:recipes", "RCP-BIRIANI", {
    tenantId,
    productId: "product-BIRIANI",
    dish: "BIRIANI",
    yieldLabel: "1 plate",
    ingredients: [
      { sku: "RICE", quantity: 0.2 },
      { sku: "CHICKEN", quantity: 0.3 },
    ],
    updatedAt: stamp,
  });
  await hydrateSeededTenantsForTests(db, {});
  // Ledger posting on, as in production.
  repo = new D1AuthoritativeTransactionRepository(db, { requireInvoiceLedger: true });
});

afterEach(() => {
  vi.useRealTimers();
  db?.close();
  setConfigurationRepositoryForTests();
});

describe("recipe stock consumption", () => {
  it("settles an order that uses several stock items and posts each item once", async () => {
    await run(cashier, "openPaymentDrawer", {
      input: {
        tenantId,
        branchId,
        employeeId: cashier.id,
        openingFloatMinor: 500_000,
        currency: "KES",
        deviceId: "till-1",
        actor: cashier.name,
      },
    });
    // Two PILAU lines (same recipe twice) and a BIRIANI (two ingredients).
    const order = await placeOrder("TAKEAWAY", [
      line("PILAU", 800, 1),
      line("PILAU", 800, 2),
      line("BIRIANI", 950, 1),
    ]);
    await cook(order.id);
    const invoice = await bill(order.id);
    const settled = await settle(invoice.id, "cash", invoice.total);
    expect(settled.bills.find((row) => row.id === invoice.id)!.paymentStatus).toBe("PAID");

    const movements = settled.stockMovements.filter(
      (row) => row.type === "SALE_CONSUMPTION" && row.sourceId === order.id,
    );
    expect(movements.map((row) => row.sku).sort()).toEqual(["CHICKEN", "RICE"]);
    const rice = movements.find((row) => row.sku === "RICE")!;
    const chicken = movements.find((row) => row.sku === "CHICKEN")!;
    expect(rice.quantity).toBeCloseTo(-(0.25 * 3 + 0.2), 6);
    expect(chicken.quantity).toBeCloseTo(-0.3, 6);
    expect(rice.reference).toBe(`${order.id}:RICE`);
    expect(settled.inventory.find((row) => row.sku === "RICE")!.stock).toBeCloseTo(99.05, 6);
    expect(settled.inventory.find((row) => row.sku === "CHICKEN")!.stock).toBeCloseTo(99.7, 6);

    // The inventory ledger keeps the order as the source of both movements.
    const ledger = await db
      .prepare(
        "SELECT item_id, source_id FROM inventory_movements WHERE tenant_id=? AND movement_type='SALE_CONSUMPTION' ORDER BY item_id",
      )
      .bind(tenantId)
      .all<{ item_id: string; source_id: string }>();
    expect(ledger.results).toEqual([
      { item_id: "item-chicken", source_id: order.id },
      { item_id: "item-rice", source_id: order.id },
    ]);

    // Replaying the settlement posts nothing more.
    const again = await repo.commitMutation({
      actor: cashier,
      action: "settleInvoice",
      payload: {
        input: {
          tenantId,
          invoiceId: invoice.id,
          paymentMethodId: "cash",
          amount: invoice.total,
          cashier: "name typed in the browser",
        },
      },
      idempotencyKey: `day-${command}`,
      requestHash: `day-hash-${command}`,
      correlationId: `day-correlation-${command}`,
    });
    expect(again.duplicate).toBe(true);
    expect(
      (await repo.loadState(tenantId)).stockMovements.filter((row) => row.sourceId === order.id),
    ).toHaveLength(2);
  });

  it("receives a purchase order with several lines", async () => {
    const state = await repo.loadState(tenantId);
    const stamp = new Date().toISOString();
    state.purchaseOrders.push({
      id: "PO-00001",
      tenantId,
      branchId,
      branch: branchId,
      supplier: "Supplier",
      status: "APPROVED",
      createdAt: stamp,
      expectedAt: stamp,
      createdBy: supervisor.id,
      approvedBy: supervisor.id,
      lines: [
        { sku: "RICE", name: "Rice", quantity: 10, receivedQuantity: 0, unit: "kg", unitCost: 180 },
        {
          sku: "CHICKEN",
          name: "Chicken",
          quantity: 5,
          receivedQuantity: 0,
          unit: "kg",
          unitCost: 650,
        },
      ],
      total: 5_050,
    });
    const received = TransactionEngine.receivePurchaseOrder(
      state,
      "PO-00001",
      { RICE: 4, CHICKEN: 5 },
      supervisor.name,
    );
    const rest = TransactionEngine.receivePurchaseOrder(
      received,
      "PO-00001",
      { RICE: 6 },
      supervisor.name,
    );
    const receipts = rest.stockMovements.filter((row) => row.sourceId === "PO-00001");
    expect(receipts).toHaveLength(3);
    expect(new Set(receipts.map((row) => row.reference)).size).toBe(3);
    await repo.saveState(rest, supervisor, "Purchase order receipt");
    const stored = await repo.loadState(tenantId);
    expect(stored.stockMovements.filter((row) => row.sourceId === "PO-00001")).toHaveLength(3);
    expect(stored.inventory.find((row) => row.sku === "RICE")!.stock).toBeCloseTo(110, 6);
  });
});
