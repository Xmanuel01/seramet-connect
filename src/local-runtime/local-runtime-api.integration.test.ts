import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import {
  configureTransactionRecordIdNamespace,
  type TransactionState,
} from "@/lib/transaction-engine";
import { parseRuntimeConfig, type RuntimeConfig } from "@/local-runtime/config";
import { CREDENTIAL_SECRET } from "@/local-runtime/core";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { createSecretStore } from "@/local-runtime/secret-store";
import { startRuntime, type RunningRuntime } from "@/local-runtime/runtime";
import type { DeliveryOutcome } from "@/local-runtime/print-service";
import {
  CLOUD_URL,
  createCloudFixture,
  type CloudFixture,
} from "@/testing/local-runtime-cloud-fixture";

vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

let cloud: CloudFixture;
let runtime: RunningRuntime;
let directory: string;
let printed: Array<{ printer: string; bytes: number }>;
let printerOutcome: DeliveryOutcome;

const PRINTER = {
  name: "Kitchen printer",
  bridgeId: "bridge-local-test",
  transport: "TCP",
  host: "192.0.2.10",
  port: 9100,
  paperWidth: "80mm",
  encoding: "ascii",
  cutter: "partial",
  emphasis: true,
  roles: ["KITCHEN", "BAR", "RECEIPT", "FRONT"],
  stations: ["KITCHEN", "BAR"],
  copies: 1,
  enabled: true,
  kitchenMode: "PRINTER_ONLY",
};

async function start(overrides: Record<string, unknown> = {}) {
  const paths = resolveRuntimePaths(directory);
  const config: RuntimeConfig = parseRuntimeConfig({
    environment: "test",
    port: 0,
    cloudBaseUrl: CLOUD_URL,
    dataDirectory: directory,
    ...overrides,
  });
  const secrets = createSecretStore(paths.secrets, { protection: "file-permissions" });
  return startRuntime({
    config,
    paths,
    logger: silentLogger,
    migrationsDirectory: resolve(process.cwd(), "migrations"),
    fetch: cloud.fetch,
    secrets,
    background: false,
    printTransport: async (bytes, printer) => {
      printed.push({ printer: printer.name, bytes: bytes.length });
      return printerOutcome;
    },
  });
}

