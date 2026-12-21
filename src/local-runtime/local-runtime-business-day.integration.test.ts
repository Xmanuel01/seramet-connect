import { bootstrapVerified } from "@/testing/verified-bootstrap";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import {
  configureTransactionRecordIdNamespace,
  type TransactionState,
} from "@/lib/transaction-engine";
import type { ServerActor } from "@/lib/seramet-auth";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { createLocalCore, CREDENTIAL_SECRET, type LocalCore } from "@/local-runtime/core";
import { checkDatabaseIntegrity } from "@/local-runtime/database";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { createSecretStore } from "@/local-runtime/secret-store";
import {
  CLOUD_URL,
  createCloudFixture,
  type CloudFixture,
} from "@/testing/local-runtime-cloud-fixture";

/**
 * Phase 3 certification: the same commands give the same money on the till as in the cloud,
 * and a whole offline trading day (restarts, retried requests after lost responses, holds,
 * cancellations, cash with change) reconciles to the shilling with nothing lost or doubled.
 */

vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

let cloud: CloudFixture;
let core: LocalCore;
let directory: string;

function openCore() {
  const paths = resolveRuntimePaths(directory);
  return createLocalCore({
    config: parseRuntimeConfig({ environment: "test", cloudBaseUrl: CLOUD_URL }),
    paths,
    logger: silentLogger,
    migrationsDirectory: resolve(process.cwd(), "migrations"),
    fetch: cloud.fetch,
    secrets: createSecretStore(paths.secrets, { protection: "file-permissions" }),
  });
}

const menu = [
  { name: "NYAMA", price: 1200, station: "KITCHEN" },
  { name: "PILAU", price: 800, station: "KITCHEN" },
  { name: "BIRIANI", price: 950, station: "KITCHEN" },
  { name: "JUICE", price: 250, station: "BAR" },
  { name: "CHAI", price: 120, station: "BAR" },
] as const;

const channels = ["DINE_IN", "TAKEAWAY", "DELIVERY"] as const;

/** A deterministic pseudo-random sequence, so the day is the same on every run. */
function sequence(seed: number) {
  let value = seed;
  return () => {
    value = (value * 1_103_515_245 + 12_345) % 2_147_483_648;
    return value / 2_147_483_648;
  };
}

// Each basket holds distinct items. Two lines that consume the same stock in one order trip the
// existing one-movement-per-order index in the cloud and on the till alike (KI-370-STOCK-REFERENCE).
function lines(random: () => number, prefix: string) {
  const count = 1 + Math.floor(random() * 3);
  const start = Math.floor(random() * menu.length);
  return Array.from({ length: count }, (_, index) => {
    const item = menu[(start + index) % menu.length]!;
    return {
      id: `line-${prefix}-${index}`,
      productId: `menu-${item.name.toLowerCase()}`,
      name: item.name,
      category: item.station === "BAR" ? "Drinks" : "Food",
      quantity: 1 + Math.floor(random() * 3),
      unitPrice: item.price,
      productionStation: item.station,
    };
  });
}

function draft(channel: string, cashier: string, orderLines: ReturnType<typeof lines>) {
  return {
    tenantId: cloud.tenantId,
    branchId: cloud.branchId,
    branch: cloud.branchId,
    customer: "Walk-in",
    channel,
    cashier,
    lines: orderLines,
  };
}

function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
}

beforeEach(async () => {
  cloud = await createCloudFixture();
  directory = mkdtempSync(join(tmpdir(), "seramet-runtime-day-"));
  core = openCore();
  core.secrets.set(CREDENTIAL_SECRET, cloud.credential);
  await bootstrapVerified(core, {
    database: core.database,
    client: core.cloudClient(CLOUD_URL)!,
    cloudBaseUrl: CLOUD_URL,
    logger: silentLogger,
  });
});

afterEach(() => {
  try {
    core?.close();
  } catch {
    // Already closed by the test.
  }
  cloud?.close();
  rmSync(directory, { recursive: true, force: true });
  configureTransactionRecordIdNamespace(undefined);
  setConfigurationRepositoryForTests();
});

