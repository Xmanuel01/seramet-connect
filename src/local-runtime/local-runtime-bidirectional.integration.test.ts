import { bootstrapVerified } from "@/testing/verified-bootstrap";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import {
  configureTransactionRecordIdNamespace,
  type TransactionState,
} from "@/lib/transaction-engine";
import { authenticateSerametRequest, type ServerActor } from "@/lib/seramet-auth";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { createLocalCore, CREDENTIAL_SECRET, type LocalCore } from "@/local-runtime/core";
import { createBackup, restoreBackup } from "@/local-runtime/backup";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { createSecretStore } from "@/local-runtime/secret-store";
import { SyncClient } from "@/local-runtime/sync-client";
import { commandDelegator, UploadClient } from "@/local-runtime/upload-client";
import { handleHybridSyncApi } from "@/server/hybrid-sync-api";
import { PaymentOrchestrator } from "@/payments/payment-orchestrator";
import { hydrateTenantConfiguration } from "@/server/database/authoritative-configuration";
import { hybridClosingBlockers } from "@/server/hybrid-operations-store";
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
/** The till's route to the cloud; tests swap it to lose responses or fail mid-upload. */
let route: typeof fetch;

function openCore(environment: "test" | "production" = "test") {
  const paths = resolveRuntimePaths(directory);
  return createLocalCore({
    config: parseRuntimeConfig({ environment, cloudBaseUrl: CLOUD_URL }),
    paths,
    logger: silentLogger,
    migrationsDirectory: resolve(process.cwd(), "migrations"),
    fetch: (input, init) => route(input, init),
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

type Run = (
  token: string,
  action: string,
  payload: unknown,
  key?: string,
) => Promise<{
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
  /** Held orders, served marks and a cash refund, for the full-session test. */
  extras?: boolean;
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
  const held: string[] = [];
  const settle = async (orderId: string, state: TransactionState) => {
    const order = state.orders.find((row) => row.id === orderId)!;
    const billed = await run(input.token, "requestBillWithDraft", {
      orderId,
      draft: draft(order.channel, input.cashier, order.lines as never),
    });
    const bill = billed.state.bills.find((row) => row.orderIds.includes(orderId))!;
    const paid = await run(input.token, "settleInvoice", {
      input: {
        tenantId: cloud.tenantId,
        invoiceId: bill.id,
        paymentMethodId: "cash",
        amount: bill.total + (random() > 0.6 ? 500 : 0),
      },
    });
    settled.push(bill.id);
    return paid.state;
  };
  for (let index = 0; index < input.orders; index += 1) {
    const channel = ["DINE_IN", "TAKEAWAY", "DELIVERY"][index % 3]!;
    if (input.extras && index % 9 === 4) {
      // A held order (a table that will order more later), released and paid at the end.
      const parked = await run(input.token, "holdOrder", {
        draft: draft(channel, input.cashier, basket(random, `${input.seed}-${index}`)),
      });
      held.push(parked.orderId!);
      continue;
    }
    const placed = await run(input.token, "upsertAndSendKitchen", {
      draft: draft(channel, input.cashier, basket(random, `${input.seed}-${index}`)),
    });
    const orderId = placed.orderId!;
    if (random() < 0.1 && input.supervisorToken) {
      await run(input.supervisorToken, "cancelOrder", { orderId, input: { reason: "Guest left" } });
      continue;
    }
    if (input.extras && index % 5 === 0) await run(input.token, "markOrderServed", { orderId });
    if (input.extras) {
      await settle(orderId, placed.state);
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
  let last: TransactionState | undefined;
  for (const orderId of held) {
    const released = await run(input.token, "releaseHeldOrder", { orderId });
    const sent = await run(input.token, "sendToKitchen", { orderId }).catch(() => released);
    last = await settle(orderId, sent.state);
  }
  let refunded: string | undefined;
  if (input.extras && input.supervisorToken && settled.length) {
    // A cash refund: requested by the cashier, approved and paid out by the supervisor.
    const state = last ?? (await localStateOf());
    const receipt = state.receipts.find((row) => row.invoiceId === settled[0])!;
    const requested = await run(input.token, "requestRefund", {
      input: {
        tenantId: cloud.tenantId,
        branchId: cloud.branchId,
        branch: receipt.branch,
        orderId: receipt.orderId,
        invoiceId: receipt.invoiceId,
        receiptId: receipt.id,
        amount: 200,
        method: "CASH",
        reason: "Dish sent back cold",
        requestedBy: input.cashier,
        requestKey: `refund-${input.seed}`,
      },
    });
    refunded = requested.state.refunds.find((row) => row.invoiceId === receipt.invoiceId)!.id;
    await run(input.supervisorToken, "approveRefund", {
      refundId: refunded,
      branchId: cloud.branchId,
    });
    await run(input.supervisorToken, "payOutRefund", { refundId: refunded });
  }
  return { settled, held, refunded };
}

async function localStateOf() {
  return core.transactions.repository.loadState(cloud.tenantId);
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
  route = cloud.fetch;
  directory = mkdtempSync(join(tmpdir(), "seramet-runtime-p4-"));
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
  vi.useRealTimers();
});

describe("deployment stage", () => {
  it("refuses to hand a branch to its hub before the PILOT stage, and allows it after", async () => {
    await cloud.db
      .prepare(
        `UPDATE feature_flags SET configuration_json = json_set(configuration_json,
           '$.branches[0].stage', 'SHADOW') WHERE tenant_id = ? AND key = 'hybrid.deployment.v1'`,
      )
      .bind(cloud.tenantId)
      .run();
    const refused = await grant();
    expect(refused.status).toBe(403);
    expect(refused.body["code"]).toBe("DEPLOYMENT_STAGE");
    await cloud.db
      .prepare(
        `UPDATE feature_flags SET configuration_json = json_set(configuration_json,
           '$.branches[0].stage', 'PILOT') WHERE tenant_id = ? AND key = 'hybrid.deployment.v1'`,
      )
      .bind(cloud.tenantId)
      .run();
    expect((await grant()).status).toBe(201);
  });
});

describe("Phase 6 operational workflows on the hub", () => {
  // Delivery dispatch and rider settlement need rider staff, attendance and an own-delivery
  // channel that this fixture does not configure; they are covered by the shared engine's tests
  // (src/delivery, src/payments) but not yet on the hub (docs/hybrid/phase-6/TEST_RESULTS.md).
  it("runs kitchen production and a supervisor shift close offline, then balances", async () => {
    expect((await grant("Phase 6 workflow certification")).status).toBe(201);
    const upload = uploader();
    await upload.runOnce();
    cloud.network.offline = true;
    const { token, supervisorToken } = await signIn();
    const run = runner();
    const opened = await run(token, "openPaymentDrawer", {
      input: {
        tenantId: cloud.tenantId,
        branchId: cloud.branchId,
        employeeId: "user-amina",
        openingFloatMinor: 200_000,
        currency: "KES",
        deviceId: cloud.hardwareDeviceId,
        actor: "user-amina",
      },
    });
    const drawer = opened.state.paymentOperations!.drawerSessions.find(
      (row) => row.status === "OPEN",
    )!;
    const lines = basket(sequence(7), "p6-kitchen");
    const placed = await run(token, "upsertAndSendKitchen", {
      draft: draft("DINE_IN", "user-amina", lines),
    });
    const orderId = placed.orderId!;
    // Kitchen and bar production on each station of the order.
    for (const station of [...new Set(lines.map((line) => line.productionStation))])
      for (const status of ["IN_PROGRESS", "READY"])
        await run(token, "setProductionStationStatus", { orderId, station, status });
    const served = await run(token, "markOrderServed", { orderId });
    const order = served.state.orders.find((row) => row.id === orderId)!;
    const billed = await run(token, "requestBillWithDraft", {
      orderId,
      draft: draft("DINE_IN", "user-amina", order.lines as never),
    });
    const bill = billed.state.bills.find((row) => row.orderIds.includes(orderId))!;
    await run(token, "settleInvoice", {
      input: {
        tenantId: cloud.tenantId,
        invoiceId: bill.id,
        paymentMethodId: "cash",
        amount: bill.total,
      },
    });
    const state = await localStateOf();
    const expected = state.paymentOperations!.drawerSessions.find((row) => row.id === drawer.id)!;
    const closed = await run(supervisorToken!, "closeCashierShift", {
      drawerSessionId: drawer.id,
      countedByCurrency: { KES: expected.currencyBalances.KES!.expectedCashMinor },
    });
    expect(
      closed.state.paymentOperations!.drawerSessions.find((row) => row.id === drawer.id)!.status,
    ).toBe("CLOSED");

    cloud.network.offline = false;
    expect((await upload.runOnce()).kind).toBe("uploaded");
    expect(upload.pending().held).toBe(0);
    expect(
      await scalar("SELECT COUNT(*) FROM hybrid_sync_conflicts WHERE tenant_id=?", cloud.tenantId),
    ).toBe(0);
    const remote = await cloudState();
    const cloudOrder = remote.orders.find((row) => row.id === orderId)!;
    expect(cloudOrder.total).toBe(order.total);
    expect(remote.bills.find((row) => row.id === bill.id)!.paymentStatus).toBe("PAID");
    expect(
      remote.paymentOperations!.drawerSessions.find((row) => row.id === drawer.id)!.status,
    ).toBe("CLOSED");
    for (const businessDate of businessDates(await localState())) {
      const result = await upload.reconcile(businessDate);
      expect(result.discrepancies).toEqual([]);
      expect(result.status).toBe("BALANCED");
    }
  }, 120_000);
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
    const {
      settled,
      held: parked,
      refunded,
    } = await trade({
      orders: 40,
      seed: 42,
      token,
      cashier: "user-amina",
      supervisorToken,
      extras: true,
    });
    expect(parked.length).toBeGreaterThan(0);
    expect(refunded).toBeDefined();
    const tradingMs = performance.now() - started;
    const held = upload.pending().held;
    expect(held).toBeGreaterThan(100);
    expect((await upload.runOnce()).kind).toBe("offline");

    cloud.network.offline = false;
    const requestsBefore = cloud.network.requests;
    const uploadStarted = performance.now();
    const cpuBefore = process.cpuUsage();
    // Count cloud database statements prepared during the upload (each runs once).
    const realPrepare = cloud.db.prepare.bind(cloud.db);
    let statements = 0;
    cloud.db.prepare = ((query: string) => {
      statements += 1;
      return realPrepare(query);
    }) as typeof cloud.db.prepare;
    const outcome = await upload.runOnce();
    const uploadMs = performance.now() - uploadStarted;
    // Till and cloud share this process in the test, so this is an upper bound for either.
    const uploadCpu = process.cpuUsage(cpuBefore);
    const rssMb = Math.round(process.memoryUsage().rss / 1_048_576);
    cloud.db.prepare = realPrepare;
    // An idle till with nothing to send: requests per pass.
    const idleBefore = cloud.network.requests;
    expect((await upload.runOnce()).kind).toBe("idle");
    const idleRequests = cloud.network.requests - idleBefore;
    expect(outcome.kind).toBe("uploaded");
    expect(upload.pending().held).toBe(0);
    const rejected = core.database.all(
      "SELECT * FROM local_outbound_commands WHERE upload_status <> 'UPLOADED'",
    );
    expect(rejected).toEqual([]);
    expect(
      await scalar("SELECT COUNT(*) FROM hybrid_sync_conflicts WHERE tenant_id=?", cloud.tenantId),
    ).toBe(0);
    expect(
      await scalar(
        "SELECT ingest_sequence FROM sync_devices WHERE tenant_id=? AND id=?",
        cloud.tenantId,
        cloud.installationId,
      ),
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
      stock: state.stockMovements
        .map((row) => [row.id, row.sku, row.quantity, row.reference])
        .sort(),
    });
    expect(pick(remote)).toEqual(pick(local));
    expect(
      remote.bills
        .filter((row) => settled.includes(row.id))
        .every((row) => row.paymentStatus === "PAID"),
    ).toBe(true);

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
            cloudStatements: statements,
            cloudStatementsPerCommand: Number((statements / held).toFixed(1)),
            idleRequestsPerPass: idleRequests,
            uploadCpuMs: Math.round((uploadCpu.user + uploadCpu.system) / 1000),
            processRssMb: rssMb,
            localDatabaseBytes: core.database.get<{ n: number }>(
              "SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()",
            )?.n,
            stats: upload.stats,
          },
          null,
          2,
        ),
      );
  }, 300_000);
});

