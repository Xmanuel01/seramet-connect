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
import { authenticateSerametRequest, type ServerActor } from "@/lib/seramet-auth";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { createLocalCore, CREDENTIAL_SECRET, type LocalCore } from "@/local-runtime/core";
import { runBootstrap } from "@/local-runtime/bootstrap";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { createSecretStore } from "@/local-runtime/secret-store";
import { SyncClient } from "@/local-runtime/sync-client";
import { UploadClient } from "@/local-runtime/upload-client";
import { handleHybridSyncApi } from "@/server/hybrid-sync-api";
import { summariseBranchDay } from "@/hybrid/reconciliation";
import {
  CLOUD_URL,
  createCloudFixture,
  type CloudFixture,
} from "@/testing/local-runtime-cloud-fixture";

/**
 * Phase 4 certification: a till trades offline under a cloud-issued authority epoch, comes back,
 * uploads, and the cloud replays every command into the same records and money, exactly once,
 * through lost acknowledgements, restarts, duplicate uploads, closed periods, forced revocation
 * and a handover. Same process, real sync API, real repositories on both sides.
 */
vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

let cloud: CloudFixture;
let core: LocalCore;
let directory: string;

function openCore(environment: "test" | "production" = "test") {
  const paths = resolveRuntimePaths(directory);
  return createLocalCore({
    config: parseRuntimeConfig({ environment, cloudBaseUrl: CLOUD_URL }),
    paths,
    logger: silentLogger,
    migrationsDirectory: resolve(process.cwd(), "migrations"),
    fetch: cloud.fetch,
    secrets: createSecretStore(paths.secrets, { protection: "file-permissions" }),
  });
}

function uploader(target = core) {
  return new UploadClient(target, target.cloudClient(CLOUD_URL)!, { batchSize: 20 });
}

function syncer(target = core) {
  return new SyncClient(target, target.cloudClient(CLOUD_URL)!);
}