async function api(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string;
    headers?: Record<string, string>;
  } = {},
) {
  const response = await fetch(`http://127.0.0.1:${runtime.http.port}/local/v1/${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers: {
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function signIn(userId: string, pin: string) {
  const result = await api("auth/pin", { body: { userId, pin } });
  expect(result.status).toBe(200);
  return result.body["token"] as string;
}

let commandNumber = 0;
async function mutate(token: string, action: string, payload: unknown, key?: string) {
  commandNumber += 1;
  return api("transactions/mutate", {
    token,
    body: { action, payload, idempotencyKey: key ?? `command:${randomUUID()}` },
  });
}

const line = (name: string, unitPrice: number, quantity: number, station = "KITCHEN") => ({
  id: `line-${name}-${randomUUID().slice(0, 8)}`,
  productId: `menu-${name.toLowerCase()}`,
  name,
  category: "Food",
  quantity,
  unitPrice,
  productionStation: station,
});

function draft(channel: string, lines: ReturnType<typeof line>[], cashier = "user-amina") {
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

async function initialised() {
  const bootstrap = await api("installation/bootstrap", { body: {} });
  expect(bootstrap.status, JSON.stringify(bootstrap.body)).toBe(200);
  const supervisor = await signIn("user-peter", "7391");
  const grant = await api("authority/grant", {
    token: supervisor,
    body: { reason: "Phase 3 certification" },
  });
  expect(grant.status, JSON.stringify(grant.body)).toBe(200);
  return supervisor;
}

beforeEach(async () => {
  printed = [];
  printerOutcome = { stage: "BYTES_SUBMITTED", code: "WRITE_COMPLETE" };
  commandNumber = 0;
  cloud = await createCloudFixture();
  // A network printer for the till's branch, configured in the cloud like any other device.
  await cloud.db
    .prepare(
      `INSERT INTO hardware_devices (tenant_id,id,branch_id,device_type,name,trust_status,lifecycle_state,registered_at,payload_json)
       VALUES (?,?,?,'PRINTER','Kitchen printer','ACTIVE','ACTIVATION_PENDING',?,?)`,
    )
    .bind(
      cloud.tenantId,
      "printer-kitchen",
      cloud.branchId,
      new Date().toISOString(),
      JSON.stringify({ printing: { ...PRINTER, branchId: cloud.branchId } }),
    )
    .run();
  directory = mkdtempSync(join(tmpdir(), "seramet-runtime-api-"));
  createSecretStore(resolveRuntimePaths(directory).secrets, { protection: "file-permissions" });
  runtime = await start();
  runtime.core.secrets.set(CREDENTIAL_SECRET, cloud.credential);
});

afterEach(async () => {
  await runtime?.stop("test");
  cloud?.close();
  rmSync(directory, { recursive: true, force: true });
  configureTransactionRecordIdNamespace(undefined);
  setConfigurationRepositoryForTests();
});

describe("local API security", () => {
  it("refuses foreign hosts, foreign origins, non-JSON writes and missing sessions", async () => {
    const port = runtime.http.port;
    const rebinding = await new Promise<number>((resolveStatus, reject) => {
      const request = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/local/v1/health",
          headers: { host: `evil.example:${port}` },
        },
        (response) => {
          response.resume();
          resolveStatus(response.statusCode ?? 0);
        },
      );
      request.on("error", reject);
      request.end();
    });
    expect(rebinding).toBe(421);
    const foreign = await api("health", { headers: { origin: "https://evil.example" } });
    expect(foreign.status).toBe(403);
    expect(foreign.body["code"]).toBe("ORIGIN_NOT_ALLOWED");
    const allowed = await api("health", { headers: { origin: "https://pos.seramet.co.ke" } });
    expect(allowed.status).toBe(200);
    const preflight = await fetch(`http://127.0.0.1:${port}/local/v1/transactions/mutate`, {
      method: "OPTIONS",
      headers: { origin: "https://pos.seramet.co.ke", "access-control-request-method": "POST" },
    });
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://pos.seramet.co.ke");
    expect(preflight.headers.get("access-control-allow-private-network")).toBe("true");
    const form = await fetch(`http://127.0.0.1:${port}/local/v1/auth/pin`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "userId=user-amina&pin=4826",
    });
    expect(form.status).toBe(415);
    expect((await api("transactions")).status).toBe(401);
    expect((await api("transactions", { token: "not-a-real-session-token-xxxxxxxx" })).status).toBe(
      401,
    );
    const huge = await api("auth/pin", { body: { userId: "x".repeat(70_000), pin: "1234" } });
    expect(huge.status).toBe(413);
  });
});

