import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ServerActor } from "@/lib/seramet-auth";
import type { TransactionState } from "@/lib/transaction-engine";
import { vatTotals } from "@/lib/vat-rules";
import { posInvoicePricing } from "@/payments/pos-invoice-components";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import {
  getConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import type { D1Database } from "@/server/database/d1";
import {
  createMigratedTestDatabase,
  migrationFiles,
  optionalIndexFile,
} from "@/server/database/sqlite-test-adapter";
import { PostgresD1Database } from "@/server/database/postgres-database";
import {
  compileSqliteMigrationForPostgres,
  postgresCompatibilityPrelude,
} from "@/server/database/postgres-migration-compiler";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import { renderDailyClosingPdf } from "@/server/daily-closing-report";
import { applyChanges, describeChanges } from "@/lib/transaction-state-changes";
import { commandRecordsCheck } from "@/server/database/command-records";
import { endOfDay } from "@/server/end-of-day";
import { tradingHours } from "@/finance/end-of-day";

/**
 * Full-day certification: one trading day at one branch, from opening float to the
 * supervisor's end-of-day close, at a realistic volume, through the same server commands the
 * till, kitchen screen, Invoices and Period Close send. The branch is set up the way a Kenyan
 * restaurant runs on Seramet: KES, Africa/Nairobi, midnight cutoff, 16% VAT included in menu
 * prices, Cash / M-Pesa / Card, and a delivery app (Glovo) whose orders are owed by the app.
 *
 * The test keeps its own ledger of what was sold and taken, computed from the order lines and
 * the tender amounts it hands over, never read back from the system, and the closed day must
 * match it to the cent. It runs on the SQLite test adapter and on the compiled PostgreSQL
 * schema through the production adapter.
 *
 * Synthetic data only, in an in-memory database. Never point this at production.
 * Set SERAMET_SIMULATION_OUT=<dir> to also write the closing PDF and a JSON summary.
 * Set SERAMET_SIMULATION_ORDERS=1000 to trade a busier day in the same hourly pattern.
 * Set SERAMET_SIMULATION_OLD_DAYS=60 to also time a sale on top of that many closed days.
 */

const tenantId = "sim-tenant";
const branchId = "sim-branch";
const businessDate = "2026-12-18";
const currency = "KES";
// 16% VAT included in menu prices, as configured in Setup Centre.
const vatRule = {
  id: "sim-vat",
  code: "VAT",
  rule_type: "TAX" as const,
  rate_bps: 1600,
  calculation_mode: "INCLUSIVE" as const,
};

/** Nairobi is UTC+3 all year. */
const at = (localTime: string, date = businessDate) => new Date(`${date}T${localTime}:00+03:00`);

// A deterministic generator so every run trades the same day.
function generator(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const menu = [
  { name: "Chicken Pilau", price: 900, station: "KITCHEN" },
  { name: "Beef Pilau", price: 900, station: "KITCHEN" },
  { name: "Chicken Biryani", price: 1000, station: "KITCHEN" },
  { name: "Coconut Fish Curry", price: 1050, station: "KITCHEN" },
  { name: "Beef Dry Fry", price: 1000, station: "KITCHEN" },
  { name: "Goat Stew", price: 950, station: "KITCHEN" },
  { name: "Grilled Chicken Breast", price: 1350, station: "KITCHEN" },
  { name: "Swahili Breakfast", price: 750, station: "KITCHEN" },
  { name: "Chapati", price: 100, station: "KITCHEN" },
  { name: "Ugali", price: 150, station: "KITCHEN" },
  { name: "Coconut Rice", price: 350, station: "KITCHEN" },
  { name: "Kachumbari", price: 150, station: "KITCHEN" },
  { name: "Beef Samosa", price: 100, station: "KITCHEN" },
  { name: "Masala Tea", price: 250, station: "KITCHEN" },
  { name: "Passion Juice", price: 400, station: "KITCHEN" },
  { name: "Soda 500ml", price: 250, station: "BAR" },
  { name: "Tusker Lager", price: 350, station: "BAR" },
  { name: "Mojito", price: 800, station: "BAR" },
  { name: "Still Water 500ml", price: 150, station: "BAR" },
  { name: "Swahili Platter (3 people)", price: 4000, station: "KITCHEN" },
];

// Orders an hour, by local hour, for an ordinary Friday.
const demand: Record<number, number> = {
  7: 6,
  8: 9,
  9: 7,
  10: 6,
  11: 9,
  12: 16,
  13: 18,
  14: 11,
  15: 7,
  16: 7,
  17: 9,
  18: 14,
  19: 18,
  20: 16,
  21: 10,
  22: 5,
};

const usualOrders = Object.values(demand).reduce((sum, orders) => sum + orders, 0);
const oldDays = Number(process.env["SERAMET_SIMULATION_OLD_DAYS"] ?? 0);
const targetOrders = Number(process.env["SERAMET_SIMULATION_ORDERS"] ?? usualOrders);
if (!Number.isInteger(targetOrders) || targetOrders < usualOrders)
  throw new Error(`SERAMET_SIMULATION_ORDERS must be a whole number from ${usualOrders}`);

/** Orders in one hour, scaled so the hours add up to exactly `targetOrders`. */
function ordersInHour(hour: number) {
  const before = (until: number) =>
    Object.entries(demand).reduce(
      (sum, [key, orders]) => (Number(key) < until ? sum + orders : sum),
      0,
    );
  const share = (orders: number) => Math.round((orders * targetOrders) / usualOrders);
  return share(before(hour + 1)) - share(before(hour));
}

type Engine = { name: string; open(): Promise<{ db: D1Database; close(): Promise<void> }> };

const engines: Engine[] = [
  {
    name: "SQLite test adapter",
    async open() {
      const db = createMigratedTestDatabase();
      return { db, close: async () => db.close() };
    },
  },
  {
    name: "compiled PostgreSQL schema (production adapter)",
    async open() {
      const postgres = new PGlite();
      await postgres.exec(postgresCompatibilityPrelude);
      for (const file of migrationFiles)
        await postgres.exec(
          compileSqliteMigrationForPostgres(
            readFileSync(resolve(process.cwd(), "migrations", file), "utf8"),
          ).sql,
        );
      await postgres.exec(
        readFileSync(resolve(process.cwd(), "migrations", optionalIndexFile), "utf8"),
      );
      const query = async (sql: string, values?: unknown[]) => {
        const result = await postgres.query(sql, values);
        return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
      };
      const db = new PostgresD1Database({
        query,
        connect: async () => ({ query, release() {} }),
      } as unknown as Pool);
      return { db, close: () => postgres.close() };
    },
  },
];

const scope = {
  tenantId,
  branchId,
  branch: branchId,
  roleIds: [] as string[],
  assignedBranchIds: [branchId],
  assignedBranches: [{ id: branchId, name: branchId }],
  branchScope: { type: "BRANCH" as const, branchId },
};
const cashierPermissions = [
  permissions.ordersCreate,
  permissions.ordersUpdate,
  permissions.paymentsCollect,
  permissions.invoicesManage,
  permissions.cashOpen,
  permissions.cashAdjust,
  permissions.paymentsRefundRequest,
].filter(Boolean);
const morningCashier: ServerActor = {
  ...scope,
  id: "sim-cashier-am",
  name: "Morning Cashier",
  role: "Cashier",
  permissions: cashierPermissions,
};
const eveningCashier: ServerActor = {
  ...scope,
  id: "sim-cashier-pm",
  name: "Evening Cashier",
  role: "Cashier",
  permissions: cashierPermissions,
};
const chef: ServerActor = {
  ...scope,
  id: "sim-chef",
  name: "Kitchen",
  role: "Chef",
  permissions: [permissions.ordersUpdate].filter(Boolean),
};
const supervisor: ServerActor = {
  ...scope,
  id: "sim-supervisor",
  name: "Supervisor",
  role: "Supervisor",
  permissions: [...allPermissionCodes],
};

async function seed(db: D1Database) {
  const stamp = "2026-12-01T00:00:00.000Z";
  const exec = (sql: string, ...values: unknown[]) =>
    db
      .prepare(sql)
      .bind(...values)
      .run();
  await exec(
    "INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
    tenantId,
    tenantId,
    "Simulation Restaurant",
    "Simulation Restaurant",
    stamp,
    stamp,
  );
  await exec(
    "INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,?,?,?,'Africa/Nairobi',0,1,'{}')",
    tenantId,
    branchId,
    "SIM",
    "Simulation Branch",
  );
  for (const user of [morningCashier, eveningCashier, chef, supervisor])
    await exec(
      "INSERT INTO users (tenant_id,id,name,active,payload_json,created_at,updated_at) VALUES (?,?,?,1,'{}',?,?)",
      tenantId,
      user.id,
      user.name,
      stamp,
      stamp,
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
      supervisor.id,
      stamp,
    );
  }
  await exec(
    "INSERT INTO tax_service_rules (tenant_id,id,branch_id,rule_type,code,name,rate_bps,calculation_mode,effective_from,active,updated_by,updated_at) VALUES (?,?,NULL,'TAX','VAT','VAT',1600,'INCLUSIVE','2026-12-01',1,?,?)",
    tenantId,
    vatRule.id,
    supervisor.id,
    stamp,
  );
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
        receivableAccountId: "receivable",
        metadata: {},
      }),
    );
  await exec(
    "INSERT INTO order_channels (tenant_id,id,code,channel_type,active,payload_json) VALUES (?,?,?,?,1,?)",
    tenantId,
    "channel-glovo",
    "GLOVO",
    "MARKETPLACE",
    JSON.stringify({
      id: "channel-glovo",
      tenantId,
      code: "GLOVO",
      displayName: "Glovo",
      channelType: "MARKETPLACE",
      enabled: true,
      requiresCustomer: false,
      requiresTable: false,
      requiresAddress: false,
      isExternallyPaid: true,
      sortOrder: 60,
      metadata: {
        useOnlinePrice: true,
        payoutAccounts: { marketplaceReceivableAccountId: "receivable" },
      },
    }),
  );
  await hydrateSeededTenantsForTests(db, {});
}