describe("cloud and local parity", () => {
  it("prices, bills and settles the same commands to the same amounts", async () => {
    const random = sequence(7);
    const baskets = Array.from({ length: 6 }, (_, index) => ({
      channel: channels[index % channels.length]!,
      lines: lines(random, `parity-${index}`),
    }));

    // The cloud runs the commands first, as it does today.
    const cloudActor: ServerActor = { ...cloud.manager };
    let cloudState: TransactionState | undefined;
    const cloudCommit = async (action: string, payload: unknown) => {
      configureTransactionRecordIdNamespace(undefined);
      const key = randomUUID();
      const result = await cloud.cloudRepository.commitMutation({
        actor: cloudActor,
        action,
        payload,
        idempotencyKey: `cloud-${key}`,
        requestHash: `cloud-${key}`,
        correlationId: `cloud-${key}`,
      });
      cloudState = result.state;
      return result;
    };
    const drawer = (deviceId: string) => ({
      input: {
        tenantId: cloud.tenantId,
        branchId: cloud.branchId,
        employeeId: "user-peter",
        openingFloatMinor: 500_000,
        currency: "KES",
        deviceId,
        actor: "Peter Supervisor",
      },
    });
    await cloudCommit("openPaymentDrawer", drawer("cloud-till"));
    const cloudTotals: Array<{ subtotal: number; tax: number; total: number; paid: number }> = [];
    for (const basket of baskets) {
      const placed = await cloudCommit("upsertAndSendKitchen", {
        draft: draft(basket.channel, "user-peter", basket.lines),
      });
      const orderId = placed.orderId!;
      const order = cloudState!.orders.find((row) => row.id === orderId)!;
      await cloudCommit("requestBillWithDraft", {
        orderId,
        draft: draft(order.channel, "user-peter", order.lines as never),
      });
      const bill = cloudState!.bills.find((row) => row.orderIds.includes(orderId))!;
      await cloudCommit("settleInvoice", {
        input: {
          tenantId: cloud.tenantId,
          invoiceId: bill.id,
          paymentMethodId: "cash",
          amount: bill.total,
        },
      });
      const settled = cloudState!.bills.find((row) => row.id === bill.id)!;
      cloudTotals.push({
        subtotal: settled.subtotal,
        tax: settled.tax,
        total: settled.total,
        paid: settled.paid,
      });
    }

    // The till runs the same commands under local authority.
    cloud.network.offline = true;
    core.authority.grant({ actorId: "user-peter", reason: "Parity run" });
    const session = await core.auth.signInWithPin({ userId: "user-peter", pin: "7391" });
    const actor = core.auth.authenticate(session.token);
    await core.transactions.execute({
      actor,
      action: "openPaymentDrawer",
      payload: drawer(cloud.hardwareDeviceId),
      idempotencyKey: `command:${randomUUID()}`,
    });
    const localTotals: typeof cloudTotals = [];
    for (const basket of baskets) {
      const placed = await core.transactions.execute({
        actor,
        action: "upsertAndSendKitchen",
        payload: { draft: draft(basket.channel, actor.id, basket.lines) },
        idempotencyKey: `command:${randomUUID()}`,
      });
      const orderId = placed.orderId!;
      const order = placed.state.orders.find((row) => row.id === orderId)!;
      const billed = await core.transactions.execute({
        actor,
        action: "requestBillWithDraft",
        payload: { orderId, draft: draft(order.channel, actor.id, order.lines as never) },
        idempotencyKey: `command:${randomUUID()}`,
      });
      const bill = billed.state.bills.find((row) => row.orderIds.includes(orderId))!;
      const settled = await core.transactions.execute({
        actor,
        action: "settleInvoice",
        payload: {
          input: {
            tenantId: cloud.tenantId,
            invoiceId: bill.id,
            paymentMethodId: "cash",
            amount: bill.total,
          },
        },
        idempotencyKey: `command:${randomUUID()}`,
      });
      const after = settled.state.bills.find((row) => row.id === bill.id)!;
      localTotals.push({
        subtotal: after.subtotal,
        tax: after.tax,
        total: after.total,
        paid: after.paid,
      });
    }
    expect(localTotals).toEqual(cloudTotals);
    expect(localTotals.every((row) => row.paid === row.total && row.total > 0)).toBe(true);
  });
});