async function signIn() {
  const token = (await core.auth.signInWithPin({ userId: "user-amina", pin: "4826" })).token;
  const supervisorToken = (await core.auth.signInWithPin({ userId: "user-peter", pin: "7391" }))
    .token;
  return { token, supervisorToken };
}

/** Grant, confirm, go offline and trade; returns how many commands wait for upload. */
async function offlineSession(orders: number, seed: number) {
  expect((await grant()).status).toBe(201);
  await uploader().runOnce();
  expect(core.authority.current().cloudConfirmed).toBe(true);
  cloud.network.offline = true;
  const { token, supervisorToken } = await signIn();
  const traded = await trade({ orders, seed, token, cashier: "user-amina", supervisorToken });
  return { ...traded, held: uploader().pending().held, token, supervisorToken };
}

function picked(state: TransactionState) {
  return {
    orders: state.orders
      .filter((row) => row.branchId === cloud.branchId)
      .map((row) => [row.id, row.status, row.total, row.businessDate])
      .sort(),
    bills: state.bills.map((row) => [row.id, row.status, row.total, row.paid]).sort(),
    payments: state.payments.map((row) => [row.id, row.invoiceId, row.amount, row.method]).sort(),
    stock: state.stockMovements.map((row) => [row.id, row.sku, row.quantity]).sort(),
  };
}

async function ingestSequence() {
  return Number(
    await scalar(
      "SELECT ingest_sequence FROM sync_devices WHERE tenant_id=? AND id=?",
      cloud.tenantId,
      cloud.installationId,
    ),
  );
}

async function openConflicts() {
  const listed = await admin("conflicts?status=OPEN", "GET");
  return (listed.body["conflicts"] as Array<Record<string, unknown>>).sort(
    (a, b) => Number(a["uploadSequence"]) - Number(b["uploadSequence"]),
  );
}

function urlOf(input: Parameters<typeof fetch>[0]) {
  return input instanceof Request ? input.url : String(input);
}