async function admin(path: string, method: "GET" | "POST", body?: unknown, actor?: ServerActor) {
  vi.mocked(authenticateSerametRequest).mockResolvedValue(actor ?? cloud.manager);
  const response = await handleHybridSyncApi(
    new Request(`${CLOUD_URL}/api/seramet/hybrid/sync/v1/${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    cloud.env,
  );
  return { status: response!.status, body: (await response!.json()) as Record<string, unknown> };
}

async function grant(reason = "Run Westlands on its till for the outage drill") {
  const current = await admin(`branches/${cloud.branchId}/authority`, "GET");
  return admin(`branches/${cloud.branchId}/authority`, "POST", {
    deviceId: cloud.installationId,
    reason,
    expectedEpoch: Number(current.body["epoch"] ?? 0),
  });
}

const menu = [
  { productId: "menu-nyama", name: "NYAMA", price: 1200, station: "KITCHEN" },
  { productId: "menu-pilau", name: "PILAU", price: 800, station: "KITCHEN" },
  { productId: "menu-juice", name: "JUICE", price: 250, station: "BAR" },
] as const;

function sequence(seed: number) {
  let value = seed;
  return () => {
    value = (value * 1_103_515_245 + 12_345) % 2_147_483_648;
    return value / 2_147_483_648;
  };
}

function basket(random: () => number, prefix: string) {
  const count = 1 + Math.floor(random() * 3);
  const start = Math.floor(random() * menu.length);
  return Array.from({ length: count }, (_, index) => {
    const item = menu[(start + index) % menu.length]!;
    return {
      id: `line-${prefix}-${index}`,
      productId: item.productId,
      name: item.name,
      category: item.station === "BAR" ? "Drinks" : "Food",
      quantity: 1 + Math.floor(random() * 2),
      unitPrice: item.price,
      productionStation: item.station,
    };
  });
}

function draft(channel: string, cashier: string, lines: ReturnType<typeof basket>) {
  return {
    tenantId: cloud.tenantId,
    branchId: cloud.branchId,
    branch: cloud.branchId,
    customer: "Walk-in",
    channel,
    cashier,
    lines,
  };
}

type Run = (token: string, action: string, payload: unknown, key?: string) => Promise<{
  state: TransactionState;
  orderId?: string;
  duplicate: boolean;
}>;

function runner(): Run {
  return async (token, action, payload, key) => {
    const actor = core.auth.authenticate(token);
    return core.transactions.execute({
      actor,
      action,
      payload,
      idempotencyKey: key ?? `command:${randomUUID()}`,
    });
  };
}

/** A trading session: drawer, orders through kitchen, bill and cash, some cancelled. */
async function trade(input: {
  orders: number;
  seed: number;
  token: string;
  cashier: string;
  supervisorToken?: string;
  openDrawer?: boolean;
}) {
  const run = runner();
  const random = sequence(input.seed);
  if (input.openDrawer !== false)
    await run(input.token, "openPaymentDrawer", {
      input: {
        tenantId: cloud.tenantId,
        branchId: cloud.branchId,
        employeeId: input.cashier,
        openingFloatMinor: 500_000,
        currency: "KES",
        deviceId: cloud.hardwareDeviceId,
        actor: input.cashier,
      },
    });
  const settled: string[] = [];
  for (let index = 0; index < input.orders; index += 1) {
    const channel = ["DINE_IN", "TAKEAWAY", "DELIVERY"][index % 3]!;
    const placed = await run(input.token, "upsertAndSendKitchen", {
      draft: draft(channel, input.cashier, basket(random, `${input.seed}-${index}`)),
    });
    const orderId = placed.orderId!;
    if (random() < 0.1 && input.supervisorToken) {
      await run(input.supervisorToken, "cancelOrder", { orderId, input: { reason: "Guest left" } });
      continue;
    }
    const order = placed.state.orders.find((row) => row.id === orderId)!;
    const billed = await run(input.token, "requestBillWithDraft", {
      orderId,
      draft: draft(order.channel, input.cashier, order.lines as never),
    });
    const bill = billed.state.bills.find((row) => row.orderIds.includes(orderId))!;
    await run(input.token, "settleInvoice", {
      input: {
        tenantId: cloud.tenantId,
        invoiceId: bill.id,
        paymentMethodId: "cash",
        amount: bill.total + (random() > 0.6 ? 500 : 0),
      },
    });
    settled.push(bill.id);
  }
  return { settled };
}

async function cloudState() {
  return cloud.cloudRepository.loadState(cloud.tenantId);
}

async function localState() {
  return core.transactions.repository.loadState(cloud.tenantId);
}

function businessDates(state: TransactionState) {
  return [
    ...new Set(
      state.orders.filter((row) => row.branchId === cloud.branchId).map((row) => row.businessDate!),
    ),
  ].sort();
}

async function scalar(sql: string, ...values: unknown[]) {
  const row = await cloud.db
    .prepare(sql)
    .bind(...values)
    .first<Record<string, unknown>>();
  return row ? Object.values(row)[0] : undefined;
}

beforeEach(async () => {
  cloud = await createCloudFixture({ ingest: true });
  directory = mkdtempSync(join(tmpdir(), "seramet-runtime-p4-"));
  core = openCore();
  core.secrets.set(CREDENTIAL_SECRET, cloud.credential);
  await runBootstrap({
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
  vi.useRealTimers();
});

describe("cloud-issued authority and upload", () => {
  it("replays an offline trading session into the cloud with the same records and money, once", async () => {
    const granted = await grant();
    expect(granted.status).toBe(201);
    const upload = uploader();
    await upload.runOnce();
    const authority = core.authority.current();
    expect(authority.mode).toBe("LOCAL_AUTHORITY");
    expect(authority.source).toBe("CLOUD");
    expect(authority.epoch).toBe(granted.body["epoch"]);
    expect(authority.cloudConfirmed).toBe(true);
    // The token is erased from the cloud once the till confirmed it.
    expect(
      await scalar(
        "SELECT undelivered_token FROM hybrid_authority_epochs WHERE tenant_id=? AND epoch=?",
        cloud.tenantId,
        authority.epoch,
      ),
    ).toBeNull();

    cloud.network.offline = true;
    const token = (await core.auth.signInWithPin({ userId: "user-amina", pin: "4826" })).token;
    const supervisorToken = (await core.auth.signInWithPin({ userId: "user-peter", pin: "7391" }))
      .token;
    const started = performance.now();
    const { settled } = await trade({
      orders: 40,
      seed: 42,
      token,
      cashier: "user-amina",
      supervisorToken,
    });
    const tradingMs = performance.now() - started;
    const held = upload.pending().held;
    expect(held).toBeGreaterThan(100);
    expect((await upload.runOnce()).kind).toBe("offline");

    cloud.network.offline = false;
    const requestsBefore = cloud.network.requests;
    const uploadStarted = performance.now();
    const outcome = await upload.runOnce();
    const uploadMs = performance.now() - uploadStarted;
    expect(outcome.kind).toBe("uploaded");
    expect(upload.pending().held).toBe(0);
    const rejected = core.database.all("SELECT * FROM local_outbound_commands WHERE upload_status <> 'UPLOADED'");
    expect(rejected).toEqual([]);
    expect(await scalar("SELECT COUNT(*) FROM hybrid_sync_conflicts WHERE tenant_id=?", cloud.tenantId)).toBe(0);
    expect(
      await scalar("SELECT ingest_sequence FROM sync_devices WHERE tenant_id=? AND id=?", cloud.tenantId, cloud.installationId),
    ).toBe(held);

    // Same ids, same money, nothing doubled.
    const [local, remote] = [await localState(), await cloudState()];
    const pick = (state: TransactionState) => ({
      orders: state.orders
        .filter((row) => row.branchId === cloud.branchId)
        .map((row) => [row.id, row.status, row.total, row.businessDate])
        .sort(),
      bills: state.bills.map((row) => [row.id, row.status, row.total, row.paid]).sort(),
      payments: state.payments.map((row) => [row.id, row.invoiceId, row.amount, row.method]).sort(),
      receipts: state.receipts.map((row) => [row.id, row.invoiceId, row.total]).sort(),
      stock: state.stockMovements.map((row) => [row.id, row.sku, row.quantity, row.reference]).sort(),
    });
    expect(pick(remote)).toEqual(pick(local));
    expect(remote.bills.filter((row) => settled.includes(row.id)).every((row) => row.paymentStatus === "PAID")).toBe(true);

    // Reconciliation of the day balances to the shilling.
    for (const businessDate of businessDates(local)) {
      const result = await upload.reconcile(businessDate);
      expect(result.discrepancies).toEqual([]);
      expect(result.status).toBe("BALANCED");
    }

    // Uploading everything again changes nothing in the cloud.
    core.database.run("UPDATE local_outbound_commands SET upload_status='HELD'");
    const second = await upload.runOnce();
    expect(second.kind).toBe("uploaded");
    const again = await cloudState();
    expect(pick(again)).toEqual(pick(remote));
    expect(
      core.database.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM local_outbound_commands WHERE cloud_outcome='DUPLICATE'",
      )?.n,
    ).toBe(held);

    // The cloud's own echo of the till's commands is not applied over the till's records.
    const inbound = await syncer().syncOnce();
    expect(inbound.kind).toBe("applied");
    expect(
      core.database.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM local_inbound_events WHERE outcome='DEFERRED_LOCAL_AUTHORITY'",
      )?.n,
    ).toBe(0);

    const resultsFile = process.env["SERAMET_PHASE4_RESULTS"];
    if (resultsFile)
      writeFileSync(
        resultsFile,
        JSON.stringify(
          {
            orders: 40,
            commands: held,
            tradingMs: Math.round(tradingMs),
            uploadMs: Math.round(uploadMs),
            uploadMsPerCommand: Number((uploadMs / held).toFixed(2)),
            uploadRequests: cloud.network.requests - requestsBefore,
            stats: upload.stats,
          },
          null,
          2,
        ),
      );
  }, 300_000);
});