describe("offline trading through the local API", () => {
  it("bootstraps, signs in offline and runs dine-in, takeaway and delivery with cash", async () => {
    await initialised();
    cloud.network.offline = true;
    const cashier = await signIn("user-amina", "4826");
    // Drawer.
    const drawer = await mutate(cashier, "openPaymentDrawer", {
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
    expect(drawer.status, JSON.stringify(drawer.body)).toBe(200);

    const orders: Array<{ id: string; channel: string }> = [];
    for (const [channel, lines] of [
      ["DINE_IN", [line("NYAMA", 1200, 1), line("JUICE", 250, 2, "BAR")]],
      ["TAKEAWAY", [line("PILAU", 800, 2)]],
      ["DELIVERY", [line("NYAMA", 1200, 2)]],
    ] as const) {
      const placed = await mutate(cashier, "upsertAndSendKitchen", {
        draft: draft(channel, [...lines]),
      });
      expect(placed.status, JSON.stringify(placed.body)).toBe(200);
      const state = placed.body["state"] as TransactionState;
      const order = state.orders.find((row) => !orders.some((known) => known.id === row.id))!;
      expect(order.id).toMatch(/^ORD-L[0-9A-Z]{7}-\d{5}$/);
      orders.push({ id: order.id, channel });
    }
    // Kitchen tickets were claimed and sent to the local printer, once each.
    await runtime.print.queueKitchenTickets();
    await runtime.print.processDue();
    const jobs = (await api("print/jobs", { token: cashier })).body["jobs"] as Array<{
      status: string;
      kind: string;
    }>;
    expect(
      jobs
        .filter((job) => job.kind === "KOT" || job.kind === "BOT")
        .every((job) => job.status === "SENT"),
      JSON.stringify(jobs),
    ).toBe(true);
    expect(jobs.some((job) => job.kind === "BOT")).toBe(true);
    const printedBefore = printed.length;
    await runtime.print.queueKitchenTickets();
    await runtime.print.processDue();
    expect(printed.length).toBe(printedBefore);

    // Bill and settle each with cash; the first with change.
    for (const [index, order] of orders.entries()) {
      const state = (await api("transactions", { token: cashier })).body[
        "state"
      ] as TransactionState;
      const current = state.orders.find((row) => row.id === order.id)!;
      const billed = await mutate(cashier, "requestBillWithDraft", {
        orderId: order.id,
        draft: draft(current.channel, current.lines as never),
      });
      expect(billed.status, JSON.stringify(billed.body)).toBe(200);
      const bill = (billed.body["state"] as TransactionState).bills.find((row) =>
        row.orderIds.includes(order.id),
      )!;
      expect(bill.id).toMatch(/^BILL-L[0-9A-Z]{7}-\d{5}$/);
      const settled = await mutate(cashier, "settleInvoice", {
        input: {
          tenantId: cloud.tenantId,
          invoiceId: bill.id,
          paymentMethodId: "cash",
          amount: bill.total + (index === 0 ? 300 : 0),
        },
      });
      expect(settled.status, JSON.stringify(settled.body)).toBe(200);
      const after = settled.body["state"] as TransactionState;
      expect(after.bills.find((row) => row.id === bill.id)!.paymentStatus).toBe("PAID");
    }
    const final = (await api("transactions", { token: cashier })).body["state"] as TransactionState;
    const receipts = final.receipts.filter((receipt) =>
      orders.some((order) => order.id === receipt.orderId),
    );
    expect(receipts).toHaveLength(3);
    // Every local commit is in the outbound queue, held, with its events.
    const outbound = runtime.core.database.all<{
      upload_status: string;
      first_event_sequence: number | null;
    }>("SELECT upload_status, first_event_sequence FROM local_outbound_commands");
    expect(outbound.length).toBeGreaterThanOrEqual(1 + 3 + 3 * 2);
    expect(outbound.every((row) => row.upload_status === "HELD")).toBe(true);
    // Documents are recorded as not fiscalised.
    const documents = runtime.core.database.all<{ fiscal_status: string }>(
      "SELECT fiscal_status FROM local_documents",
    );
    expect(documents.length).toBeGreaterThanOrEqual(6);
    expect(documents.every((row) => row.fiscal_status === "NOT_SUBMITTED")).toBe(true);
    // Receipt printing: first print deduplicated, reprint needs a reason and is marked.
    const receiptId = receipts[0]!.id;
    expect(
      (await api("print/receipt", { token: cashier, body: { receiptId } })).body["queued"],
    ).toBe(true);
    // The receipt repeats the bill's items and total and says it is not yet tax-validated.
    const receiptJob = runtime.core.database.get<{ document_json: string }>(
      "SELECT document_json FROM local_print_jobs WHERE kind='RECEIPT' AND source_id=?",
      receiptId,
    )!;
    const receiptBill = final.bills.find((bill) => bill.id === receipts[0]!.invoiceId)!;
    expect(receiptJob.document_json).toContain("NYAMA");
    expect(receiptJob.document_json).toContain(receiptBill.total.toLocaleString("en-KE"));
    expect(receiptJob.document_json).toContain("Tax validation");
    expect((await api("print/receipt", { token: cashier, body: { receiptId } })).status).toBe(400);
    const reprint = await api("print/receipt", {
      token: cashier,
      body: { receiptId, reprintReason: "Customer asked" },
    });
    expect(reprint.body["queued"]).toBe(true);
  });

  it("never settles an external payment offline and keeps references unverified and unique", async () => {
    await initialised();
    cloud.network.offline = true;
    const cashier = await signIn("user-amina", "4826");
    const placed = await mutate(cashier, "upsertAndSendKitchen", {
      draft: draft("TAKEAWAY", [line("PILAU", 800, 1)]),
    });
    const order = (placed.body["state"] as TransactionState).orders[0]!;
    const billed = await mutate(cashier, "requestBillWithDraft", {
      orderId: order.id,
      draft: draft("TAKEAWAY", order.lines as never),
    });
    const bill = (billed.body["state"] as TransactionState).bills.find((row) =>
      row.orderIds.includes(order.id),
    )!;
    const mpesa = await mutate(cashier, "settleInvoice", {
      input: {
        tenantId: cloud.tenantId,
        invoiceId: bill.id,
        paymentMethodId: "mpesa",
        amount: bill.total,
        reference: "QHT4K2LM9X",
      },
    });
    expect(mpesa.status).toBe(409);
    expect(mpesa.body["code"]).toBe("EXTERNAL_PAYMENT_UNAVAILABLE_OFFLINE");
    const configured = await mutate(cashier, "applyConfiguredPayment", {
      invoiceId: bill.id,
      paymentMethodId: "card",
      amountMinor: bill.total * 100,
    });
    expect(configured.body["code"]).toBe("EXTERNAL_PAYMENT_UNAVAILABLE_OFFLINE");
    const recorded = await api("payments/references", {
      token: cashier,
      body: {
        invoiceId: bill.id,
        paymentMethodId: "mpesa",
        reference: "qht4 k2lm9x",
        amountMinor: bill.total * 100,
      },
    });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(200);
    expect(recorded.body).toMatchObject({
      status: "MANUALLY_RECORDED_UNVERIFIED",
      invoiceSettled: false,
    });
    const duplicate = await api("payments/references", {
      token: cashier,
      body: {
        invoiceId: bill.id,
        paymentMethodId: "mpesa",
        reference: "QHT4K2LM9X",
        amountMinor: 100,
      },
    });
    expect(duplicate.body["code"]).toBe("AMOUNT_EXCEEDS_OUTSTANDING");
    const state = (await api("transactions", { token: cashier })).body["state"] as TransactionState;
    expect(state.bills.find((row) => row.id === bill.id)!.paymentStatus).toBe("UNPAID");
    expect(state.payments.filter((payment) => payment.invoiceId === bill.id)).toHaveLength(0);
  });

  it("answers a repeated command from its idempotency record without a second sale", async () => {
    await initialised();
    const cashier = await signIn("user-amina", "4826");
    const key = `command:${randomUUID()}`;
    const payload = { draft: draft("TAKEAWAY", [line("PILAU", 800, 1)]) };
    const first = await mutate(cashier, "upsertAndSendKitchen", payload, key);
    const second = await mutate(cashier, "upsertAndSendKitchen", payload, key);
    expect(first.body["duplicate"]).toBe(false);
    expect(second.body["duplicate"]).toBe(true);
    const state = (await api("transactions", { token: cashier })).body["state"] as TransactionState;
    expect(state.orders).toHaveLength(1);
    expect(
      runtime.core.database.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM local_outbound_commands WHERE action='upsertAndSendKitchen'",
      )!.n,
    ).toBe(1);
    // Same key, different request: refused.
    const reused = await mutate(
      cashier,
      "upsertAndSendKitchen",
      { draft: draft("TAKEAWAY", [line("NYAMA", 1200, 1)]) },
      key,
    );
    expect(reused.status).toBe(409);
  });

  it("refuses to change records the cloud created and commands that are not offline-eligible", async () => {
    // A cloud order exists for the branch before the till is set up.
    const placed = await cloud.cloudRepository.commitMutation({
      actor: { ...cloud.manager, permissions: cloud.manager.permissions },
      action: "upsertAndSendKitchen",
      payload: { draft: draft("TAKEAWAY", [line("PILAU", 800, 1)], "user-peter") },
      idempotencyKey: "cloud-order-1",
      requestHash: "cloud-order-1",
      correlationId: "cloud-order-1",
    });
    const cloudOrder = placed.state.orders[0]!;
    expect(cloudOrder.id).toMatch(/^ORD-\d{5}$/);
    await initialised();
    const cashier = await signIn("user-amina", "4826");
    const state = (await api("transactions", { token: cashier })).body["state"] as TransactionState;
    expect(state.orders.map((row) => row.id)).toContain(cloudOrder.id);
    const refused = await mutate(cashier, "requestBillWithDraft", {
      orderId: cloudOrder.id,
      draft: draft("TAKEAWAY", cloudOrder.lines as never),
    });
    expect(refused.status).toBe(409);
    expect(refused.body["code"]).toBe("RECORD_OWNED_BY_CLOUD");
    const close = await mutate(cashier, "closeBusinessDay", {
      businessDate: "2026-12-19",
      drawerCounts: [],
      confirmed: true,
    });
    expect(close.status).toBe(422);
    expect(close.body["code"]).toBe("NOT_ELIGIBLE_OFFLINE");
  });

  it("stays read-only in shadow mode and cannot take authority in production", async () => {
    await api("installation/bootstrap", { body: {} });
    const cashier = await signIn("user-amina", "4826");
    const refused = await mutate(cashier, "upsertAndSendKitchen", {
      draft: draft("TAKEAWAY", [line("PILAU", 800, 1)]),
    });
    expect(refused.body["code"]).toBe("LOCAL_WRITE_AUTHORITY_REQUIRED");
    expect((await api("transactions", { token: cashier })).status).toBe(200);
    // The cashier has no device.activate permission.
    expect((await api("authority/grant", { token: cashier, body: { reason: "Try" } })).status).toBe(
      403,
    );
    await runtime.stop("restart as production");
    runtime = await start({ environment: "production" });
    const supervisor = await signIn("user-peter", "7391");
    const grant = await api("authority/grant", {
      token: supervisor,
      body: { reason: "Production pilot" },
    });
    expect(grant.status).toBe(403);
    expect(grant.body["code"]).toBe("LOCAL_AUTHORITY_NOT_CERTIFIED");
  });

  it("keeps committed sales, sessions and the queue across a restart", async () => {
    await initialised();
    const cashier = await signIn("user-amina", "4826");
    const placed = await mutate(cashier, "upsertAndSendKitchen", {
      draft: draft("DINE_IN", [line("NYAMA", 1200, 1)]),
    });
    expect(placed.status).toBe(200);
    const port = runtime.http.port;
    await runtime.stop("restart");
    runtime = await start();
    expect(runtime.http.port).not.toBe(0);
    void port;
    const state = (await api("transactions", { token: cashier })).body["state"] as TransactionState;
    expect(state.orders).toHaveLength(1);
    const next = await mutate(cashier, "upsertAndSendKitchen", {
      draft: draft("TAKEAWAY", [line("PILAU", 800, 1)]),
    });
    expect(next.status).toBe(200);
    const ids = (next.body["state"] as TransactionState).orders.map((row) => row.id).sort();
    expect(new Set(ids).size).toBe(2);
  });
});

describe("local diagnostics", () => {
  it("shows managers the till's state without secrets and refuses cashiers", async () => {
    const supervisor = await initialised();
    const cashier = await signIn("user-amina", "4826");
    expect((await api("diagnostics", { token: cashier })).status).toBe(403);
    const result = await api("diagnostics", { token: supervisor });
    expect(result.status).toBe(200);
    const text = JSON.stringify(result.body);
    expect(text).not.toMatch(/fencingToken|ssd1\.|pepper|hash_base64/);
    const authority = result.body["authority"] as Record<string, unknown>;
    expect(authority["mode"]).toBe("LOCAL_AUTHORITY");
    const outbound = result.body["outbound"] as Record<string, unknown>;
    // Phase 4 uploads held commands (Phase 3 kept them all on the till).
    expect(outbound["uploadEnabled"]).toBe(true);
    expect(Array.isArray(outbound["byOutcome"])).toBe(true);
    // No update manifest is configured here, so no update check runs.
    expect(result.body["update"]).toEqual({ configured: false });
  });
});