describe("failure drills", () => {
  it("survives lost acknowledgements and a restart mid-upload without doubling anything", async () => {
    const { held } = await offlineSession(12, 7);
    cloud.network.offline = false;
    // The cloud commits each batch, then the response is lost on the way back to the till.
    let lost = 0;
    route = async (input, init) => {
      const response = await cloud.fetch(input, init);
      if (urlOf(input).endsWith("/commands") && lost < 2) {
        lost += 1;
        throw new TypeError("connection reset after the cloud committed");
      }
      return response;
    };
    expect((await uploader().runOnce()).kind).toBe("offline");
    const committed = await ingestSequence();
    expect(committed).toBeGreaterThan(0);
    expect(uploader().pending().held).toBe(held);
    // The cloud knows the till still has work, so the day cannot be closed.
    const businessDate = businessDates(await localState())[0]!;
    const blockers = await hybridClosingBlockers(
      cloud.db,
      cloud.tenantId,
      cloud.branchId,
      businessDate,
    );
    expect(blockers.map((row) => row.code)).toContain("TRANSACTIONS_PENDING_UPLOAD");

    // Restart the till between the two lost responses.
    core.close();
    core = openCore();
    expect((await uploader().runOnce()).kind).toBe("offline");
    route = cloud.fetch;
    expect((await uploader().runOnce()).kind).toBe("uploaded");

    expect(uploader().pending().held).toBe(0);
    expect(await ingestSequence()).toBe(held);
    expect(
      await scalar("SELECT COUNT(*) FROM hybrid_sync_conflicts WHERE tenant_id=?", cloud.tenantId),
    ).toBe(0);
    expect(
      core.database.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM local_outbound_commands WHERE cloud_outcome='DUPLICATE'",
      )?.n,
    ).toBeGreaterThan(0);
    expect(picked(await cloudState())).toEqual(picked(await localState()));
    const reconciled = await uploader().reconcile(businessDate);
    expect(reconciled.status).toBe("BALANCED");
    expect(
      await hybridClosingBlockers(cloud.db, cloud.tenantId, cloud.branchId, businessDate),
    ).toEqual([]);
  }, 120_000);

  it("holds a till's sales for review after a forced revocation, and accepts them on retry", async () => {
    const { held } = await offlineSession(4, 11);
    const current = await admin(`branches/${cloud.branchId}/authority`, "GET");
    const revoked = await admin(`branches/${cloud.branchId}/authority/revoke`, "POST", {
      reason: "Till unreachable, cloud takes over Westlands",
      expectedEpoch: Number(current.body["epoch"]),
      forced: true,
    });
    expect(revoked.status).toBe(200);
    expect((await admin(`branches/${cloud.branchId}/authority`, "GET")).body["mode"]).toBe("CLOUD");

    cloud.network.offline = false;
    const outcome = await uploader().runOnce();
    expect(outcome.kind).toBe("uploaded");
    // The till learned that its epoch ended, and stopped taking sales.
    expect(core.authority.current().mode).not.toBe("LOCAL_AUTHORITY");
    const conflicts = await openConflicts();
    expect(conflicts.length).toBeGreaterThan(0);
    expect(conflicts.every((row) => row["type"] === "AUTHORITY_FENCED")).toBe(true);
    // Nothing from the fenced till reached the books.
    expect((await cloudState()).payments).toEqual([]);

    for (const conflict of conflicts) {
      const status = await scalar(
        "SELECT status FROM hybrid_sync_conflicts WHERE tenant_id=? AND id=?",
        cloud.tenantId,
        conflict["id"],
      );
      if (status !== "OPEN") continue;
      const resolved = await admin(`conflicts/${String(conflict["id"])}/resolve`, "POST", {
        action: "RETRY",
        reason: "Checked the till's paper receipts, these sales happened",
      });
      expect(resolved.status).toBe(200);
    }
    expect(await openConflicts()).toEqual([]);
    expect(
      await scalar(
        "SELECT COUNT(*) FROM hybrid_ingested_commands WHERE tenant_id=? AND outcome IN ('QUARANTINED','BLOCKED')",
        cloud.tenantId,
      ),
    ).toBe(0);
    expect(
      await scalar(
        "SELECT COUNT(*) FROM hybrid_ingested_commands WHERE tenant_id=? AND outcome IN ('ACCEPTED','RETRIED')",
        cloud.tenantId,
      ),
    ).toBe(held);
    expect(picked(await cloudState())).toEqual(picked(await localState()));
    // Every retry is audited.
    expect(
      await scalar(
        "SELECT COUNT(*) FROM audit_events WHERE tenant_id=? AND action='HYBRID_CONFLICT_RETRIED'",
        cloud.tenantId,
      ),
    ).toBeGreaterThan(0);
  }, 120_000);

  it("hands a branch back to the cloud only after the till uploaded everything", async () => {
    const { held } = await offlineSession(3, 5);
    const current = await admin(`branches/${cloud.branchId}/authority`, "GET");
    const requested = await admin(`branches/${cloud.branchId}/authority/revoke`, "POST", {
      reason: "End of outage drill, hand Westlands back",
      expectedEpoch: Number(current.body["epoch"]),
      forced: false,
    });
    expect(requested.status).toBe(200);
    // The handover is only a request: the branch stays with the till until it releases.
    expect((await admin(`branches/${cloud.branchId}/authority`, "GET")).body["mode"]).toBe("LOCAL");

    cloud.network.offline = false;
    await uploader().runOnce();
    await uploader().runOnce();
    expect(await ingestSequence()).toBe(held);
    expect(core.authority.current().mode).toBe("SHADOW");
    const after = await admin(`branches/${cloud.branchId}/authority`, "GET");
    expect(after.body["mode"]).toBe("CLOUD");
    expect(
      await scalar(
        "SELECT status FROM hybrid_authority_epochs WHERE tenant_id=? AND epoch=?",
        cloud.tenantId,
        Number(current.body["epoch"]),
      ),
    ).toBe("RELEASED");
    expect(await openConflicts()).toEqual([]);
    // The till is a read-only copy again.
    const { token } = await signIn();
    await expect(
      runner()(token, "upsertAndSendKitchen", {
        draft: draft("DINE_IN", "user-amina", basket(sequence(3), "after")),
      }),
    ).rejects.toThrow();
  }, 120_000);
});

describe("a month closed in the cloud while the till traded offline", () => {
  it("holds the late sales and everything after them, then accepts them once finance reopens", async () => {
    const { held } = await offlineSession(3, 31);
    const businessDate = businessDates(await localState())[0]!;
    const month = businessDate.slice(0, 7);
    const stamp = new Date().toISOString();
    await cloud.db
      .prepare(
        `INSERT INTO period_closes (tenant_id,branch_id,period_start,period_end,status,closed_by,closed_at,snapshot_json)
         VALUES (?,?,?,?,'CLOSED','Finance',?,'{}')`,
      )
      .bind(cloud.tenantId, cloud.branchId, `${month}-01`, `${month}-31`, stamp)
      .run();

    cloud.network.offline = false;
    expect((await uploader().runOnce()).kind).toBe("uploaded");
    const conflicts = await openConflicts();
    const outcomes = await cloud.db
      .prepare(
        "SELECT outcome, COUNT(*) AS n FROM hybrid_ingested_commands WHERE tenant_id=? GROUP BY outcome",
      )
      .bind(cloud.tenantId)
      .all<{ outcome: string; n: number }>();
    const byOutcome = Object.fromEntries(
      (outcomes.results ?? []).map((row) => [row.outcome, Number(row.n)]),
    );
    // Nothing was posted into the closed month, nothing was dropped, nothing failed the batch.
    expect(conflicts.some((row) => row["type"] === "CLOSED_PERIOD")).toBe(true);
    expect((byOutcome["QUARANTINED"] ?? 0) + (byOutcome["BLOCKED"] ?? 0)).toBeGreaterThan(0);
    expect(
      (byOutcome["ACCEPTED"] ?? 0) + (byOutcome["QUARANTINED"] ?? 0) + (byOutcome["BLOCKED"] ?? 0),
    ).toBe(held);
    expect(
      (await hybridClosingBlockers(cloud.db, cloud.tenantId, cloud.branchId, businessDate)).map(
        (row) => row.code,
      ),
    ).toContain("COMMANDS_HELD_FOR_REVIEW");

    // Finance reopens the month with a reason; one retry releases the held sale and its followers.
    await cloud.db
      .prepare("UPDATE period_closes SET status='REOPENED' WHERE tenant_id=? AND branch_id=?")
      .bind(cloud.tenantId, cloud.branchId)
      .run();
    const first = conflicts.find((row) => row["type"] === "CLOSED_PERIOD")!;
    const retried = await admin(`conflicts/${String(first["id"])}/resolve`, "POST", {
      action: "RETRY",
      reason: "Month reopened by finance for the outage sales",
    });
    expect(retried.status).toBe(200);
    for (const conflict of await openConflicts())
      await admin(`conflicts/${String(conflict["id"])}/resolve`, "POST", {
        action: "RETRY",
        reason: "Month reopened by finance for the outage sales",
      });
    expect(await openConflicts()).toEqual([]);
    expect(
      await scalar(
        "SELECT COUNT(*) FROM hybrid_ingested_commands WHERE tenant_id=? AND outcome IN ('QUARANTINED','BLOCKED')",
        cloud.tenantId,
      ),
    ).toBe(0);
    expect(picked(await cloudState())).toEqual(picked(await localState()));
    expect((await uploader().reconcile(businessDate)).status).toBe("BALANCED");
  }, 120_000);
});

