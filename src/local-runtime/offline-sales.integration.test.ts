/**
 * Offline sales end to end on a production-configured branch PC: the real cloud handlers, the
 * real hub service and the switch the owner uses (docs/hybrid/phase-6/OFFLINE_SALES_TRIAL.md).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HYBRID_POLICY_KEY } from "@/hybrid/rollout-contract";
import { createBranchPcSetup } from "@/lib/branch-pc-setup";
import {
  configureTransactionRecordIdNamespace,
  type TransactionState,
} from "@/lib/transaction-engine";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { startRuntime, type RunningRuntime } from "@/local-runtime/runtime";
import { createSecretStore } from "@/local-runtime/secret-store";
import { UploadClient } from "@/local-runtime/upload-client";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { authenticateSerametRequest, type ServerActor } from "@/lib/seramet-auth";
import { handleBranchActivationApi } from "@/server/branch-activation-api";
import { handleHybridRolloutApi } from "@/server/hybrid-rollout-api";
import { handleOfflineSalesApi } from "@/server/offline-sales-api";
import { handleOperationsApi } from "@/server/operations-api";
import {
  CLOUD_URL,
  createCloudFixture,
  type CloudFixture,
} from "@/testing/local-runtime-cloud-fixture";
import { createPostgresTestDatabase } from "@/testing/postgres-test-database";

vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

let cloud: CloudFixture;
let runtime: RunningRuntime;
let directory: string;
/** The emergency setting; unset means every branch may use offline sales. */
let setting: string | undefined;
/** What came out of the branch's printer, and what the printer answers. */
let paper: string[] = [];
let printerOn = true;

const env = () => ({ ...cloud.env, HYBRID_OFFLINE_SALES: setting });

/** The cloud as the PC sees it, with the owner's setting. */
const cloudFetch: typeof fetch = async (input, init) => {
  Object.assign(cloud.env, { HYBRID_OFFLINE_SALES: setting });
  return cloud.fetch(input, init);
};

async function start() {
  const paths = resolveRuntimePaths(directory);
  runtime = await startRuntime({
    config: parseRuntimeConfig({
      environment: "production",
      port: 0,
      cloudBaseUrl: CLOUD_URL,
      dataDirectory: directory,
    }),
    paths,
    logger: silentLogger,
    migrationsDirectory: resolve(process.cwd(), "migrations"),
    fetch: cloudFetch,
    secrets: createSecretStore(paths.secrets, { protection: "file-permissions" }),
    background: false,
    printTransport: async (bytes) => {
      if (!printerOn) return { stage: "NOT_SENT", code: "RAW_SPOOL_UNAVAILABLE" };
      paper.push(bytes.toString("latin1"));
      return { stage: "SPOOL_ACCEPTED", code: "SPOOL_SUBMITTED" };
    },
  });
}

const offlineSales = async (
  action?: "on" | "off",
  extra: Record<string, unknown> = {},
  actor: Partial<ServerActor> = {},
) => {
  vi.mocked(authenticateSerametRequest).mockResolvedValue({ ...cloud.manager, ...actor });
  const response = await handleOfflineSalesApi(
    new Request(`${CLOUD_URL}/api/seramet/branches/offline-sales`, {
      method: action ? "POST" : "GET",
      ...(action ? { body: JSON.stringify({ branchId: cloud.branchId, action, ...extra }) } : {}),
    }),
    env(),
  );
  return (await response!.json()) as { state: string; available: boolean; heldForReview: number };
};

/** One pass of the service's own upload loop. */
const syncPass = () => new UploadClient(runtime.core, runtime.core.cloudClient()!).runOnce();