/** What the test expects, kept from its own arithmetic. All amounts in minor units. */
type Ledger = {
  invoicedMinor: number;
  vatMinor: number;
  paidAtTillMinor: number;
  appOwedMinor: number;
  tenders: Record<string, number>;
  refundsMinor: number;
  invoices: number;
  appInvoices: number;
  voidedInvoices: number;
  cancelledOrders: number;
  ordersPlaced: number;
  linesSold: Record<string, number>;
  drawers: Record<string, { floatMinor: number; cashMinor: number; outMinor: number }>;
};

for (const engine of engines) {
  describe(`full-day certification on the ${engine.name}`, () => {
    let db: D1Database;
    let closeDb: () => Promise<void>;
    let repo: D1AuthoritativeTransactionRepository;
    let command = 0;
    const timings: { action: string; ms: number }[] = [];
    const random = generator(20261218);
    const ledger: Ledger = {
      invoicedMinor: 0,
      vatMinor: 0,
      paidAtTillMinor: 0,
      appOwedMinor: 0,
      tenders: { CASH: 0, MPESA: 0, CARD: 0 },
      refundsMinor: 0,
      invoices: 0,
      appInvoices: 0,
      voidedInvoices: 0,
      cancelledOrders: 0,
      ordersPlaced: 0,
      linesSold: {},
      drawers: {},
    };
    let state: TransactionState;

    beforeAll(async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(at("06:30"));
      const opened = await engine.open();
      db = opened.db;
      closeDb = opened.close;
      await seed(db);
      repo = new D1AuthoritativeTransactionRepository(db, { requireInvoiceLedger: true });
    }, 120_000);

    afterAll(async () => {
      vi.useRealTimers();
      await closeDb?.();
      setConfigurationRepositoryForTests();
    });

    async function run(actor: ServerActor, action: string, payload: unknown) {
      command += 1;
      const started = performance.now();
      const result = await repo.commitMutation({
        actor,
        action,
        payload,
        idempotencyKey: `sim-${command}`,
        requestHash: `sim-hash-${command}`,
        correlationId: `sim-correlation-${command}`,
        changesOnly: true,
      });
      // As the server answers and a till keeps its copy: only what the command changed.
      const { changes } = result;
      const since = result.revision - 1;
      state =
        changes && state
          ? applyChanges(state, describeChanges(changes.state, changes.keys, since))
          : result.partial
            ? await repo.loadState(tenantId)
            : result.state;
      timings.push({ action, ms: performance.now() - started });
      return state;
    }

    const advance = (minutes: number) =>
      vi.setSystemTime(new Date(Date.now() + Math.round(minutes * 60_000)));
    const minor = (major: number) => Math.round(major * 100);
    const drawerFor = (actor: ServerActor) =>
      state.paymentOperations!.drawerSessions.find(
        (row) => row.employeeId === actor.id && row.status === "OPEN",
      )!;

    /** The till's own VAT-inclusive pricing for these lines (as pos.tsx sends it). */
    function pricing(lines: { unitPrice: number; quantity: number }[]) {
      const itemsMinor = lines.reduce((sum, row) => sum + minor(row.unitPrice) * row.quantity, 0);
      const vat = vatTotals([{ amountMinor: itemsMinor }], [vatRule]);
      return {
        itemsMinor,
        vatMinor: vat.reportedMinor,
        override: posInvoicePricing({
          currency,
          itemsMinor,
          taxMinor: vat.reportedMinor,
          serviceMinor: 0,
          exclusiveChargesMinor: vat.addedMinor,
        }),
      };
    }

    function pickLines(channel: string) {
      const count =
        channel === "GLOVO" ? 1 + Math.floor(random() * 2) : 1 + Math.floor(random() * 4);
      const lines = [];
      for (let index = 0; index < count; index += 1) {
        const item = menu[Math.floor(random() * menu.length)]!;
        lines.push({
          id: `line-${command}-${index}-${item.name}`,
          productId: `product-${item.name}`,
          name: item.name,
          category: "Food",
          quantity: 1 + (random() < 0.25 ? 1 : 0),
          unitPrice: item.price,
          productionStation: item.station,
        });
      }
      return lines;
    }

    async function placeOrder(
      cashier: ServerActor,
      channel: string,
      lines: ReturnType<typeof pickLines>,
      appOrderId?: string,
    ) {
      const before = new Set(state?.orders.map((row) => row.id) ?? []);
      const priced = pricing(lines);
      await run(cashier, "upsertAndSendKitchen", {
        draft: {
          tenantId,
          branchId,
          branch: branchId,
          customer: channel === "GLOVO" ? "Glovo" : "Walk-in",
          channel,
          cashier: cashier.name,
          waiter: cashier.name,
          financialOverride: priced.override,
          lines,
        },
        ...(appOrderId ? { appOrder: { externalOrderId: appOrderId } } : {}),
      });
      ledger.ordersPlaced += 1;
      return { order: state.orders.find((row) => !before.has(row.id))!, priced };
    }

    async function cook(orderId: string) {
      const order = state.orders.find((row) => row.id === orderId)!;
      for (const station of new Set(order.lines.map((row) => row.productionStation!)))
        for (const status of ["IN_PROGRESS", "READY"])
          await run(chef, "setProductionStationStatus", { orderId, station, status });
      await run(chef, "markOrderServed", { orderId });
    }

    async function bill(cashier: ServerActor, orderId: string) {
      const order = state.orders.find((row) => row.id === orderId)!;
      await run(cashier, "requestBillWithDraft", {
        orderId,
        draft: {
          tenantId,
          branchId,
          branch: branchId,
          customer: order.customer,
          channel: order.channel,
          cashier: cashier.name,
          financialOverride: {
            subtotal: order.subtotal,
            tax: order.tax,
            total: order.total,
            financialComponents: order.financialComponents,
          },
          lines: order.lines,
        },
      });
      return state.bills.find(
        (row) =>
          row.orderIds.includes(orderId) && !["VOID", "MERGED", "SPLIT"].includes(row.status),
      )!;
    }

    const references = { n: 0 };
    async function pay(
      cashier: ServerActor,
      invoiceId: string,
      method: "CASH" | "MPESA" | "CARD",
      amountMinor: number,
    ) {
      // Cash customers usually hand over a round note; the drawer keeps only the bill amount.
      const tendered =
        method === "CASH" && random() < 0.7
          ? Math.ceil(amountMinor / 50_000) * 50_000
          : amountMinor;
      references.n += 1;
      await run(cashier, "settleInvoice", {
        input: {
          tenantId,
          invoiceId,
          paymentMethodId: method.toLowerCase(),
          amount: tendered / 100,
          ...(method === "CASH"
            ? {}
            : { reference: `SIM${String(references.n).padStart(7, "0")}` }),
          cashier: cashier.name,
        },
      });
      ledger.tenders[method] = (ledger.tenders[method] ?? 0) + amountMinor;
      ledger.paidAtTillMinor += amountMinor;
      if (method === "CASH") ledger.drawers[cashier.id]!.cashMinor += amountMinor;
    }

    function recordSale(
      priced: { itemsMinor: number; vatMinor: number },
      lines: { name: string; quantity: number }[],
    ) {
      ledger.invoicedMinor += priced.itemsMinor;
      ledger.vatMinor += priced.vatMinor;
      ledger.invoices += 1;
      for (const row of lines)
        ledger.linesSold[row.name] = (ledger.linesSold[row.name] ?? 0) + row.quantity;
    }

    const chooseMethod = (): "CASH" | "MPESA" | "CARD" => {
      const roll = random();
      return roll < 0.38 ? "CASH" : roll < 0.85 ? "MPESA" : "CARD";
    };

    it(
      "trades a full day and closes it with figures that match every sale and payment",
      async () => {
        // 07:00 The morning cashier counts KES 5,000 float into the drawer.
        vi.setSystemTime(at("07:00"));
        await run(morningCashier, "openPaymentDrawer", {
          input: {
            tenantId,
            branchId,
            employeeId: morningCashier.id,
            openingFloatMinor: 500_000,
            currency,
            deviceId: `${branchId}-POS-1`,
            actor: morningCashier.name,
          },
        });
        ledger.drawers[morningCashier.id] = { floatMinor: 500_000, cashMinor: 0, outMinor: 0 };

        let cashier = morningCashier;
        let sequence = 0;
        let merges = 0;
        const pendingMerge: {
          orderId: string;
          priced: ReturnType<typeof pricing>;
          lines: ReturnType<typeof pickLines>;
        }[] = [];
        const cashReceipts: { receiptId: string; amountMinor: number; cashierId: string }[] = [];
        const events: string[] = [];

        for (let hour = 7; hour <= 22; hour += 1) {
          // 15:00 Shift change: the supervisor counts and closes the morning drawer, and the
          // evening cashier opens their own.
          if (hour === 15) {
            vi.setSystemTime(at("15:00"));
            const morning = drawerFor(morningCashier);
            const expected = ledger.drawers[morningCashier.id]!;
            const expectedMinor = expected.floatMinor + expected.cashMinor - expected.outMinor;
            expect(morning.expectedCashMinor).toBe(expectedMinor);
            await run(supervisor, "closeCashierShift", {
              drawerSessionId: morning.id,
              countedByCurrency: { KES: expectedMinor },
            });
            await run(eveningCashier, "openPaymentDrawer", {
              input: {
                tenantId,
                branchId,
                employeeId: eveningCashier.id,
                openingFloatMinor: 300_000,
                currency,
                deviceId: `${branchId}-POS-1`,
                actor: eveningCashier.name,
              },
            });
            ledger.drawers[eveningCashier.id] = { floatMinor: 300_000, cashMinor: 0, outMinor: 0 };
            cashier = eveningCashier;
            events.push(
              "15:00 shift change: morning drawer counted and closed, evening drawer opened",
            );
          }
          const orders = ordersInHour(hour);
          for (let index = 0; index < orders; index += 1) {
            sequence += 1;
            vi.setSystemTime(
              at(
                `${String(hour).padStart(2, "0")}:${String(Math.floor((60 / orders) * index)).padStart(2, "0")}`,
              ),
            );
            const roll = random();
            const channel = roll < 0.5 ? "DINE_IN" : roll < 0.88 ? "TAKEAWAY" : "GLOVO";
            const lines = pickLines(channel);

            if (channel === "GLOVO") {
              const { order, priced } = await placeOrder(
                cashier,
                "GLOVO",
                lines,
                `G-${100000 + sequence}`,
              );
              advance(12);
              await cook(order.id);
              const appBill = state.bills.find((row) => row.orderIds.includes(order.id))!;
              expect(appBill.status).toBe("PROVIDER_RECEIVABLE");
              ledger.appOwedMinor += priced.itemsMinor;
              ledger.appInvoices += 1;
              recordSale(priced, lines);
              continue;
            }

            const { order, priced } = await placeOrder(cashier, channel, lines);

            // A wrong order is cancelled before the kitchen starts on it (about 1 in 30).
            if (sequence % 30 === 7) {
              await run(supervisor, "cancelOrder", {
                orderId: order.id,
                input: { reason: "Rung up on the wrong table" },
              });
              ledger.cancelledOrders += 1;
              events.push(`${order.id} cancelled before cooking`);
              continue;
            }
            advance(channel === "DINE_IN" ? 18 : 10);
            await cook(order.id);
            advance(channel === "DINE_IN" ? 25 : 2);

            // Two tables share one bill at lunch and at dinner.
            if (
              channel === "DINE_IN" &&
              (pendingMerge.length ||
                (sequence >= 60 && merges === 0) ||
                (sequence >= 150 && merges === 1))
            ) {
              pendingMerge.push({ orderId: order.id, priced, lines });
              if (pendingMerge.length === 2) {
                merges += 1;
                const [first, second] = pendingMerge.splice(0);
                const billA = await bill(cashier, first!.orderId);
                const billB = await bill(cashier, second!.orderId);
                await run(cashier, "mergeBills", {
                  billIds: [billA.id, billB.id],
                  reason: "Customer requested one bill",
                });
                const merged = state.bills.find((row) => row.sourceBillIds?.includes(billA.id))!;
                const total = first!.priced.itemsMinor + second!.priced.itemsMinor;
                expect(minor(merged.total)).toBe(total);
                recordSale(
                  { itemsMinor: total, vatMinor: first!.priced.vatMinor + second!.priced.vatMinor },
                  [...first!.lines, ...second!.lines],
                );
                await pay(cashier, merged.id, "MPESA", total);
                for (const id of [first!.orderId, second!.orderId])
                  expect(state.orders.find((row) => row.id === id)!.status).toBe("PAID");
                events.push(`${billA.id} + ${billB.id} merged and paid by M-Pesa`);
              }
              continue;
            }

            const invoice = await bill(cashier, order.id);
            expect(minor(invoice.total)).toBe(priced.itemsMinor);
            expect(minor(invoice.tax)).toBe(priced.vatMinor);

            // A table splits its bill: part M-Pesa, the rest cash (about 1 in 25).
            if (sequence % 25 === 11 && priced.itemsMinor >= 40_000) {
              const firstPart = Math.floor(priced.itemsMinor / 2 / 100) * 100;
              await run(cashier, "splitBill", {
                billId: invoice.id,
                splits: [
                  { label: "Guest 1", amount: firstPart / 100 },
                  { label: "Guest 2", amount: (priced.itemsMinor - firstPart) / 100 },
                ],
              });
              const parts = state.bills.filter((row) => row.splitFromBillId === invoice.id);
              expect(parts).toHaveLength(2);
              recordSale(priced, lines);
              // A split invoice counts as two invoices.
              ledger.invoices += 1;
              await pay(cashier, parts[0]!.id, "MPESA", firstPart);
              await pay(cashier, parts[1]!.id, "CASH", priced.itemsMinor - firstPart);
              expect(state.orders.find((row) => row.id === order.id)!.status).toBe("PAID");
              events.push(`${invoice.id} split in two and paid by M-Pesa and cash`);
              continue;
            }

            // An item the guest did not get comes off an issued bill (about 1 in 40).
            if (sequence % 40 === 19 && lines.length > 1) {
              const removed = invoice.lines[invoice.lines.length - 1]!;
              const kept = lines.slice(0, -1);
              await run(supervisor, "voidOrder", {
                invoiceId: invoice.id,
                lineIds: [removed.id],
                reason: "Item never came out",
              });
              const corrected = state.bills.find((row) => row.replacesBillId === invoice.id)!;
              const keptPriced = pricing(kept);
              ledger.voidedInvoices += 1;
              events.push(
                `${invoice.id} line "${removed.name}" voided; corrected ${corrected.id} total ${corrected.total} tax ${corrected.tax} (expected VAT ${keptPriced.vatMinor / 100})`,
              );
              expect(minor(corrected.total)).toBe(keptPriced.itemsMinor);
              recordSale(
                { itemsMinor: minor(corrected.total), vatMinor: minor(corrected.tax) },
                kept,
              );
              const method = chooseMethod();
              await pay(cashier, corrected.id, method, minor(corrected.total));
              continue;
            }

            recordSale(priced, lines);
            const method = chooseMethod();
            await pay(cashier, invoice.id, method, priced.itemsMinor);
            const receipt = state.receipts.find((row) => row.invoiceId === invoice.id)!;
            if (method === "CASH")
              cashReceipts.push({
                receiptId: receipt.id,
                amountMinor: priced.itemsMinor,
                cashierId: cashier.id,
              });
          }

          // Cash leaves the drawer during the day.
          if (hour === 10) {
            // The cashier asks; the supervisor approves before the cash leaves the drawer.
            await run(cashier, "recordDrawerCashMovement", {
              drawerSessionId: drawerFor(cashier).id,
              type: "PAID_OUT",
              amountMinor: 120_000,
              reason: "Charcoal and gas",
            });
            const request = state.paymentOperations!.cashRequests![0]!;
            expect(request.status).toBe("PENDING");
            await run(supervisor, "decideDrawerPayout", {
              requestId: request.id,
              decision: "APPROVE",
            });
            ledger.drawers[cashier.id]!.outMinor += 120_000;
            events.push(
              "10:xx KES 1,200 paid out for charcoal and gas, approved by the supervisor",
            );
          }
          if (hour === 13 || hour === 20) {
            const drawer = ledger.drawers[cashier.id]!;
            const drop =
              Math.floor(
                (drawer.floatMinor + drawer.cashMinor - drawer.outMinor - 300_000) / 100_000,
              ) * 100_000;
            if (drop > 0) {
              await run(cashier, "recordDrawerCashMovement", {
                drawerSessionId: drawerFor(cashier).id,
                type: "CASH_DROP",
                amountMinor: drop,
                reason: "Safe drop",
              });
              drawer.outMinor += drop;
              events.push(`${hour}:xx safe drop KES ${drop / 100}`);
            }
          }
          // A guest returns a cold dish: the refund is requested, approved and paid out of the
          // drawer that took the sale. At 14:00 the whole sale, at 21:00 part of one. (M-Pesa
          // collections stay PENDING until the provider confirms them, and an unconfirmed
          // collection cannot be refunded, so the day's refunds are cash.)
          if (hour === 14 || hour === 21) {
            const target = cashReceipts.find(
              (row) => row.cashierId === cashier.id && row.amountMinor >= 30_000,
            );
            if (target) {
              const receipt = state.receipts.find((row) => row.id === target.receiptId)!;
              const amountMinor = hour === 14 ? target.amountMinor : 30_000;
              const method = "CASH";
              const refundCashier = cashier;
              await run(refundCashier, "requestRefund", {
                input: {
                  tenantId,
                  branchId,
                  branch: receipt.branch,
                  orderId: receipt.orderId,
                  invoiceId: receipt.invoiceId,
                  receiptId: receipt.id,
                  amount: amountMinor / 100,
                  method,
                  reason: "Dish sent back cold",
                  requestedBy: refundCashier.name,
                  requestKey: `sim-refund-${hour}`,
                },
              });
              const refund = state.refunds.find((row) => row.requestKey === `sim-refund-${hour}`)!;
              await run(supervisor, "approveRefund", { refundId: refund.id, branchId });
              await run(supervisor, "payOutRefund", { refundId: refund.id, branchId });
              expect(state.refunds.find((row) => row.id === refund.id)!.status).toBe("COMPLETED");
              ledger.refundsMinor += amountMinor;
              if (method === "CASH") ledger.drawers[refundCashier.id]!.outMinor += amountMinor;
              events.push(`${hour}:xx ${method} refund of KES ${amountMinor / 100} completed`);
            }
          }
        }

        // 23:30 The supervisor counts the evening drawer and closes the day.
        vi.setSystemTime(at("23:30"));
        const evening = drawerFor(eveningCashier);
        const eveningLedger = ledger.drawers[eveningCashier.id]!;
        const eveningExpected =
          eveningLedger.floatMinor + eveningLedger.cashMinor - eveningLedger.outMinor;
        expect(evening.expectedCashMinor).toBe(eveningExpected);
        const closeStarted = performance.now();
        await run(supervisor, "closeBusinessDay", {
          businessDate,
          drawerCounts: [
            { drawerSessionId: evening.id, countedByCurrency: { KES: eveningExpected } },
          ],
          confirmed: true,
        });
        const closeMs = performance.now() - closeStarted;
        const day = state.paymentOperations!.dayCloses.find(
          (row) => row.businessDate === businessDate,
        )!;
        expect(day.status).toBe("CLOSED");
        expect(ledger.ordersPlaced).toBe(targetOrders);
        const snapshot = day.snapshot!;

        // Every figure on the closed day against the test's own ledger.
        expect(snapshot.invoicedMinor).toBe(ledger.invoicedMinor);
        expect(snapshot.collectedMinor).toBe(ledger.paidAtTillMinor);
        expect(snapshot.refundsMinor).toBe(ledger.refundsMinor);
        expect(snapshot.cashVarianceMinor).toBe(0);
        expect(snapshot.taxMinor).toBe(ledger.vatMinor);
        const tenders = Object.fromEntries(
          snapshot.tenders.map((row) => [row.method, row.amountMinor]),
        );
        for (const method of ["CASH", "MPESA", "CARD"])
          expect(tenders[method] ?? 0).toBe(ledger.tenders[method]);
        // Nothing left open, nothing silently settled.
        expect(
          state.orders
            .filter(
              (row) =>
                row.businessDate === businessDate &&
                !["PAID", "CANCELLED", "SERVED", "SENT_TO_KITCHEN", "READY", "COMPLETED"].includes(
                  row.status,
                ),
            )
            .map((row) => `${row.id}:${row.status}`),
        ).toEqual([]);
        expect(
          state.bills.filter((row) => row.businessDate === businessDate && row.status === "OPEN"),
        ).toEqual([]);
        expect(snapshot.dailyReport!.drawers).toHaveLength(2);

        // The delivery app owes what its orders came to, and every app order was handed over.
        const apps = snapshot.dailyReport!.marketplace ?? [];
        expect(apps).toHaveLength(1);
        expect(apps[0]).toMatchObject({
          received: ledger.appInvoices,
          fulfilled: ledger.appInvoices,
          openOrderIds: [],
          grossMinor: ledger.appOwedMinor,
          outstandingMinor: ledger.appOwedMinor,
        });
        // Till sales plus what the app owes make up the day's sales.
        expect(ledger.paidAtTillMinor + ledger.appOwedMinor).toBe(ledger.invoicedMinor);

        // The End of day report on Period Close shows the same day.
        const reportStarted = performance.now();
        const report = endOfDay(state, {
          tenantId,
          branchId,
          branch: "Simulation Branch",
          currency,
          timeZone: "Africa/Nairobi",
          ...tradingHours(businessDate, 0),
          businessDate,
          cutoff: 0,
          methods: getConfigurationRepository().listPaymentMethods(tenantId, false),
          users: new Map(),
        });
        const reportMs = performance.now() - reportStarted;
        const [sales, byMethod] = report.sections.Summary;
        const figure = (rows: typeof sales.rows, label: string) =>
          rows.find((row) => row[0] === label)?.at(-1);
        expect(figure(sales!.rows, "Total billed (gross sales + deliveries)")).toEqual({
          minor: ledger.invoicedMinor,
        });
        expect(figure(sales!.rows, "Less: sales returns")).toEqual({ minor: ledger.refundsMinor });
        for (const [label, minorUnits] of [
          ["Cash", ledger.tenders["CASH"]],
          ["M-Pesa", ledger.tenders["MPESA"]],
          ["Card", ledger.tenders["CARD"]],
          ["Owed by delivery apps", ledger.appOwedMinor],
        ] as const)
          expect(figure(byMethod!.rows, label)).toEqual({ minor: minorUnits });

        // The end-of-day PDF renders from the closed day.
        const pdf = await renderDailyClosingPdf(snapshot);
        expect(pdf.byteLength).toBeGreaterThan(2_000);

        // After the close: a late sale on the closed date is not filed under it.
        vi.setSystemTime(at("23:45"));
        let lateOutcome: string;
        try {
          await run(eveningCashier, "upsertAndSendKitchen", {
            draft: {
              tenantId,
              branchId,
              branch: branchId,
              customer: "Walk-in",
              channel: "TAKEAWAY",
              cashier: eveningCashier.name,
              financialOverride: pricing([{ unitPrice: 250, quantity: 1 }]).override,
              lines: [
                {
                  id: "late-line",
                  productId: "product-Soda",
                  name: "Soda 500ml",
                  category: "Drinks",
                  quantity: 1,
                  unitPrice: 250,
                  productionStation: "BAR",
                },
              ],
            },
          });
          const late = state.orders[state.orders.length - 1]!;
          lateOutcome = `accepted with business date ${late.businessDate}`;
        } catch (error) {
          lateOutcome = `refused: ${error instanceof Error ? error.message : String(error)}`;
        }
        const closedAgain = state.paymentOperations!.dayCloses.find(
          (row) => row.businessDate === businessDate,
        )!;
        // Whatever happens to the late sale, the closed day's figures never change.
        expect(closedAgain.status).toBe("CLOSED");
        expect(closedAgain.snapshot!.invoicedMinor).toBe(ledger.invoicedMinor);

        // Next morning 07:05: a sale belongs to the next trading day.
        vi.setSystemTime(at("07:05", "2026-12-19"));
        await run(morningCashier, "openPaymentDrawer", {
          input: {
            tenantId,
            branchId,
            employeeId: morningCashier.id,
            openingFloatMinor: 500_000,
            currency,
            deviceId: `${branchId}-POS-1`,
            actor: morningCashier.name,
          },
        });
        const { order: morningOrder } = await placeOrder(morningCashier, "TAKEAWAY", [
          {
            id: "next-day-line",
            productId: "product-Masala Tea",
            name: "Masala Tea",
            category: "Drinks",
            quantity: 1,
            unitPrice: 250,
            productionStation: "KITCHEN",
          },
        ]);
        expect(morningOrder.businessDate).toBe("2026-12-19");

        // Results for the certification record.
        const sorted = timings.map((row) => row.ms).sort((a, b) => a - b);
        const percentile = (p: number) =>
          sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
        const summary = {
          engine: engine.name,
          businessDate,
          ordersPlaced: ledger.ordersPlaced,
          tillInvoices: ledger.invoices - ledger.appInvoices,
          appOrders: ledger.appInvoices,
          cancelledOrders: ledger.cancelledOrders,
          lineVoids: ledger.voidedInvoices,
          commands: timings.length,
          expected: {
            salesKES: ledger.invoicedMinor / 100,
            vatKES: ledger.vatMinor / 100,
            takenAtTillKES: ledger.paidAtTillMinor / 100,
            owedByAppKES: ledger.appOwedMinor / 100,
            refundsKES: ledger.refundsMinor / 100,
            tendersKES: Object.fromEntries(
              Object.entries(ledger.tenders).map(([k, v]) => [k, v / 100]),
            ),
          },
          closed: {
            invoicedKES: snapshot.invoicedMinor / 100,
            settledKES: snapshot.settledMinor / 100,
            collectedKES: snapshot.collectedMinor / 100,
            netRevenueKES: snapshot.netRevenueMinor / 100,
            taxKES: snapshot.taxMinor / 100,
            refundsKES: snapshot.refundsMinor / 100,
            cashVarianceKES: snapshot.cashVarianceMinor / 100,
            invoiceCount: snapshot.invoiceCount,
            receiptCount: snapshot.receiptCount,
            tenders: snapshot.tenders,
          },
          marketplace: snapshot.dailyReport!.marketplace ?? [],
          cashMovements: snapshot
            .dailyReport!.cashMovements.filter((row) => row.type !== "SALE")
            .map((row) => [row.type, row.amountMinor / 100]),
          lateSaleAfterClose: lateOutcome,
          nextDayOrderBusinessDate: morningOrder.businessDate,
          timingMs: {
            p50: Math.round(percentile(50)),
            p95: Math.round(percentile(95)),
            max: Math.round(sorted[sorted.length - 1]!),
            closeBusinessDay: Math.round(closeMs),
            endOfDayReport: Math.round(reportMs),
            stateMB: Math.round(JSON.stringify(state).length / 104_857.6) / 10,
          },
          events,
        };
        console.log(JSON.stringify(summary, null, 2));
        const out = process.env["SERAMET_SIMULATION_OUT"];
        if (out) {
          mkdirSync(out, { recursive: true });
          const slug = engine.name.startsWith("SQLite") ? "sqlite" : "postgres";
          writeFileSync(resolve(out, `full-day-${slug}.json`), JSON.stringify(summary, null, 2));
          writeFileSync(resolve(out, `full-day-${slug}-closing-report.pdf`), pdf);
        }
      },
      900_000 * Math.ceil(targetOrders / usualOrders),
    );

    // Everyday commands work on a selection of the records (TD-445-COMMAND-TIME-GROWS). Every
    // command in these tests is also run on all of them, and any difference fails the test.
    it("still knows everything about closed days, days later", async () => {
      const reruns: string[] = [];
      commandRecordsCheck.fellBack = (action, error) =>
        reruns.push(`${action}: ${(error as Error).message}`);
      try {
        const closed = state;
        const oldAppOrder = closed.orders.find((row) => row.externalSource)!;
        const oldBill = closed.bills.find((row) => row.status === "PAID")!;
        const oldOrder = closed.orders.find((row) => row.id === oldBill.orderIds[0])!;
        expect({
          app: oldAppOrder?.externalSource?.externalOrderId,
          bill: oldBill?.id,
          order: oldOrder?.id,
        }).toEqual({
          app: expect.any(String),
          bill: expect.any(String),
          order: expect.any(String),
        });
        const highest = (rows: { id: string }[]) =>
          Math.max(...rows.map((row) => Number(/(\d+)$/.exec(row.id)?.[1] ?? 0)));

        // Eleven idle days, then an ordinary sale paid in two parts.
        vi.setSystemTime(at("10:00", "2026-12-30"));
        const { order } = await placeOrder(eveningCashier, "Takeaway", pickLines("Takeaway"));
        expect(highest([order])).toBe(highest(closed.orders) + 1);
        await cook(order.id);
        const invoice = await bill(eveningCashier, order.id);
        expect(highest([invoice])).toBe(highest(closed.bills) + 1);
        const settle = (invoiceId: string, amount: number, reference: string) =>
          run(eveningCashier, "settleInvoice", {
            input: {
              tenantId,
              invoiceId,
              paymentMethodId: "mpesa",
              amount,
              reference,
              cashier: eveningCashier.name,
            },
          });
        await settle(invoice.id, 100, "LATER00001");
        await settle(invoice.id, invoice.total - 100, "LATER00002");
        expect(state.bills.find((row) => row.id === invoice.id)!.status).toBe("PAID");
        expect(reruns).toEqual([]);

        // An old reference with a character the database cannot compare is still found, weeks on.
        const sell = async (reference: string) => {
          const sale = await placeOrder(eveningCashier, "Takeaway", pickLines("Takeaway"));
          await cook(sale.order.id);
          const due = await bill(eveningCashier, sale.order.id);
          await settle(due.id, due.total, reference);
        };
        await sell("BANK?1\u00e9 23");
        const noted = await db
          .prepare("SELECT payload_json FROM tenant_state_read_models WHERE tenant_id = ?")
          .bind(tenantId)
          .first<{ payload_json: string }>();
        expect(
          (JSON.parse(noted!.payload_json) as { unusualCodes: Record<string, string[]> })
            .unusualCodes["payments:transactions"],
        ).toHaveLength(1);
        vi.setSystemTime(at("10:00", "2027-01-20"));
        await sell("LATER00009");
        expect(reruns).toEqual([]);
        // The same code, written another way, cannot pay a second bill.
        await expect(sell("bank-123")).rejects.toThrow(/already paid/);

        // A finished bill cannot be paid again, a closed day's order cannot change, and an app
        // order number from a closed day is still recognised.
        const orders = state.orders.length;
        await expect(settle(oldBill.id, 100, "LATER00003")).rejects.toThrow();
        const editedLines = [...oldOrder.lines, ...pickLines("Takeaway")];
        await expect(
          run(eveningCashier, "requestBillWithDraft", {
            orderId: oldOrder.id,
            draft: {
              tenantId,
              branchId,
              branch: branchId,
              customer: oldOrder.customer,
              channel: oldOrder.channel,
              cashier: eveningCashier.name,
              financialOverride: pricing(editedLines).override,
              lines: editedLines,
            },
          }),
        ).rejects.toThrow();
        await run(eveningCashier, "upsertAndSendKitchen", {
          draft: {
            tenantId,
            branchId,
            branch: branchId,
            customer: "Glovo",
            channel: "GLOVO",
            cashier: eveningCashier.name,
            waiter: eveningCashier.name,
            financialOverride: pricing(pickLines("GLOVO")).override,
            lines: pickLines("GLOVO"),
          },
          appOrder: {
            externalOrderId: oldAppOrder.externalSource!.externalOrderId.toLowerCase(),
          },
        }).catch(() => undefined);
        expect((await repo.loadState(tenantId)).orders).toHaveLength(orders);

        // Nothing stored for the closed day changed.
        const after = await repo.loadState(tenantId);
        for (const key of ["orders", "bills", "payments", "receipts"] as const) {
          const now = new Map(after[key].map((row) => [row.id, row] as const));
          for (const row of closed[key])
            if (row.id !== order.id) expect(now.get(row.id)).toEqual(row);
        }
      } finally {
        delete commandRecordsCheck.fellBack;
      }
    }, 300_000);

    // Off unless asked for: it stores thousands of orders. Copies the closed day over and over, a
    // day later each time, then sells on top (TD-445-COMMAND-TIME-GROWS).
    it.runIf(oldDays > 0)(
      "sells as quickly on top of many closed days",
      async () => {
        const trade = async (orders: number) => {
          const from = timings.length;
          for (let index = 0; index < orders; index += 1) {
            const { order } = await placeOrder(eveningCashier, "Takeaway", pickLines("Takeaway"));
            await cook(order.id);
            const invoice = await bill(eveningCashier, order.id);
            await run(eveningCashier, "settleInvoice", {
              input: {
                tenantId,
                invoiceId: invoice.id,
                paymentMethodId: "mpesa",
                amount: invoice.total,
                reference: `OLDDAYS${String(timings.length).padStart(5, "0")}`,
                cashier: eveningCashier.name,
              },
            });
          }
          const taken = timings
            .slice(from)
            .map(({ ms }) => ms)
            .sort((a, b) => a - b);
          return {
            p50: Math.round(taken[taken.length >> 1]!),
            p95: Math.round(taken[Math.floor(taken.length * 0.95)]!),
          };
        };
        const before = await trade(20);

        const { results } = await db
          .prepare(
            `SELECT * FROM authoritative_records WHERE tenant_id = ?
             AND entity_type NOT LIKE 'system:%' AND created_at < '2026-12-19'
             AND entity_type NOT IN ('state:root','state:inventory','state:recipes','state:employees',
               'payments:accounts','payments:closingPolicies','payments:reconciliationRules',
               'state:cashDrawers','payments:drawerSessions')`,
          )
          .bind(tenantId)
          .all<Record<string, string | number | null>>();
        const day = results!;
        const insert = (rows: unknown[][]) =>
          db.batch(
            rows.map((values) =>
              db
                .prepare(
                  `INSERT INTO authoritative_records (tenant_id, entity_type, entity_id, branch_id,
                   business_date, status, payload_json, version, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .bind(...values),
            ),
          );
        for (let copy = 1; copy <= oldDays; copy += 1) {
          // Later days have higher numbers and dates; a uuid is changed in its first group.
          const later = (value: string | number | null) =>
            typeof value !== "string"
              ? value
              : value
                  .replace(
                    /\b([A-Z][A-Z0-9]*-|SIM)(\d{5,})\b/g,
                    (_, prefix: string, digits: string) =>
                      prefix + String(Number(digits) + copy * 10_000).padStart(digits.length, "0"),
                  )
                  .replace(/\b[0-9a-f]{8}(?=-[0-9a-f]{4}-[0-9a-f]{4}-)/g, (group) =>
                    ((parseInt(group, 16) + copy) >>> 0).toString(16).padStart(8, "0"),
                  )
                  .replace(/\b2026-\d\d-\d\d(?=T|\b)/g, (date) =>
                    new Date(Date.parse(`${date}T00:00:00Z`) + (copy + 12) * 86_400_000)
                      .toISOString()
                      .slice(0, 10),
                  );
          const rows = day.map((row) => [
            row["tenant_id"],
            row["entity_type"],
            later(row["entity_id"]!),
            row["branch_id"],
            later(row["business_date"]!),
            row["status"],
            later(row["payload_json"]!),
            1,
            later(row["created_at"]!),
            later(row["updated_at"]!),
          ]);
          for (let index = 0; index < rows.length; index += 500)
            await insert(rows.slice(index, index + 500));
        }
        // Stored behind the app's back, so the next command has to work out the last numbers again.
        await db
          .prepare("UPDATE tenant_state_read_models SET payload_json = '{}' WHERE tenant_id = ?")
          .bind(tenantId)
          .run();
        // A new request has read nothing yet.
        repo = new D1AuthoritativeTransactionRepository(db, { requireInvoiceLedger: true });
        vi.setSystemTime(new Date(Date.now() + (oldDays + 3) * 86_400_000));
        const reruns: string[] = [];
        commandRecordsCheck.fellBack = (action, error) =>
          reruns.push(`${action}: ${(error as Error).message}`);
        const after = await trade(20).finally(() => delete commandRecordsCheck.fellBack);
        expect(reruns).toEqual([]);
        // What a till loads when it opens, against everything.
        const firstLoad = async (load: () => Promise<TransactionState | undefined>) => {
          const from = performance.now();
          const state = await load();
          return {
            ms: Math.round(performance.now() - from),
            mb: Math.round(JSON.stringify(state).length / 10_000) / 100,
            orders: state!.orders.length,
          };
        };
        const till = await firstLoad(() => repo.loadOpenRecords(tenantId));
        const whole = await firstLoad(() => repo.loadState(tenantId));
        expect(till.mb).toBeLessThan(whole.mb / 5);
        const stored = await db
          .prepare(
            "SELECT COUNT(*) AS n FROM authoritative_records WHERE tenant_id = ? AND entity_type = 'state:orders'",
          )
          .bind(tenantId)
          .first<{ n: number }>();
        const out = process.env["SERAMET_SIMULATION_OUT"];
        if (out)
          writeFileSync(
            resolve(out, `old-days-${engine.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.json`),
            JSON.stringify(
              { oldDays, orders: Number(stored!.n), before, after, firstLoad: { till, whole } },
              null,
              2,
            ),
          );
      },
      1_800_000,
    );
  });
}