describe("a till restored from an outdated backup", () => {
  it("re-uploads nothing twice, stops selling, and resumes only under a new epoch with new numbers", async () => {
    const { token, supervisorToken } = await (async () => {
      await offlineSession(3, 61);
      return signIn();
    })();
    const backup = await createBackup(core, "Before the drill");
    const { settled: later } = await trade({
      orders: 3,
      seed: 62,
      token,
      cashier: "user-amina",
      supervisorToken,
      openDrawer: false,
    });
    cloud.network.offline = false;
    expect((await uploader().runOnce()).kind).toBe("uploaded");
    const uploaded = await ingestSequence();
    const before = picked(await cloudState());

    // The till's disk is restored from the backup taken before the last three sales.
    core.close();
    const restored = restoreBackup({
      databasePath: core.paths.database,
      backupPath: join(core.paths.backups, backup.fileName),
      secrets: core.secrets,
      scratchDirectory: core.paths.backups,
      acceptLossOfLaterTransactions: true,
    });
    expect(restored.lostTransactions).toBeGreaterThan(0);
    core = openCore();
    expect(core.authority.current().mode).toBe("SUSPENDED");

    // What the image still holds was already in the cloud: recognised, not applied again.
    await uploader().runOnce();
    expect(uploader().pending().held).toBe(0);
    // The image's commands come back under new upload numbers; the cloud recognises each by its
    // command id and records it as a duplicate of the original, with no second business effect.
    const aliases = Number(
      await scalar(
        "SELECT COUNT(*) FROM hybrid_ingested_commands WHERE tenant_id=? AND outcome='DUPLICATE'",
        cloud.tenantId,
      ),
    );
    expect(aliases).toBeGreaterThan(0);
    expect(await ingestSequence()).toBe(uploaded + aliases);
    expect(
      core.database.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM local_outbound_commands WHERE cloud_outcome <> 'DUPLICATE'",
      )?.n,
    ).toBe(0);
    expect(await openConflicts()).toEqual([]);
    expect(picked(await cloudState())).toEqual(before);
    // The cloud still has the sales the restored till lost; reconciliation says so.
    const local = await localState();
    expect(later.every((id) => local.bills.every((row) => row.id !== id))).toBe(true);
    expect(core.authority.current().mode).not.toBe("LOCAL_AUTHORITY");

    // A manager ends the old epoch and grants a new one; selling resumes with new record numbers.
    const current = await admin(`branches/${cloud.branchId}/authority`, "GET");
    expect(
      (
        await admin(`branches/${cloud.branchId}/authority/revoke`, "POST", {
          reason: "Till restored from backup, epoch retired",
          expectedEpoch: Number(current.body["epoch"]),
          forced: true,
        })
      ).status,
    ).toBe(200);
    expect((await grant("Till restored and reviewed, trade again")).status).toBe(201);
    // Not before the till has caught up with the cloud, which returns the sales it lost.
    await uploader().runOnce();
    expect(core.authority.current().mode).not.toBe("LOCAL_AUTHORITY");
    for (let pass = 0; pass < 20; pass += 1)
      if (((await syncer().syncOnce()) as { hasMore?: boolean }).hasMore !== true) break;
    expect(
      later.every((id) =>
        core.database.get(
          "SELECT 1 FROM authoritative_records WHERE entity_type='state:bills' AND entity_id=?",
          id,
        ),
      ),
    ).toBe(true);
    await uploader().runOnce();
    expect(core.authority.current().mode).toBe("LOCAL_AUTHORITY");
    const fresh = await signIn();
    const { settled } = await trade({
      orders: 2,
      seed: 63,
      token: fresh.token,
      cashier: "user-amina",
      openDrawer: false,
    });
    expect(settled.every((id) => !before.bills.some((row) => row[0] === id))).toBe(true);
    expect((await uploader().runOnce()).kind).toBe("uploaded");
    expect(await openConflicts()).toEqual([]);
    const remote = await cloudState();
    for (const id of [...later, ...settled])
      expect(remote.bills.find((row) => row.id === id)?.paymentStatus).toBe("PAID");
  }, 120_000);
});

describe("forged and altered uploads", () => {
  const cases: Array<{
    name: string;
    tamper: (sequenceNumber: number) => void;
    type: string;
    code?: string;
  }> = [
    {
      name: "a payload changed after it was signed",
      tamper: (n) =>
        core.database.run(
          "UPDATE local_outbound_commands SET payload_json=replace(payload_json,'\"amount\":','\"amount\":1') WHERE upload_sequence=?",
          n,
        ),
      type: "BUSINESS_RULE_REJECTED",
      code: "PAYLOAD_HASH_MISMATCH",
    },
    {
      name: "a forged fencing token",
      tamper: (n) =>
        core.database.run(
          "UPDATE local_outbound_commands SET fencing_token=? WHERE upload_sequence=?",
          randomUUID(),
          n,
        ),
      type: "AUTHORITY_FENCED",
      code: "FENCING_TOKEN_MISMATCH",
    },
    {
      name: "an epoch the cloud never issued",
      tamper: (n) =>
        core.database.run(
          "UPDATE local_outbound_commands SET authority_epoch=authority_epoch+7 WHERE upload_sequence=?",
          n,
        ),
      type: "AUTHORITY_FENCED",
      code: "EPOCH_UNKNOWN",
    },
    {
      name: "a cashier who does not work at this branch",
      tamper: (n) =>
        core.database.run(
          "UPDATE local_outbound_commands SET actor_id='user-eli' WHERE upload_sequence=?",
          n,
        ),
      type: "PERMISSION_REVOKED",
    },
    {
      name: "results that differ from the cloud's own replay",
      tamper: (n) => {
        const row = core.database.get<{ changes_json: string }>(
          "SELECT changes_json FROM local_outbound_commands WHERE upload_sequence=?",
          n,
        )!;
        const changes = JSON.parse(row.changes_json) as Array<{ fingerprint: string | null }>;
        const target = changes.find((change) => change.fingerprint)!;
        // A well-formed digest of different results (a till that computed another total).
        target.fingerprint = `${target.fingerprint!.startsWith("0") ? "1" : "0"}${target.fingerprint!.slice(1)}`;
        core.database.run(
          "UPDATE local_outbound_commands SET changes_json=? WHERE upload_sequence=?",
          JSON.stringify(changes),
          n,
        );
      },
      type: "BUSINESS_DIVERGENCE",
    },
  ];

  for (const testCase of cases)
    it(`holds ${testCase.name} for review and accepts the rest`, async () => {
      const { held } = await offlineSession(1, 21);
      const settle = core.database.get<{ upload_sequence: number | null; local_sequence: number }>(
        "SELECT upload_sequence, local_sequence FROM local_outbound_commands WHERE action='settleInvoice' ORDER BY local_sequence DESC LIMIT 1",
      )!;
      // Numbers are given at upload; give them now so the tamper can name the command.
      cloud.network.offline = false;
      route = async (input, init) =>
        urlOf(input).endsWith("/commands")
          ? Promise.reject(new TypeError("held back for the tamper"))
          : cloud.fetch(input, init);
      await uploader().runOnce();
      const numbered = core.database.get<{ upload_sequence: number }>(
        "SELECT upload_sequence FROM local_outbound_commands WHERE local_sequence=?",
        settle.local_sequence,
      )!.upload_sequence;
      expect(numbered).toBe(held);
      testCase.tamper(numbered);
      route = cloud.fetch;
      expect((await uploader().runOnce()).kind).toBe("uploaded");

      const conflicts = await openConflicts();
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]!["type"]).toBe(testCase.type);
      expect(Number(conflicts[0]!["uploadSequence"])).toBe(numbered);
      if (testCase.code)
        expect((conflicts[0]!["detail"] as Record<string, unknown>)["code"]).toBe(testCase.code);
      expect(await ingestSequence()).toBe(held);
      // Everything before the settlement was accepted; the settlement itself is not in the books.
      expect(
        await scalar(
          "SELECT COUNT(*) FROM hybrid_ingested_commands WHERE tenant_id=? AND outcome='ACCEPTED'",
          cloud.tenantId,
        ),
      ).toBe(held - 1);
      expect((await cloudState()).payments).toEqual([]);
      expect(
        core.database.get<{ cloud_outcome: string }>(
          "SELECT cloud_outcome FROM local_outbound_commands WHERE upload_sequence=?",
          numbered,
        )?.cloud_outcome,
      ).toBe("QUARANTINED");

      // A manager dismisses it; the day then shows the money the cloud never took in.
      const dismissed = await admin(`conflicts/${String(conflicts[0]!["id"])}/resolve`, "POST", {
        action: "DISMISS",
        reason: "Altered upload, the cashier recounts the drawer",
      });
      expect(dismissed.status).toBe(200);
      const businessDate = businessDates(await localState())[0]!;
      const reconciled = await uploader().reconcile(businessDate);
      expect(reconciled.status).not.toBe("BALANCED");
      expect(reconciled.discrepancies.length).toBeGreaterThan(0);
    }, 120_000);
});