async function local(path: string, token?: string, body?: unknown) {
  const response = await fetch(`http://127.0.0.1:${runtime.http.port}/local/v1/${path}`, {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    headers: {
      origin: "https://pos.seramet.co.ke",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}
const signIn = async (userId: string, pin: string) =>
  String((await local("auth/pin", undefined, { userId, pin })).body["token"]);

async function sell(token: string, firstSale = false, ticketOnly = false) {
  const mutate = async (action: string, payload: object) => {
    const answer = await local("transactions/mutate", token, {
      action,
      payload,
      idempotencyKey: `key-${randomUUID()}`,
    });
    expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200 });
    return answer.body as unknown as { state: TransactionState; orderId: string };
  };
  if (firstSale)
    await mutate("openPaymentDrawer", {
      input: {
        tenantId: cloud.tenantId,
        branchId: cloud.branchId,
        employeeId: "user-amina",
        openingFloatMinor: 500_000,
        currency: "KES",
        paymentMethodIds: ["cash"],
      },
    });
  const draft = {
    tenantId: cloud.tenantId,
    branchId: cloud.branchId,
    branch: cloud.branchId,
    customer: "Walk-in",
    channel: "TAKEAWAY",
    cashier: "user-amina",
    lines: [
      {
        id: `line-${randomUUID()}`,
        productId: "menu-pilau",
        name: "PILAU",
        category: "Food",
        quantity: 1,
        unitPrice: 800,
        productionStation: "KITCHEN",
      },
    ],
  };
  const placed = await mutate("upsertAndSendKitchen", { draft });
  if (ticketOnly) return placed.orderId;
  const billed = await mutate("requestBillWithDraft", { orderId: placed.orderId, draft });
  const bill = billed.state.bills.find((row) => row.orderIds.includes(placed.orderId))!;
  await mutate("settleInvoice", {
    input: {
      tenantId: cloud.tenantId,
      invoiceId: bill.id,
      paymentMethodId: "cash",
      amount: bill.total,
    },
  });
  return placed.orderId;
}

const printing = async () => {
  await runtime.print.queueKitchenTickets();
  await runtime.print.processDue();
};
const onPaper = (text: string) => paper.filter((page) => page.includes(text)).length;

/** What Seramet online holds for the money side of the PC's sales. */
async function cloudMoney() {
  const one = async (sql: string) =>
    Number(Object.values((await cloud.db.prepare(sql).first<Record<string, unknown>>())!)[0]);
  return {
    receipts: await one("SELECT COUNT(*) AS n FROM receipts"),
    paidMinor: await one("SELECT COALESCE(SUM(amount_minor),0) AS n FROM payment_transactions"),
    unbalancedJournals: await one(
      `SELECT COUNT(*) AS n FROM (SELECT journal_entry_id FROM journal_lines
       GROUP BY tenant_id, journal_entry_id HAVING SUM(debit_minor)<>SUM(credit_minor)) AS x`,
    ),
  };
}

const cloudOrders = async () =>
  (
    await cloud.db
      .prepare("SELECT entity_id AS id FROM authoritative_records WHERE entity_type='state:orders'")
      .all<{ id: string }>()
  ).results!.map((row) => row.id);

// Seramet online keeps its records in PostgreSQL; local development uses SQLite.
describe.each(["SQLite", "PostgreSQL"])("with Seramet online on %s", (provider) => {
  let postgres: Awaited<ReturnType<typeof createPostgresTestDatabase>> | undefined;
  beforeEach(async () => {
    postgres = provider === "PostgreSQL" ? await createPostgresTestDatabase() : undefined;
    cloud = await createCloudFixture(postgres ? { database: postgres.db } : {});
    setting = undefined;
    directory = mkdtempSync(join(tmpdir(), "seramet-offline-sales-"));
    paper = [];
    printerOn = true;
    // One USB printer for everything, saved the way the Printers page leaves a new one.
    await cloud.db
      .prepare(
        `INSERT INTO hardware_devices (tenant_id,id,branch_id,device_type,name,trust_status,lifecycle_state,registered_at,payload_json)
         VALUES (?,'printer-till',?,'PRINTER','Till printer','ACTIVE','ACTIVATION_PENDING',?,?)`,
      )
      .bind(
        cloud.tenantId,
        cloud.branchId,
        new Date().toISOString(),
        JSON.stringify({
          printing: {
            name: "Till printer",
            bridgeId: "bridge-front-desk",
            branchId: cloud.branchId,
            transport: "WINDOWS",
            osPrinterName: "USB Receipt Printer",
            paperWidth: "80mm",
            encoding: "ascii",
            cutter: "partial",
            emphasis: true,
            roles: ["BILL", "RECEIPT", "KITCHEN", "BAR"],
            stations: ["KITCHEN"],
            copies: 1,
            enabled: true,
          },
        }),
      )
      .run();
    // Only the PC under test is connected.
    await cloud.db.prepare("UPDATE sync_devices SET status='REVOKED'").run();
    await start();
    const store = new Map<string, string>();
    await createBranchPcSetup({
      scope: { tenantId: cloud.tenantId, branchId: cloud.branchId },
      endpoint: `http://127.0.0.1:${runtime.http.port}`,
      storage: {
        getItem: (key) => store.get(key) ?? null,
        setItem: (key, value) => void store.set(key, value),
        removeItem: (key) => void store.delete(key),
      },
      localFetch: (input, init) =>
        fetch(input, {
          ...init,
          headers: { ...(init?.headers as object), origin: "https://pos.seramet.co.ke" },
        }),
      cloudFetch: async (path, init) => {
        const request = () => new Request(`${CLOUD_URL}${path}`, init);
        return (
          (await handleBranchActivationApi(request(), env())) ??
          (await handleHybridRolloutApi(request(), env())) ??
          (await handleOperationsApi(request(), env())) ??
          (await cloud.fetch(`${CLOUD_URL}${path}`, init))
        );
      },
    }).connect("Front desk");
    // Builds a whole database and starts the branch PC: seconds alone, over ten on a busy runner.
  }, 60_000);
  afterEach(async () => {
    await runtime?.stop("test");
    if (postgres) await postgres.close();
    else cloud?.close();
    rmSync(directory, { recursive: true, force: true });
    configureTransactionRecordIdNamespace(undefined);
    setConfigurationRepositoryForTests();
  });

  it.runIf(provider === "SQLite" && process.env["SERAMET_PRINT_SPEED"] === "1")(
    "measures offline submission through complete encoded ticket delivery",
    async () => {
      await offlineSales("on");
      await syncPass();
      cloud.network.offline = true;
      const token = await signIn("user-amina", "4826");
      const times: number[] = [];
      for (let i = 0; i < 50; i++) {
        const start = performance.now();
        await sell(token, false, true);
        await printing();
        times.push(performance.now() - start);
        expect(onPaper("END OF KITCHEN ORDER")).toBe(i + 1);
      }
      times.sort((a, b) => a - b);
      console.log("offline print ms", {
        count: times.length,
        p50: times[24],
        p95: times[47],
        max: times[49],
      });
      expect(times[49]).toBeLessThan(1000);
    },
    120000,
  );
  it("sells through an outage and a restart, sends each sale once, then hands the branch back", async () => {
    expect(await offlineSales()).toMatchObject({ state: "OFF", available: true });
    expect(await offlineSales("on")).toMatchObject({ state: "STARTING" });
    expect(await offlineSales("on")).toMatchObject({ state: "STARTING" }); // pressed twice
    await syncPass();
    expect(await offlineSales()).toMatchObject({ state: "ON" });
    expect(runtime.core.authority.current().mode).toBe("LOCAL_AUTHORITY");

    cloud.network.offline = true;
    const first = await sell(await signIn("user-amina", "4826"), true);
    await syncPass();
    await runtime.stop("the PC restarts with no internet");
    await start();
    const second = await sell(await signIn("user-amina", "4826"));
    expect(await cloudOrders()).toEqual([]);

    cloud.network.offline = false;
    await syncPass();
    await syncPass();
    expect((await cloudOrders()).sort()).toEqual([first, second].sort());
    expect(await cloudMoney()).toEqual({ receipts: 2, paidMinor: 160_000, unbalancedJournals: 0 });
    expect(await offlineSales()).toMatchObject({ state: "ON", heldForReview: 0 });

    expect(await offlineSales("off")).toMatchObject({ state: "STOPPING" });
    await syncPass();
    await syncPass();
    expect(await offlineSales()).toMatchObject({ state: "OFF" });
    expect(runtime.core.authority.current().mode).toBe("SHADOW");
    expect(await cloudOrders()).toHaveLength(2);
    // It can be turned on again later.
    await offlineSales("on");
    await syncPass();
    expect(await offlineSales()).toMatchObject({ state: "ON" });
  });

  it("prints tickets, bills and receipts with no internet, and says when it couldn't", async () => {
    await offlineSales("on");
    await syncPass();
    cloud.network.offline = true;
    const token = await signIn("user-amina", "4826");
    const order = await sell(token, true);
    await printing();
    expect(onPaper("END OF KITCHEN ORDER")).toBe(1);

    const state = await runtime.core.transactions.repository.loadState(cloud.tenantId);
    const receipt = state.receipts.find((row) => row.orderId === order)!;
    const print = (body: object) => local("print/document", token, body);
    const jobs = async () =>
      (await local("print/jobs", token)).body["jobs"] as Array<{ kind: string; status: string }>;
    const bill = { documentType: "BILL", recordId: receipt.invoiceId };

    // A long outage must recover without a second cashier request.
    printerOn = false;
    expect((await print(bill)).status).toBe(200);
    for (let attempt = 0; attempt < 5; attempt += 1)
      await runtime.print.processDue(new Date(Date.now() + 3_600_000));
    expect((await jobs()).find((job) => job.kind === "BILL")!.status).toBe("PENDING");
    expect(onPaper("INV #")).toBe(0);
    printerOn = true;
    await runtime.print.processDue(new Date(Date.now() + 3600000));
    await printing();
    expect(onPaper("INV #")).toBe(1);
    expect(onPaper("DUPLICATE COPY")).toBe(0);
    // A second bill is marked as a copy.
    await print(bill);
    await printing();
    expect(onPaper("DUPLICATE COPY")).toBe(1);

    const first = { documentType: "RECEIPT", recordId: receipt.id };
    await print(first);
    await printing();
    expect(onPaper("Tax validation")).toBe(1);
    expect(paper.at(-1)).toContain("800.00");
    expect((await print(first)).body["code"]).toBe("REPRINT_REASON_REQUIRED");
    await print({ ...first, reprintReason: "Customer asked for a copy" });
    await printing();
    expect(paper.at(-1)).toContain("DUPLICATE COPY");
    expect((await print({ documentType: "RECEIPT", recordId: "RC-NONE" })).status).toBe(404);

    // Seramet online accepts the PC's own printing records along with the sale.
    cloud.network.offline = false;
    await syncPass();
    await syncPass();
    expect(await offlineSales()).toMatchObject({ state: "ON", heldForReview: 0 });
    const online = await runtime.core.transactions.repository.loadState(cloud.tenantId);
    expect(online.kitchenPrintObligations!.map((row) => row.status)).toEqual(["BRIDGE_ACCEPTED"]);
    const stored = await cloud.db
      .prepare(
        "SELECT payload_json FROM authoritative_records WHERE entity_type IN ('state:receipts','state:kitchenPrintObligations') ORDER BY entity_type",
      )
      .all<{ payload_json: string }>();
    expect(stored.results!.map((row) => JSON.parse(row.payload_json))).toMatchObject([
      { status: "BRIDGE_ACCEPTED" },
      { reprints: [{ reason: "Customer asked for a copy" }] },
    ]);
  });

  it("lets nobody else start while paused, and keeps a branch that already started", async () => {
    setting = "off";
    await expect(offlineSales("on")).rejects.toThrow(/paused/);
    await syncPass();
    expect(await offlineSales()).toMatchObject({ state: "OFF", available: false });
    setting = undefined;
    await offlineSales("on");
    await syncPass();
    setting = "off";
    cloud.network.offline = true;
    const order = await sell(await signIn("user-amina", "4826"), true);
    cloud.network.offline = false;
    await syncPass();
    await syncPass();
    expect(await cloudOrders()).toEqual([order]);
    expect(await offlineSales()).toMatchObject({ state: "ON", heldForReview: 0 });
  });

  it("changes nothing until a manager turns it on", async () => {
    await syncPass();
    expect(await offlineSales()).toMatchObject({ state: "OFF", available: true });
    expect(runtime.core.authority.current().mode).toBe("SHADOW");
    // Nor can the PC give itself the branch.
    const granted = await local("authority/grant", await signIn("user-peter", "7391"), {
      reason: "Try it here",
    });
    expect(granted.body["code"]).toBe("LOCAL_AUTHORITY_NOT_CERTIFIED");
  });

  it("needs one recently seen PC, the device permission and the branch on screen", async () => {
    await expect(offlineSales("on", {}, { permissions: [] })).rejects.toThrow(/permission/);
    await expect(offlineSales("on", { branchId: "branch-east" })).rejects.toThrow(/changed/);
    await cloud.db
      .prepare(
        "UPDATE sync_devices SET last_seen_at='2026-01-01T00:00:00.000Z' WHERE status='ACTIVE'",
      )
      .run();
    await expect(offlineSales("on")).rejects.toThrow(/hasn't been online/);
    await cloud.db.prepare("UPDATE sync_devices SET status='ACTIVE'").run();
    await expect(offlineSales("on")).rejects.toThrow(/More than one PC/);
    await cloud.db.prepare("UPDATE sync_devices SET status='REVOKED'").run();
    await expect(offlineSales("on")).rejects.toThrow(/Connect the branch's main PC/);
    expect(await offlineSales()).toMatchObject({ state: "OFF" });
  });

  it("refuses at once when this PC is switched off by its own rule", async () => {
    await offlineSales("on");
    await syncPass();
    await offlineSales("off");
    await syncPass();
    await syncPass();
    const pc = await cloud.db
      .prepare("SELECT hardware_device_id AS id FROM sync_devices WHERE status='ACTIVE'")
      .first<{ id: string }>();
    const stored = await cloud.db
      .prepare("SELECT configuration_json AS policy FROM feature_flags WHERE tenant_id=? AND key=?")
      .bind(cloud.tenantId, HYBRID_POLICY_KEY)
      .first<{ policy: string }>();
    const policy = JSON.parse(stored!.policy) as { rules: object[] };
    policy.rules.push({
      capability: "cloud-ingest",
      enabled: false,
      branchId: cloud.branchId,
      deviceId: pc!.id,
    });
    await cloud.db
      .prepare("UPDATE feature_flags SET configuration_json=? WHERE tenant_id=? AND key=?")
      .bind(JSON.stringify(policy), cloud.tenantId, HYBRID_POLICY_KEY)
      .run();
    await expect(offlineSales("on")).rejects.toThrow(/not enabled for this/);
    expect(await offlineSales()).toMatchObject({ state: "OFF" });
  });

  it("can stop without the PC, holding what it sends later for review", async () => {
    await offlineSales("on");
    await syncPass();
    cloud.network.offline = true;
    await sell(await signIn("user-amina", "4826"), true);
    expect(await offlineSales("off")).toMatchObject({ state: "STOPPING" });
    expect(await offlineSales("off", { forced: true })).toMatchObject({ state: "OFF" });
    cloud.network.offline = false;
    await syncPass();
    await syncPass();
    expect(await cloudOrders()).toEqual([]);
    expect(await cloudMoney()).toMatchObject({ receipts: 0, paidMinor: 0 });
    const held = await offlineSales();
    expect(held.state).toBe("OFF");
    expect(held.heldForReview).toBeGreaterThan(0);
  });
});