describe("a full offline trading day", () => {
  it("reconciles every order, payment and event after restarts and retried requests", async () => {
    const random = sequence(20_261_219);
    const ORDERS = 120;
    cloud.network.offline = true;
    core.authority.grant({ actorId: "user-peter", reason: "Business day simulation" });
    const amina = (await core.auth.signInWithPin({ userId: "user-amina", pin: "4826" })).token;
    const peter = (await core.auth.signInWithPin({ userId: "user-peter", pin: "7391" })).token;

    const timings: number[] = [];
    let commits = 0;
    let replays = 0;
    let restarts = 0;
    const run = async (token: string, action: string, payload: unknown, key?: string) => {
      const actor = core.auth.authenticate(token);
      const started = performance.now();
      const result = await core.transactions.execute({
        actor,
        action,
        payload,
        idempotencyKey: key ?? `command:${randomUUID()}`,
      });
      timings.push(performance.now() - started);
      if (!result.duplicate) commits += 1;
      return result;
    };

    await run(amina, "openPaymentDrawer", {
      input: {
        tenantId: cloud.tenantId,
        branchId: cloud.branchId,
        employeeId: "user-amina",
        openingFloatMinor: 500_000,
        currency: "KES",
        deviceId: cloud.hardwareDeviceId,
        actor: "Amina Cashier",
      },
    });

    const expected = { settled: new Map<string, number>(), cancelled: new Set<string>() };
    const held: string[] = [];
    for (let index = 0; index < ORDERS; index += 1) {
      // Restart the till every 30 orders, as a power cut or an update would.
      if (index > 0 && index % 30 === 0) {
        core.close();
        core = openCore();
        restarts += 1;
      }
      const channel = channels[index % channels.length]!;
      const basket = lines(random, `day-${index}`);
      const roll = random();
      if (roll < 0.08) {
        const placed = await run(amina, "holdOrder", {
          draft: draft(channel, "user-amina", basket),
        });
        held.push(placed.orderId!);
        continue;
      }
      // A lost response: the till retries with the same key and must not take a second order.
      const key = `command:${randomUUID()}`;
      const placed = await run(
        amina,
        "upsertAndSendKitchen",
        { draft: draft(channel, "user-amina", basket) },
        key,
      );
      if (roll > 0.9) {
        const again = await run(
          amina,
          "upsertAndSendKitchen",
          { draft: draft(channel, "user-amina", basket) },
          key,
        );
        expect(again.duplicate).toBe(true);
        expect(again.orderId).toBe(placed.orderId);
        replays += 1;
      }
      const orderId = placed.orderId!;
      if (roll >= 0.08 && roll < 0.14) {
        await run(peter, "cancelOrder", { orderId, input: { reason: "Guest left" } });
        expected.cancelled.add(orderId);
        continue;
      }
      const order = placed.state.orders.find((row) => row.id === orderId)!;
      const billed = await run(amina, "requestBillWithDraft", {
        orderId,
        draft: draft(order.channel, "user-amina", order.lines as never),
      });
      const bill = billed.state.bills.find((row) => row.orderIds.includes(orderId))!;
      const settleKey = `command:${randomUUID()}`;
      const tendered = bill.total + (roll > 0.7 ? 500 : 0);
      const settlePayload = {
        input: {
          tenantId: cloud.tenantId,
          invoiceId: bill.id,
          paymentMethodId: "cash",
          amount: tendered,
        },
      };
      await run(amina, "settleInvoice", settlePayload, settleKey);
      if (roll > 0.85) {
        const again = await run(amina, "settleInvoice", settlePayload, settleKey);
        expect(again.duplicate).toBe(true);
        replays += 1;
      }
      expected.settled.set(bill.id, bill.total);
    }
    // Held orders come back and are sold before closing.
    for (const orderId of held) {
      await run(amina, "releaseHeldOrder", { orderId });
    }

    const { state } = await core.transactions.readState(core.auth.authenticate(peter));
    // Orders: every taken order exists once, with an installation-scoped number.
    const ids = state.orders.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => /^ORD-L[0-9A-Z]{7}-\d{5}$/.test(id))).toBe(true);
    expect(state.orders.length).toBe(ORDERS);
    for (const orderId of expected.cancelled)
      expect(state.orders.find((row) => row.id === orderId)!.status).toBe("CANCELLED");
    // Money: each settled bill is paid exactly once and the cash collected equals the bills.
    let billed = 0;
    for (const [billId, total] of expected.settled) {
      const bill = state.bills.find((row) => row.id === billId)!;
      expect(bill.paymentStatus).toBe("PAID");
      expect(bill.paid).toBe(total);
      const payments = state.payments.filter((row) => row.invoiceId === billId);
      expect(payments).toHaveLength(1);
      expect(payments[0]!.amount).toBe(total);
      billed += total;
    }
    const collected = state.payments
      .filter((row) => expected.settled.has(row.invoiceId))
      .reduce((sum, row) => sum + row.amount, 0);
    expect(collected).toBe(billed);
    expect(
      state.receipts.filter((row) => state.bills.some((bill) => bill.id === row.invoiceId)).length,
    ).toBe(expected.settled.size);

    // Stock: recipe consumption posted once per order, in the transaction state and in the
    // relational inventory ledger, with no unmapped movement.
    const consumption = state.stockMovements.filter(
      (row) => row.type === "SALE_CONSUMPTION" && row.sku === "RICE",
    );
    expect(consumption.length).toBeGreaterThan(0);
    let expectedRice = 0;
    for (const order of state.orders.filter((row) => row.inventoryPostedAt)) {
      const plates = order.lines
        .filter((row) => row.productId === "menu-pilau")
        .reduce((sum, row) => sum + row.quantity, 0);
      const posted = consumption
        .filter((row) => (row.sourceId ?? row.reference) === order.id)
        .reduce((sum, row) => sum - row.quantity, 0);
      expect(posted).toBeCloseTo(plates * 0.25, 6);
      expectedRice += plates * 0.25;
    }
    const rice = state.inventory.find((row) => row.sku === "RICE")!;
    expect(rice.stock).toBeCloseTo(1_000 - expectedRice, 6);
    const ledger = core.database.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM inventory_movements WHERE tenant_id=? AND item_id='item-rice'",
      cloud.tenantId,
    );
    expect(ledger?.n).toBe(consumption.length);
    // Every movement found its branch, item and warehouse locally. (The test restaurant has no
    // inventory accounting mapping, which the cloud reports the same way: INVENTORY_ACCOUNT_MAPPING_MISSING.)
    const unmapped = core.database.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM inventory_data_quality_issues WHERE tenant_id=? AND issue_code LIKE 'LEGACY_MOVEMENT%'",
      cloud.tenantId,
    );
    expect(unmapped?.n).toBe(0);

    // Outbox: one held upload per committed command, numbered without gaps, with its events.
    const outbound = core.database.all<{ local_sequence: number; upload_status: string }>(
      "SELECT local_sequence, upload_status FROM local_outbound_commands ORDER BY local_sequence",
    );
    expect(outbound).toHaveLength(commits);
    expect(outbound.map((row) => row.local_sequence)).toEqual(
      Array.from({ length: commits }, (_, index) => index + 1),
    );
    expect(outbound.every((row) => row.upload_status === "HELD")).toBe(true);
    const events = core.database.all<{ sequence: number }>(
      "SELECT sequence FROM domain_events WHERE tenant_id=? ORDER BY sequence",
      cloud.tenantId,
    );
    expect(new Set(events.map((row) => row.sequence)).size).toBe(events.length);
    expect(events.length).toBeGreaterThanOrEqual(commits);
    // Documents are recorded unfiscalised, never with an invented tax authority number.
    const documents = core.database.all<{ fiscal_status: string }>(
      "SELECT fiscal_status FROM local_documents",
    );
    expect(documents.every((row) => row.fiscal_status === "NOT_SUBMITTED")).toBe(true);
    // The database is intact after three restarts.
    expect(checkDatabaseIntegrity(core.database).ok).toBe(true);
    expect(restarts).toBe(3);
    expect(replays).toBeGreaterThan(0);

    const summary = {
      orders: ORDERS,
      commits,
      replays,
      restarts,
      settledBills: expected.settled.size,
      cancelled: expected.cancelled.size,
      held: held.length,
      cashKes: billed,
      riceConsumedKg: Number(expectedRice.toFixed(2)),
      stockMovements: consumption.length,
      commandMsP50: Number(percentile(timings, 0.5).toFixed(1)),
      commandMsP95: Number(percentile(timings, 0.95).toFixed(1)),
      commandMsMax: Number(Math.max(...timings).toFixed(1)),
    };
    // Measurements for the certification report (docs/hybrid/phase-3/RESOURCE_BENCHMARKS.md).
    const resultsFile = process.env["SERAMET_BUSINESS_DAY_RESULTS"];
    if (resultsFile) writeFileSync(resultsFile, JSON.stringify(summary, null, 2));
  }, 300_000);
});