describe("a 72-hour outage", () => {
  it("trades for three business days offline, then uploads and balances each day", async () => {
    const start = new Date();
    expect((await grant()).status).toBe(201);
    await uploader().runOnce();
    cloud.network.offline = true;
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    const settledByDay: string[][] = [];
    for (let day = 0; day < 3; day += 1) {
      vi.setSystemTime(new Date(start.getTime() + day * 24 * 3_600_000 + 60_000));
      const { token, supervisorToken } = await signIn();
      const { settled } = await trade({
        orders: 8,
        seed: 100 + day,
        token,
        cashier: "user-amina",
        // Cancelling needs access confirmed online within 12 hours, so only on the first day.
        ...(day === 0 ? { supervisorToken } : {}),
        openDrawer: day === 0,
      });
      settledByDay.push(settled);
    }
    // Past the offline authorisation window, nobody can sign in until the cloud is reached.
    vi.setSystemTime(new Date(start.getTime() + 73 * 3_600_000));
    await expect(signIn()).rejects.toThrow();

    const held = uploader().pending().held;
    cloud.network.offline = false;
    expect((await uploader().runOnce()).kind).toBe("uploaded");
    expect(await ingestSequence()).toBe(held);
    expect(await openConflicts()).toEqual([]);
    const local = await localState();
    expect(picked(await cloudState())).toEqual(picked(local));
    const dates = businessDates(local);
    expect(dates.length).toBeGreaterThanOrEqual(3);
    for (const businessDate of dates) {
      const reconciled = await uploader().reconcile(businessDate);
      expect(reconciled.discrepancies).toEqual([]);
      expect(reconciled.status).toBe("BALANCED");
    }
    expect(settledByDay.flat().length).toBeGreaterThan(15);
  }, 300_000);
});

describe("payment references taken offline", () => {
  it("allocates an existing cloud-confirmed M-Pesa collection once on the offline till", async () => {
    const connectionId = "merchant-specific-mpesa";
    const stamp = new Date().toISOString();
    const sql =
      "INSERT INTO provider_connections (tenant_id,id,branch_id,provider_id,environment,status,payload_json,created_at,updated_at) VALUES (?,?,?,?,'SANDBOX','ACTIVE',?,?,?)";
    const args = [
      cloud.tenantId,
      connectionId,
      cloud.branchId,
      "provider-daraja",
      JSON.stringify({
        displayName: "M-Pesa",
        configuration: { shortcode: "600100", accountType: "PAYBILL" },
        metadata: {},
        consecutiveFailures: 0,
      }),
      stamp,
      stamp,
    ];
    await cloud.db
      .prepare(sql)
      .bind(...args)
      .run();
    core.database.run(sql, ...args);
    const link =
      "UPDATE payment_methods SET provider_connection_id=?, clearing_account_id=?, payload_json=json_set(payload_json,'$.providerConnectionId',?,'$.clearingAccountId',?) WHERE tenant_id=? AND id='mpesa'";
    const linkArgs = [connectionId, "clearing", connectionId, "clearing", cloud.tenantId];
    await cloud.db
      .prepare(link)
      .bind(...linkArgs)
      .run();
    core.database.run(link, ...linkArgs);
    await hydrateTenantConfiguration(cloud.db, cloud.env, cloud.tenantId, true);
    await core.transactions.loadConfiguration(true);
    expect((await grant()).status).toBe(201);
    await uploader().runOnce();
    cloud.network.offline = true;
    const { token } = await signIn();
    const run = runner();
    const placed = await run(token, "upsertAndSendKitchen", {
      draft: draft("DINE_IN", "user-amina", basket(sequence(17), "direct-mpesa")),
    });
    const order = placed.state.orders.find((o) => o.id === placed.orderId)!;
    const billed = await run(token, "requestBillWithDraft", {
      orderId: order.id,
      draft: draft(order.channel, "user-amina", order.lines as never),
    });
    const bill = billed.state.bills.find((b) => b.orderIds.includes(order.id))!;
    const reference = "QFT4K2L9XC";
    await core.transactions.recordPaymentReference({
      actor: core.auth.authenticate(token),
      invoiceId: bill.id,
      paymentMethodId: "mpesa",
      reference,
      amountMinor: Math.round(bill.total * 100),
    });
    cloud.network.offline = false;
    await uploader().runOnce();
    const configuration = await hydrateTenantConfiguration(
      cloud.db,
      cloud.env,
      cloud.tenantId,
      true,
    );
    const received = new PaymentOrchestrator(configuration).confirmProviderCollection(
      await cloudState(),
      {
        tenantId: cloud.tenantId,
        branchId: cloud.branchId,
        paymentMethodId: "mpesa",
        providerConnectionId: connectionId,
        providerTransactionId: reference,
        merchantReference: reference,
        amountMinor: Math.round(bill.total * 100),
        currency: "KES",
        allocations: [],
        actor: "M-Pesa notification",
        occurredAt: new Date().toISOString(),
        metadata: { directPayment: true },
      },
    );
    const collection = received.paymentOperations!.transactions.find(
      (t) => t.providerTransactionId === reference,
    )!;
    await cloud.cloudRepository.saveState(
      received,
      cloud.manager,
      "Verified provider collection fixture",
    );
    for (let i = 0; i < 10; i++) if (!("hasMore" in (await syncer().syncOnce()))) break;
    await uploader().runOnce();
    expect(
      (await localState()).paymentOperations!.transactions.some((t) => t.id === collection.id),
    ).toBe(true);
    expect(
      core.database.get<{ status: string }>(
        "SELECT status FROM local_payment_references WHERE reference_normalized=?",
        reference,
      )?.status,
    ).toBe("EXTERNALLY_VERIFIED");
    await run(token, "settleInvoice", {
      input: {
        tenantId: cloud.tenantId,
        invoiceId: bill.id,
        paymentMethodId: "mpesa",
        amount: bill.total,
        reference,
      },
    });
    await uploader().runOnce();
    expect(await openConflicts()).toEqual([]);
    const remote = await cloudState();
    expect(remote.bills.find((b) => b.id === bill.id)?.paymentStatus).toBe("PAID");
    expect(
      remote
        .paymentOperations!.transactions.filter((t) => t.providerTransactionId === reference)
        .map((t) => t.id),
    ).toEqual([collection.id]);
    expect(
      remote.paymentOperations!.allocations.filter((a) => a.paymentTransactionId === collection.id),
    ).toHaveLength(1);
    expect(
      remote.paymentOperations!.transactions.find((t) => t.id === collection.id)
        ?.unallocatedAmountMinor,
    ).toBe(0);
    expect(remote.paymentOperations!.journals.filter((j) => j.sourceId === collection.id)).toEqual(
      received.paymentOperations!.journals.filter((j) => j.sourceId === collection.id),
    );
    expect(
      (
        await cloud.db
          .prepare(
            "SELECT payload_json FROM authoritative_records WHERE tenant_id=? AND entity_type='payments:transactions' AND entity_id=?",
          )
          .bind(cloud.tenantId, collection.id)
          .first<{ payload_json: string }>()
      )?.payload_json,
    ).toBe(JSON.stringify(collection));
  }, 120_000);
  it("settles an M-Pesa bill only after the cloud matched the reference to provider evidence", async () => {
    expect((await grant()).status).toBe(201);
    await uploader().runOnce();
    cloud.network.offline = true;
    const { token } = await signIn();
    const run = runner();
    await run(token, "openPaymentDrawer", {
      input: {
        tenantId: cloud.tenantId,
        branchId: cloud.branchId,
        employeeId: "user-amina",
        openingFloatMinor: 100_000,
        currency: "KES",
        deviceId: cloud.hardwareDeviceId,
        actor: "user-amina",
      },
    });
    const bills: Array<{ id: string; total: number }> = [];
    for (const seed of [1, 2]) {
      const placed = await run(token, "upsertAndSendKitchen", {
        draft: draft("DINE_IN", "user-amina", basket(sequence(seed), `mpesa-${seed}`)),
      });
      const order = placed.state.orders.find((row) => row.id === placed.orderId)!;
      const billed = await run(token, "requestBillWithDraft", {
        orderId: order.id,
        draft: draft(order.channel, "user-amina", order.lines as never),
      });
      const bill = billed.state.bills.find((row) => row.orderIds.includes(order.id))!;
      bills.push({ id: bill.id, total: bill.total });
    }
    const actor = core.auth.authenticate(token);
    const [proven, unproven] = bills as [(typeof bills)[0], (typeof bills)[0]];
    await core.transactions.recordPaymentReference({
      actor,
      invoiceId: proven.id,
      paymentMethodId: "mpesa",
      reference: "QFT4K2L9XA",
      amountMinor: Math.round(proven.total * 100),
    });
    await core.transactions.recordPaymentReference({
      actor,
      invoiceId: unproven.id,
      paymentMethodId: "mpesa",
      reference: "QFT4K2L9XB",
      amountMinor: Math.round(unproven.total * 100),
    });
    // A cashier's typed code is not proof of payment.
    await expect(
      run(token, "settleInvoice", {
        input: {
          tenantId: cloud.tenantId,
          invoiceId: proven.id,
          paymentMethodId: "mpesa",
          amount: proven.total,
          reference: "QFT4K2L9XA",
        },
      }),
    ).rejects.toThrow(/Only cash/);
    // The same code cannot be used twice on this till.
    await expect(
      core.transactions.recordPaymentReference({
        actor,
        invoiceId: unproven.id,
        paymentMethodId: "mpesa",
        reference: "QFT4K2L9XA",
        amountMinor: 100,
      }),
    ).rejects.toThrow();

    cloud.network.offline = false;
    await uploader().runOnce();
    const businessDate = businessDates(await localState())[0]!;
    expect(
      (await hybridClosingBlockers(cloud.db, cloud.tenantId, cloud.branchId, businessDate)).map(
        (row) => row.code,
      ),
    ).toContain("PAYMENTS_UNVERIFIED");
    expect(
      await scalar(
        "SELECT COUNT(*) FROM hybrid_payment_references WHERE tenant_id=? AND status='UNVERIFIED'",
        cloud.tenantId,
      ),
    ).toBe(2);

    // Safaricom's statement line arrives in the cloud for the first code, for the exact amount.
    // An unlinked wallet requires an explicitly mapped account.
    await cloud.db
      .prepare("UPDATE payment_methods SET clearing_account_id=? WHERE tenant_id=? AND id=?")
      .bind("clearing", cloud.tenantId, "mpesa")
      .run();
    const stamp = new Date().toISOString();
    for (const invalid of [
      { id: "wrong-branch", branchId: cloud.otherBranchId, currency: "KES", accountId: "clearing" },
      { id: "wrong-currency", branchId: cloud.branchId, currency: "USD", accountId: "clearing" },
      { id: "wrong-account", branchId: cloud.branchId, currency: "KES", accountId: "receivable" },
    ]) {
      await cloud.db
        .prepare(
          `INSERT INTO authoritative_records (tenant_id,entity_type,entity_id,branch_id,payload_json,version,created_at,updated_at)
         VALUES (?,?,?,?,?,1,?,?)`,
        )
        .bind(
          cloud.tenantId,
          "payments:bankTransactions",
          invalid.id,
          invalid.branchId,
          JSON.stringify({
            ...invalid,
            status: "IMPORTED",
            reference: "QFT4K2L9XA",
            amountMinor: Math.round(proven.total * 100),
          }),
          stamp,
          stamp,
        )
        .run();
    }
    await uploader().runOnce();
    expect(
      core.database.get<{ status: string }>(
        "SELECT status FROM local_payment_references WHERE reference_normalized='QFT4K2L9XA'",
      )?.status,
    ).toBe("MANUALLY_RECORDED_UNVERIFIED");
    const pendingId = await scalar(
      "SELECT id FROM hybrid_payment_references WHERE tenant_id=? AND reference_normalized='QFT4K2L9XA'",
      cloud.tenantId,
    );
    expect(
      (
        await admin(`payment-references/${String(pendingId)}/decide`, "POST", {
          decision: "VERIFY",
          reason: "Customer showed receipt",
        })
      ).status,
    ).toBe(409);
    await cloud.db
      .prepare(
        `INSERT INTO authoritative_records (tenant_id,entity_type,entity_id,branch_id,payload_json,version,created_at,updated_at)
         VALUES (?,?,?,?,?,1,?,?)`,
      )
      .bind(
        cloud.tenantId,
        "payments:bankTransactions",
        "stmt-line-1",
        cloud.branchId,
        JSON.stringify({
          id: "stmt-line-1",
          currency: "KES",
          status: "IMPORTED",
          accountId: "clearing",
          reference: "QFT4K2L9XA",
          amountMinor: Math.round(proven.total * 100),
        }),
        stamp,
        stamp,
      )
      .run();
    await uploader().runOnce();
    expect(
      core.database.get<{ status: string }>(
        "SELECT status FROM local_payment_references WHERE reference_normalized='QFT4K2L9XA'",
      )?.status,
    ).toBe("EXTERNALLY_VERIFIED");
    expect(
      core.database.get<{ status: string }>(
        "SELECT status FROM local_payment_references WHERE reference_normalized='QFT4K2L9XB'",
      )?.status,
    ).toBe("MANUALLY_RECORDED_UNVERIFIED");

    // Now the till may settle that bill, for that amount, with that code, and the cloud agrees.
    await run(token, "settleInvoice", {
      input: {
        tenantId: cloud.tenantId,
        invoiceId: proven.id,
        paymentMethodId: "mpesa",
        amount: proven.total,
        reference: "QFT4K2L9XA",
      },
    });
    await expect(
      run(token, "settleInvoice", {
        input: {
          tenantId: cloud.tenantId,
          invoiceId: unproven.id,
          paymentMethodId: "mpesa",
          amount: unproven.total,
          reference: "QFT4K2L9XB",
        },
      }),
    ).rejects.toThrow(/Only cash/);
    expect((await uploader().runOnce()).kind).toBe("uploaded");
    expect(await openConflicts()).toEqual([]);
    const remote = await cloudState();
    expect(remote.bills.find((row) => row.id === proven.id)?.paymentStatus).toBe("PAID");
    expect(remote.bills.find((row) => row.id === unproven.id)?.paymentStatus).not.toBe("PAID");

    // The second code is decided by a manager, with a reason, and the till hears of it.
    const pending = await scalar(
      "SELECT id FROM hybrid_payment_references WHERE tenant_id=? AND status='UNVERIFIED'",
      cloud.tenantId,
    );
    const decided = await admin(`payment-references/${String(pending)}/decide`, "POST", {
      decision: "REJECT",
      reason: "No such M-Pesa code on the statement",
    });
    expect(decided.status).toBe(200);
    await uploader().runOnce();
    expect(
      core.database.get<{ status: string }>(
        "SELECT status FROM local_payment_references WHERE reference_normalized='QFT4K2L9XB'",
      )?.status,
    ).not.toBe("MANUALLY_RECORDED_UNVERIFIED");
    expect(
      (await hybridClosingBlockers(cloud.db, cloud.tenantId, cloud.branchId, businessDate)).map(
        (row) => row.code,
      ),
    ).not.toContain("PAYMENTS_UNVERIFIED");
  }, 120_000);
});

describe("one writer per branch", () => {
  it("keeps selling in the cloud until the till confirms a grant, and lets an unconfirmed grant lapse", async () => {
    configureTransactionRecordIdNamespace(undefined);
    const commit = (action: string, payload: unknown) => {
      const key = randomUUID();
      return cloud.cloudRepository.commitMutation({
        actor: cloud.manager,
        action,
        payload,
        idempotencyKey: `cloud-${key}`,
        requestHash: `cloud-${key}`,
        correlationId: `cloud-${key}`,
      });
    };
    const authority = async () => (await admin(`branches/${cloud.branchId}/authority`, "GET")).body;
    const granted = await grant();
    expect(granted.status).toBe(201);
    expect(granted.body["mode"]).toBe("CLOUD");
    // Granted but not confirmed: the online system still sells there and the till does not.
    await commit("upsertAndSendKitchen", {
      draft: draft("DINE_IN", "user-peter", basket(sequence(11), "pending")),
    });
    expect((await authority())["mode"]).toBe("CLOUD");
    expect(core.authority.current().mode).not.toBe("LOCAL_AUTHORITY");

    // The till never confirmed in time: the grant lapses and the branch stays with the cloud.
    const lapsedEpoch = Number(granted.body["epoch"]);
    await cloud.db
      .prepare("UPDATE hybrid_authority_epochs SET granted_at=? WHERE tenant_id=? AND epoch=?")
      .bind(new Date(Date.now() - 11 * 60_000).toISOString(), cloud.tenantId, lapsedEpoch)
      .run();
    await uploader().runOnce();
    expect(core.authority.current().mode).not.toBe("LOCAL_AUTHORITY");
    const lapsed = await authority();
    expect(lapsed["mode"]).toBe("CLOUD");
    expect(lapsed["pendingGrant"]).toMatchObject({ epoch: lapsedEpoch, lapsed: true });
    await commit("upsertAndSendKitchen", {
      draft: draft("DINE_IN", "user-peter", basket(sequence(12), "lapsed")),
    });

    // A new grant replaces the lapsed one; once the till confirms it, the till sells and the
    // cloud is fenced.
    expect((await grant("Grant Westlands again after the lapse")).status).toBe(201);
    expect(
      await scalar(
        "SELECT status FROM hybrid_authority_epochs WHERE tenant_id=? AND epoch=?",
        cloud.tenantId,
        lapsedEpoch,
      ),
    ).toBe("REVOKED");
    await uploader().runOnce();
    expect(core.authority.current().mode).toBe("LOCAL_AUTHORITY");
    expect((await authority())["mode"]).toBe("LOCAL");
    await expect(
      commit("upsertAndSendKitchen", {
        draft: draft("DINE_IN", "user-peter", basket(sequence(13), "fenced")),
      }),
    ).rejects.toMatchObject({ code: "HYBRID_WRITER_FENCED" });
  }, 120_000);

  it("fences cloud writes while the till holds the branch, and forwards its changes to cloud records", async () => {
    // An order started on the online system before the outage (a marketplace order, say).
    configureTransactionRecordIdNamespace(undefined);
    const commit = (action: string, payload: unknown) => {
      const key = randomUUID();
      return cloud.cloudRepository.commitMutation({
        actor: cloud.manager,
        action,
        payload,
        idempotencyKey: `cloud-${key}`,
        requestHash: `cloud-${key}`,
        correlationId: `cloud-${key}`,
      });
    };
    const placed = await commit("upsertAndSendKitchen", {
      draft: draft("DELIVERY", "user-peter", basket(sequence(9), "cloud")),
    });
    const cloudOrderId = placed.orderId!;
    expect((await syncer().syncOnce()).kind).toBe("applied");
    expect((await localState()).orders.some((row) => row.id === cloudOrderId)).toBe(true);

    expect((await grant()).status).toBe(201);
    const upload = uploader();
    await upload.runOnce();
    core.transactions.delegator = commandDelegator(core.cloudClient(CLOUD_URL)!);

    // While the till holds Westlands, a cloud screen cannot sell there too.
    await expect(
      commit("upsertAndSendKitchen", {
        draft: draft("DINE_IN", "user-peter", basket(sequence(10), "cloud-2")),
      }),
    ).rejects.toMatchObject({ code: "HYBRID_WRITER_FENCED" });

    // Offline, the till cannot change the cloud's order.
    const { supervisorToken } = await signIn();
    cloud.network.offline = true;
    await expect(
      runner()(supervisorToken, "cancelOrder", {
        orderId: cloudOrderId,
        input: { reason: "Rider never arrived" },
      }),
    ).rejects.toMatchObject({ code: "CLOUD_RECORD_NEEDS_CONNECTION" });
    // Online, the change is made in the cloud under the till's epoch, once.
    cloud.network.offline = false;
    const key = `command:${randomUUID()}`;
    const cancel = () =>
      runner()(
        supervisorToken,
        "cancelOrder",
        { orderId: cloudOrderId, input: { reason: "Rider never arrived" } },
        key,
      );
    await cancel();
    expect((await cancel()).duplicate).toBe(true);
    const remote = await cloudState();
    expect(remote.orders.find((row) => row.id === cloudOrderId)?.status).toBe("CANCELLED");
    // Nothing went to the till's own upload queue for it.
    expect(
      core.database.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM local_outbound_commands WHERE action='cancelOrder'",
      )?.n,
    ).toBe(0);
  }, 120_000);
});

describe("money paid above the bill, taken in the cloud", () => {
  it("is used by the hub from its own drawer, once, and both sides agree", async () => {
    configureTransactionRecordIdNamespace(undefined);
    const commit = async (action: string, payload: unknown) => {
      const key = randomUUID();
      return cloud.cloudRepository.commitMutation({
        actor: cloud.manager,
        action,
        payload,
        idempotencyKey: `cloud-${key}`,
        requestHash: `cloud-${key}`,
        correlationId: `cloud-${key}`,
      });
    };
    const lines = basket(sequence(9), "extra");
    const placed = await commit("upsertAndSendKitchen", {
      draft: draft("TAKEAWAY", "user-peter", lines),
    });
    const billed = await commit("requestBillWithDraft", {
      orderId: placed.orderId!,
      draft: draft("TAKEAWAY", "user-peter", lines),
    });
    const bill = billed.state.bills.find((row) => row.orderIds.includes(placed.orderId!))!;
    const method = getConfigurationRepository()
      .listPaymentMethods(cloud.tenantId, true)
      .find((row) => ["DIGITAL_WALLET", "CARD", "BANK_TRANSFER"].includes(row.category))!;
    await commit("settleInvoice", {
      input: {
        tenantId: cloud.tenantId,
        invoiceId: bill.id,
        paymentMethodId: method.id,
        amount: bill.total + 300,
        reference: "QHT4K2LMAA",
        keepOverpayment: true,
      },
    });
    const id = (await cloudState()).paymentOperations!.overpayments![0]!.id;
    const second = await commit("upsertAndSendKitchen", {
      draft: draft("TAKEAWAY", "user-peter", lines),
    });
    const onlineBill = (
      await commit("requestBillWithDraft", {
        orderId: second.orderId!,
        draft: draft("TAKEAWAY", "user-peter", lines),
      })
    ).state.bills.find((row) => row.orderIds.includes(second.orderId!))!;
    expect((await syncer().syncOnce()).kind).toBe("applied");
    expect((await localState()).paymentOperations!.overpayments).toMatchObject([
      { id, amountMinor: 30_000, status: "OPEN" },
    ]);

    expect((await grant()).status).toBe(201);
    await uploader().runOnce();
    core.transactions.delegator = commandDelegator(core.cloudClient(CLOUD_URL)!);
    const { token, supervisorToken } = await signIn();
    const opened = await runner()(token, "openPaymentDrawer", {
      input: {
        tenantId: cloud.tenantId,
        branchId: cloud.branchId,
        employeeId: "user-amina",
        openingFloatMinor: 200_000,
        currency: "KES",
        deviceId: cloud.hardwareDeviceId,
        actor: "user-amina",
      },
    });
    const drawerSessionId = opened.state.paymentOperations!.drawerSessions[0]!.id;
    const command = (action: string, payload: unknown, key = `command:${randomUUID()}`) =>
      runner()(supervisorToken, action, payload, key);
    /** Everything the two sides must agree on. */
    const view = (state: TransactionState) => ({
      expected: state.paymentOperations!.drawerSessions.find((row) => row.id === drawerSessionId)!
        .expectedCashMinor,
      movements: state
        .paymentOperations!.cashMovements.map((row) => [row.id, row.type, row.amountMinor])
        .sort(),
      overpayments: state.paymentOperations!.overpayments,
      payouts: state.paymentOperations!.tipPayouts,
    });
    const agreed = async () => {
      const sent = await uploader().runOnce();
      expect(sent).toMatchObject({ held: 0, pending: 0 });
      await syncer().syncOnce();
      const [there, here] = [view(await cloudState()), view(await localState())];
      expect(there).toEqual(here);
      return here;
    };

    // While the hub runs the branch the online system can't use the money, so the hub can, offline
    // too. Cash goes in and out of the same drawer around it, and both sides still agree.
    await expect(
      commit("settleOverpayment", { overpaymentId: id, type: "TIP", customerConsent: true }),
    ).rejects.toThrow();
    cloud.network.offline = true;
    const cashIn = () =>
      runner()(token, "recordDrawerCashMovement", {
        drawerSessionId,
        type: "PAID_IN",
        amountMinor: 5_000,
        reason: "Float",
      });
    await cashIn();
    const key = `command:${randomUUID()}`;
    const back = { overpaymentId: id, type: "CASH", amountMinor: 10_000, reason: "Change" };
    await command("settleOverpayment", back, key);
    expect((await command("settleOverpayment", back, key)).duplicate).toBe(true);
    await cashIn();
    cloud.network.offline = false;
    expect(await agreed()).toMatchObject({ expected: 200_000 });

    // A bill made online is paid with it online, one change at a time: never from a stale copy.
    const onBill = () =>
      command("settleOverpayment", {
        overpaymentId: id,
        type: "INVOICE",
        invoiceId: onlineBill.id,
        amountMinor: 2_000,
      });
    await cashIn();
    await expect(onBill()).rejects.toMatchObject({ code: "OVERPAYMENT_STILL_SYNCING" });
    await agreed();
    // The cloud does it but the answer is lost: the hub still waits for the change to come back.
    const online = core.transactions.delegator!;
    core.transactions.delegator = async (input) => {
      await online(input);
      throw new Error("connection lost");
    };
    await expect(onBill()).rejects.toMatchObject({ code: "CLOUD_RECORD_NEEDS_CONNECTION" });
    core.transactions.delegator = online;
    expect(core.database.get("SELECT entity_id FROM local_delegated_records")).toEqual({
      entity_id: id,
    });
    await expect(
      command("settleOverpayment", { overpaymentId: id, type: "CASH", amountMinor: 20_000 }),
    ).rejects.toMatchObject({ code: "OVERPAYMENT_STILL_SYNCING" });
    await syncer().syncOnce();
    await expect(
      command("settleOverpayment", { overpaymentId: id, type: "CASH", amountMinor: 20_000 }),
    ).rejects.toThrow(/left|more than|Only/);

    // A refund sent by hand is finished here as well.
    await command("settleOverpayment", { overpaymentId: id, type: "REFUND", amountMinor: 5_000 });
    const refund = (await localState()).paymentOperations!.overpayments![0]!.settlements.at(-1)!;
    await command("finishOverpaymentRefund", {
      overpaymentId: id,
      settlementId: refund.id,
      outcome: "SENT",
      reference: "QHT4K2LMRR",
    });
    await command("settleOverpayment", { overpaymentId: id, type: "TIP", customerConsent: true });
    await expect(
      command("settleOverpayment", { overpaymentId: id, type: "CASH", amountMinor: 100 }),
    ).rejects.toThrow();
    expect((await agreed()).overpayments).toMatchObject([{ status: "SETTLED" }]);

    // Tips are paid from the hub's drawer and a mistake is undone, offline too.
    cloud.network.offline = true;
    const pay = (amountMinor: number) =>
      command("payOutTips", {
        type: "CASH",
        drawerSessionId,
        lines: [{ employeeId: "user-peter", amountMinor }],
      });
    await pay(13_000);
    await expect(pay(1)).rejects.toThrow(/Only/);
    const mistake = (await localState()).paymentOperations!.tipPayouts![0]!.id;
    await command("undoTipPayout", { tipPayoutId: mistake, drawerSessionId, reason: "Wrong" });
    await pay(12_000);
    cloud.network.offline = false;
    const end = await agreed();
    expect(end.expected).toBe(193_000);
    expect(new Map(end.payouts!.map((row) => [row.amountMinor, Boolean(row.undone)]))).toEqual(
      new Map([
        [13_000, true],
        [12_000, false],
      ]),
    );
  }, 120_000);
});

describe("cloud-only baseline", () => {
  it("costs the cloud the same rules per command without a till (statement baseline)", async () => {
    // The pre-hybrid path: the cloud runs the same sale itself. Used to compare cloud work per
    // command with the replay path; nothing hybrid is granted here.
    configureTransactionRecordIdNamespace(undefined);
    const realPrepare = cloud.db.prepare.bind(cloud.db);
    let statements = 0;
    cloud.db.prepare = ((query: string) => {
      statements += 1;
      return realPrepare(query);
    }) as typeof cloud.db.prepare;
    let commands = 0;
    const commit = async (action: string, payload: unknown) => {
      commands += 1;
      const key = randomUUID();
      return cloud.cloudRepository.commitMutation({
        actor: cloud.manager,
        action,
        payload,
        idempotencyKey: `cloud-${key}`,
        requestHash: `cloud-${key}`,
        correlationId: `cloud-${key}`,
      });
    };
    try {
      await commit("openPaymentDrawer", {
        input: {
          tenantId: cloud.tenantId,
          branchId: cloud.branchId,
          employeeId: "user-peter",
          openingFloatMinor: 500_000,
          currency: "KES",
          deviceId: "cloud-till",
          actor: "user-peter",
        },
      });
      const random = sequence(42);
      for (let index = 0; index < 10; index += 1) {
        const placed = await commit("upsertAndSendKitchen", {
          draft: draft("DINE_IN", "user-peter", basket(random, `base-${index}`)),
        });
        const order = placed.state.orders.find((row) => row.id === placed.orderId)!;
        const billed = await commit("requestBillWithDraft", {
          orderId: order.id,
          draft: draft(order.channel, "user-peter", order.lines as never),
        });
        const bill = billed.state.bills.find((row) => row.orderIds.includes(order.id))!;
        await commit("settleInvoice", {
          input: {
            tenantId: cloud.tenantId,
            invoiceId: bill.id,
            paymentMethodId: "cash",
            amount: bill.total,
          },
        });
      }
    } finally {
      cloud.db.prepare = realPrepare;
    }
    expect(statements).toBeGreaterThan(0);
    const resultsFile = process.env["SERAMET_PHASE4_BASELINE"];
    if (resultsFile)
      writeFileSync(
        resultsFile,
        JSON.stringify({ commands, statements, perCommand: statements / commands }, null, 2),
      );
  }, 120_000);
});
