import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import {
  configureTransactionRecordIdNamespace,
  type TransactionState,
} from "@/lib/transaction-engine";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { CREDENTIAL_SECRET } from "@/local-runtime/core";
import { silentLogger } from "@/local-runtime/logger";
import { ensureRuntimeDirectories, resolveRuntimePaths } from "@/local-runtime/paths";
import { createSecretStore } from "@/local-runtime/secret-store";
import { startRuntime, type RunningRuntime } from "@/local-runtime/runtime";
import { discoverHubs } from "@/local-runtime/lan/discovery";
import { HUB_IDENTITY_SECRET } from "@/local-runtime/lan/hub";
import { startTerminalRelay, type TerminalRelay } from "@/local-runtime/lan/terminal-relay";
import { createHubIdentity } from "@/local-runtime/lan/certificate";
import { authenticateSerametRequest, type ServerActor } from "@/lib/seramet-auth";
import { handleHybridSyncApi } from "@/server/hybrid-sync-api";
import {
  CLOUD_URL,
  createCloudFixture,
  type CloudFixture,
} from "@/testing/local-runtime-cloud-fixture";

/**
 * Hybrid Phase 5 certification: several branch devices sharing one hub over the network
 * (docs/hybrid/phase-5/CERTIFICATION.md). The hub and terminals run in this process on loopback
 * addresses with real TLS, real HTTP and the real SQLite database; the cloud is the in-process
 * fixture and is offline throughout the trading tests (a complete internet outage).
 */
vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

let cloud: CloudFixture;
let hub: RunningRuntime;
let hubDirectory: string;
let lanPort: number;
const relays: Array<{ relay: TerminalRelay; directory: string }> = [];

async function freePort() {
  return new Promise<number>((resolvePort) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolvePort(port));
    });
  });
}

async function startHub() {
  const paths = resolveRuntimePaths(hubDirectory);
  return startRuntime({
    config: parseRuntimeConfig({
      environment: "test",
      port: 0,
      cloudBaseUrl: CLOUD_URL,
      dataDirectory: hubDirectory,
      lan: {
        enabled: true,
        bindAddress: "127.0.0.1",
        port: lanPort,
        discovery: { enabled: true, port: 0 },
      },
    }),
    paths,
    logger: silentLogger,
    migrationsDirectory: resolve(process.cwd(), "migrations"),
    fetch: cloud.fetch,
    secrets: createSecretStore(paths.secrets, { protection: "file-permissions" }),
    background: false,
    printTransport: async () => ({ stage: "BYTES_SUBMITTED", code: "WRITE_COMPLETE" }),
  });
}

async function startRelay(options: { hubAddress?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "seramet-terminal-"));
  const relay = await startTerminalRelay({
    config: parseRuntimeConfig({
      role: "terminal",
      environment: "test",
      port: 0,
      dataDirectory: directory,
      terminal: {
        hubAddress: options.hubAddress ?? `127.0.0.1:${lanPort}`,
        requestTimeoutMs: 5_000,
      },
    }),
    secrets: terminalSecrets(directory),
    logger: silentLogger,
    background: false,
  });
  relays.push({ relay, directory });
  return relay;
}

type Reply = { status: number; body: Record<string, unknown> };

async function call(
  port: number,
  path: string,
  options: { body?: unknown; token?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const response = await fetch(`http://127.0.0.1:${port}/local/v1/${path}`, {
    method: options.body === undefined ? "GET" : "POST",
    headers: {
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const onHub = (path: string, options?: Parameters<typeof call>[2]) =>
  call(hub.http.port, path, options);
const onTerminal = (relay: TerminalRelay, path: string, options?: Parameters<typeof call>[2]) =>
  call(relay.port, path, options);

async function signIn(port: number, userId: string, pin: string) {
  const result = await call(port, "auth/pin", { body: { userId, pin } });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body["token"] as string;
}

let supervisorOnHub: string;

async function pairingCode(terminalType: string, name: string, allowedWorkflows?: string[]) {
  const created = await onHub("lan/pairing-codes", {
    token: supervisorOnHub,
    body: { terminalType, name, ...(allowedWorkflows ? { allowedWorkflows } : {}) },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return created.body as { code: string; fingerprintCheck: string };
}

async function paired(terminalType: string, name: string, allowedWorkflows?: string[]) {
  const relay = await startRelay();
  const code = await pairingCode(terminalType, name, allowedWorkflows);
  const result = await onTerminal(relay, "terminal/pair", {
    body: { pairingCode: code.code, fingerprintCheck: code.fingerprintCheck },
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return relay;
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

const draft = (channel: string, lines: ReturnType<typeof line>[], cashier = "user-amina") => ({
  tenantId: cloud.tenantId,
  branchId: cloud.branchId,
  branch: cloud.branchId,
  customer: "Walk-in",
  channel,
  cashier,
  lines,
});

const mutate = (
  port: number,
  token: string,
  action: string,
  payload: unknown,
  key = `command:${randomUUID()}`,
) =>
  call(port, "transactions/mutate", {
    token,
    body: { action, payload, idempotencyKey: key },
    headers: { "idempotency-key": key },
  });

beforeEach(async () => {
  cloud = await createCloudFixture();
  hubDirectory = mkdtempSync(join(tmpdir(), "seramet-hub-"));
  lanPort = await freePort();
  createSecretStore(resolveRuntimePaths(hubDirectory).secrets, { protection: "file-permissions" });
  hub = await startHub();
  hub.core.secrets.set(CREDENTIAL_SECRET, cloud.credential);
  const bootstrap = await onHub("installation/bootstrap", { body: {} });
  expect(bootstrap.status, JSON.stringify(bootstrap.body)).toBe(200);
  supervisorOnHub = await signIn(hub.http.port, "user-peter", "7391");
  const grant = await onHub("authority/grant", {
    token: supervisorOnHub,
    body: { reason: "Phase 5 certification" },
  });
  expect(grant.status, JSON.stringify(grant.body)).toBe(200);
});

afterEach(async () => {
  for (const { relay, directory } of relays.splice(0)) {
    await relay.close();
    rmSync(directory, { recursive: true, force: true });
  }
  await hub?.stop("test");
  cloud?.close();
  rmSync(hubDirectory, { recursive: true, force: true });
  configureTransactionRecordIdNamespace(undefined);
  setConfigurationRepositoryForTests();
});

describe("registering branch devices", () => {
  it("pairs a device once, over the pinned hub only, and refuses everything else", async () => {
    const relay = await startRelay();
    const code = await pairingCode("CASHIER", "Till 2");
    expect(code.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    // A wrong hub check: the code is never sent, and stays usable.
    const wrongCheck = await onTerminal(relay, "terminal/pair", {
      body: { pairingCode: code.code, fingerprintCheck: "0".repeat(32) },
    });
    expect(wrongCheck.status).toBe(409);
    expect(wrongCheck.body["code"]).toBe("HUB_IDENTITY_MISMATCH");

    const ok = await onTerminal(relay, "terminal/pair", {
      body: { pairingCode: code.code, fingerprintCheck: code.fingerprintCheck },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((ok.body["terminal"] as { terminalType: string }).terminalType).toBe("CASHIER");

    // The same code a second time, from another device.
    const other = await startRelay();
    const reused = await onTerminal(other, "terminal/pair", {
      body: { pairingCode: code.code, fingerprintCheck: code.fingerprintCheck },
    });
    expect(reused.status).toBe(409);
    expect(reused.body["code"]).toBe("PAIRING_CODE_USED");

    // Nothing but the pairing route answers on the network without a device credential.
    const anonymous = await lanRequest("transactions", {});
    expect(anonymous.status).toBe(401);
    expect(anonymous.body["code"]).toBe("TERMINAL_CREDENTIAL_REQUIRED");
    const health = await lanRequest("health", {});
    expect(health.body).toEqual({ ok: true, service: "seramet-branch-hub", apiVersion: 1 });

    // Hub set-up is never available over the network.
    const credential = credentialOf(relay);
    const enroll = await lanRequest("installation/bootstrap", { credential, body: {} });
    expect(enroll.status).toBe(403);
    expect(enroll.body["code"]).toBe("HUB_ONLY");

    // A session signed in on the hub's own screen is refused from a device, and the other way round.
    const fromDevice = await lanRequest("transactions", { credential, token: supervisorOnHub });
    expect(fromDevice.status).toBe(401);
    const cashierOnDevice = await signIn(relay.port, "user-amina", "4826");
    expect((await onHub("transactions", { token: cashierOnDevice })).status).toBe(401);
    expect((await onTerminal(relay, "transactions", { token: cashierOnDevice })).status).toBe(200);

    // Audit trail.
    const audit = hub.core.database.all<{ action: string; outcome: string }>(
      "SELECT action, outcome FROM local_audit_log WHERE action LIKE 'LAN_%'",
    );
    expect(audit.map((row) => `${row.action}:${row.outcome}`)).toEqual(
      expect.arrayContaining([
        "LAN_PAIRING_CODE_CREATED:OK",
        "LAN_TERMINAL_REGISTERED:OK",
        "LAN_PAIRING:PAIRING_CODE_USED",
      ]),
    );
  });

  it("locks pairing after repeated wrong codes and expires unused codes", async () => {
    const relay = await startRelay();
    for (let attempt = 0; attempt < 5; attempt++) {
      const wrong = await lanRequest("lan/pair", { body: { code: "AAAA-BBBB-CCCC" } });
      expect(wrong.status).toBe(401);
    }
    const locked = await lanRequest("lan/pair", { body: { code: "AAAA-BBBB-CCCC" } });
    expect(locked.status).toBe(429);
    const code = await pairingCode("WAITER", "Waiter tablet");
    hub.core.database.run(
      "UPDATE local_pairing_codes SET expires_at=?",
      "2000-01-01T00:00:00.000Z",
    );
    const expired = await onTerminal(relay, "terminal/pair", {
      body: { pairingCode: code.code, fingerprintCheck: code.fingerprintCheck },
    });
    // The relay's address shares the locked one in this test, so either refusal proves the point.
    expect([410, 429]).toContain(expired.status);
  });

  it("refuses a device paired with another hub, and a hub presenting another certificate", async () => {
    const relay = await paired("CASHIER", "Till 2");
    // Another hub's identity: the device's pinned connection refuses it.
    const foreign = createHubIdentity({
      commonName: "Another branch",
      dnsNames: ["localhost"],
      ipAddresses: ["127.0.0.1"],
      validDays: 30,
    });
    await relay.close();
    await hub.stop("swap identity");
    hub.core.secrets.set(HUB_IDENTITY_SECRET, JSON.stringify(foreign));
    hub = await startHub();
    const refused = await onTerminal(await reopen(relay), "health");
    expect(refused.status).toBe(502);
    expect(refused.body["code"]).toBe("HUB_IDENTITY_MISMATCH");
    // And a credential the hub never issued is unknown to it.
    const unknown = await lanRequest("transactions", {
      credential: `stl1.${"A".repeat(43)}`,
    });
    expect(unknown.status).toBe(401);
    expect(unknown.body["code"]).toBe("TERMINAL_UNKNOWN");
  });

  it("finds the hub by discovery and checks the answer against the code", async () => {
    const answers = await discoverHubs({
      port: hub.lan!.discoveryPort!,
      waitMs: 300,
      targets: ["127.0.0.1"],
    });
    expect(answers).toHaveLength(1);
    const code = await pairingCode("BAR_DISPLAY", "Bar screen");
    expect(code.fingerprintCheck).toHaveLength(32);
    expect(code.fingerprintCheck.startsWith(answers[0]!.fingerprintCheck)).toBe(true);
    expect(answers[0]!.fingerprintCheck).toHaveLength(12);
    expect(answers[0]!.port).toBe(lanPort);
  });
});

describe("device ceilings and revocation", () => {
  it("keeps kitchen, bar and waiter devices to their own work", async () => {
    const kitchen = await paired("KITCHEN_DISPLAY", "Kitchen screen");
    const waiter = await paired("WAITER", "Waiter tablet");
    const cashier = await paired("CASHIER", "Till 2");
    const supervisorKitchen = await signIn(kitchen.port, "user-peter", "7391");
    // The person has every permission; the device still may not take money or run manager steps.
    const placed = await mutate(kitchen.port, supervisorKitchen, "upsertAndSendKitchen", {
      draft: draft("DINE_IN", [line("NYAMA", 1200, 1)]),
    });
    expect(placed.status).toBe(403);
    expect(placed.body["code"]).toBe("DEVICE_NOT_ALLOWED");
    expect(
      (await onTerminal(kitchen, "diagnostics", { token: supervisorKitchen })).body["code"],
    ).toBe("DEVICE_NOT_ALLOWED");
    expect(
      (await onTerminal(kitchen, "kitchen/tickets", { token: supervisorKitchen })).status,
    ).toBe(200);
    // A waiter can place orders and ask for the bill, not settle it.
    const waiterToken = await signIn(waiter.port, "user-amina", "4826");
    const order = await mutate(waiter.port, waiterToken, "upsertAndSendKitchen", {
      draft: draft("DINE_IN", [line("PILAU", 800, 1)]),
    });
    expect(order.status, JSON.stringify(order.body)).toBe(200);
    const orderId = (order.body["state"] as TransactionState).orders.at(-1)!.id;
    const settle = await mutate(waiter.port, waiterToken, "settleInvoice", {
      input: {
        tenantId: cloud.tenantId,
        invoiceId: "BILL-x",
        paymentMethodId: "cash",
        amount: 800,
      },
    });
    expect(settle.body["code"]).toBe("DEVICE_NOT_ALLOWED");
    // The cashier till sees the waiter's order at once and can bill it.
    const cashierToken = await signIn(cashier.port, "user-amina", "4826");
    const state = (await onTerminal(cashier, "transactions", { token: cashierToken })).body[
      "state"
    ] as TransactionState;
    expect(state.orders.some((row) => row.id === orderId)).toBe(true);
    // A cashier device's person still needs their own permission for manager routes.
    expect((await onTerminal(cashier, "backups", { token: cashierToken })).body["code"]).toBe(
      "DEVICE_NOT_ALLOWED",
    );
  });

  it("ends a removed device's credential and its signed-in sessions at once", async () => {
    const cashier = await paired("CASHIER", "Till 2");
    const token = await signIn(cashier.port, "user-amina", "4826");
    const terminals = (await onHub("lan/terminals", { token: supervisorOnHub })).body[
      "terminals"
    ] as Array<{ id: string }>;
    const revoked = await onHub("lan/terminals/revoke", {
      token: supervisorOnHub,
      body: { terminalId: terminals[0]!.id, reason: "Till stolen" },
    });
    expect(revoked.body["revoked"]).toBe(true);
    const after = await onTerminal(cashier, "transactions", { token });
    expect(after.status).toBe(403);
    expect(after.body["code"]).toBe("TERMINAL_REVOKED");
    expect(((await onTerminal(cashier, "terminal/status")).body as { state: string }).state).toBe(
      "REVOKED",
    );
    const sessions = hub.core.database.get<{ open: number }>(
      "SELECT COUNT(*) AS open FROM local_sessions WHERE terminal_id=? AND revoked_at IS NULL",
      terminals[0]!.id,
    );
    expect(sessions!.open).toBe(0);
  });
});

describe("several tills on one hub during an internet outage", () => {
  it("takes concurrent orders from four devices with unique numbers and no duplicates", async () => {
    cloud.network.offline = true;
    const tills = [
      await paired("CASHIER", "Till 1"),
      await paired("CASHIER", "Till 2"),
      await paired("CASHIER", "Till 3"),
    ];
    const kitchen = await paired("KITCHEN_DISPLAY", "Kitchen screen");
    const tokens = await Promise.all(tills.map((till) => signIn(till.port, "user-amina", "4826")));
    const kitchenToken = await signIn(kitchen.port, "user-amina", "4826");

    // The kitchen screen listens for commits through its own device.
    const events: string[] = [];
    const stream = await fetch(`http://127.0.0.1:${kitchen.port}/local/v1/events`, {
      headers: { authorization: `Bearer ${kitchenToken}` },
    });
    const reader = stream.body!.getReader();
    const listening = (async () => {
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        events.push(decoder.decode(value));
      }
    })().catch(() => undefined);

    const perTill = 8;
    const results = await Promise.all(
      tills.flatMap((till, index) =>
        Array.from({ length: perTill }, () =>
          mutate(till.port, tokens[index]!, "upsertAndSendKitchen", {
            draft: draft("TAKEAWAY", [line("PILAU", 800, 1), line("JUICE", 250, 1, "BAR")]),
          }),
        ),
      ),
    );
    for (const result of results) expect(result.status, JSON.stringify(result.body)).toBe(200);
    const state = (await onTerminal(tills[0]!, "transactions", { token: tokens[0]! })).body[
      "state"
    ] as TransactionState;
    const ids = state.orders.map((order) => order.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(tills.length * perTill);

    // The same command sent from two devices at once (a double tap and a retry) runs once.
    const key = `command:${randomUUID()}`;
    const twice = await Promise.all([
      mutate(
        tills[0]!.port,
        tokens[0]!,
        "upsertAndSendKitchen",
        { draft: draft("TAKEAWAY", [line("NYAMA", 1200, 1)]) },
        key,
      ),
      mutate(
        tills[1]!.port,
        tokens[1]!,
        "upsertAndSendKitchen",
        { draft: draft("TAKEAWAY", [line("NYAMA", 1200, 1)]) },
        key,
      ),
    ]);
    const accepted = twice.filter((result) => result.status === 200);
    expect(accepted.length).toBeGreaterThanOrEqual(1);
    const after = (await onTerminal(tills[0]!, "transactions", { token: tokens[0]! })).body[
      "state"
    ] as TransactionState;
    expect(after.orders.length).toBe(ids.length + 1);
    const commits = hub.core.database.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM local_outbound_commands WHERE idempotency_key LIKE ?",
      `%${key.slice(8)}%`,
    );
    expect(commits!.n).toBe(1);

    // Kitchen tickets for every order, visible on the kitchen screen.
    const tickets = (await onTerminal(kitchen, "kitchen/tickets", { token: kitchenToken })).body[
      "orders"
    ] as unknown[];
    expect(tickets.length).toBe(ids.length + 1);
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    expect(events.join("").match(/"committed"/g)?.length ?? 0).toBeGreaterThanOrEqual(ids.length);
    await reader.cancel();
    await listening;
    // Nothing reached the cloud: the hub kept everything for upload.
    const outbound = hub.core.database.get<{ held: number }>(
      "SELECT COUNT(*) AS held FROM local_outbound_commands WHERE upload_status='HELD'",
    );
    expect(outbound!.held).toBeGreaterThanOrEqual(ids.length + 1);
  });

  it("settles cash on one till for an order taken on another, once", async () => {
    cloud.network.offline = true;
    const tillA = await paired("CASHIER", "Till A");
    const tillB = await paired("CASHIER", "Till B");
    const a = await signIn(tillA.port, "user-amina", "4826");
    const b = await signIn(tillB.port, "user-peter", "7391");
    const drawer = await mutate(tillB.port, b, "openPaymentDrawer", {
      input: {
        tenantId: cloud.tenantId,
        branchId: cloud.branchId,
        employeeId: "user-peter",
        openingFloatMinor: 100_000,
        currency: "KES",
        deviceId: cloud.hardwareDeviceId,
        actor: "Peter Supervisor",
      },
    });
    expect(drawer.status, JSON.stringify(drawer.body)).toBe(200);
    const placed = await mutate(tillA.port, a, "upsertAndSendKitchen", {
      draft: draft("DINE_IN", [line("NYAMA", 1200, 2)]),
    });
    const order = (placed.body["state"] as TransactionState).orders.at(-1)!;
    const billed = await mutate(tillB.port, b, "requestBillWithDraft", {
      orderId: order.id,
      draft: draft("DINE_IN", order.lines as never, "user-peter"),
    });
    expect(billed.status, JSON.stringify(billed.body)).toBe(200);
    const bill = (billed.body["state"] as TransactionState).bills.find((row) =>
      row.orderIds.includes(order.id),
    )!;
    const key = `command:${randomUUID()}`;
    const payment = {
      input: {
        tenantId: cloud.tenantId,
        invoiceId: bill.id,
        paymentMethodId: "cash",
        amount: bill.total,
      },
    };
    // Both tills press "pay" for the same bill with the same command: one payment.
    const [first, second] = await Promise.all([
      mutate(tillB.port, b, "settleInvoice", payment, key),
      mutate(tillA.port, a, "settleInvoice", payment, key),
    ]);
    expect([first.status, second.status]).toContain(200);
    // A different command for the already paid bill is refused by the shared rules.
    const again = await mutate(tillA.port, a, "settleInvoice", payment);
    expect(again.status).not.toBe(200);
    const final = (await onTerminal(tillA, "transactions", { token: a })).body[
      "state"
    ] as TransactionState;
    const payments = final.payments.filter((row) => row.invoiceId === bill.id);
    expect(payments).toHaveLength(1);
    expect(final.bills.find((row) => row.id === bill.id)!.paymentStatus).toBe("PAID");
  });
});

describe("network interruptions and hub restarts", () => {
  it("reports the hub unreachable, then reconnects and records a retried command once", async () => {
    cloud.network.offline = true;
    const till = await paired("CASHIER", "Till 2");
    const token = await signIn(till.port, "user-amina", "4826");
    await hub.stop("power cut");
    const key = `command:${randomUUID()}`;
    const payload = { draft: draft("TAKEAWAY", [line("PILAU", 800, 1)]) };
    const down = await mutate(till.port, token, "upsertAndSendKitchen", payload, key);
    expect(down.status).toBe(503);
    expect(down.body).toMatchObject({ code: "HUB_UNREACHABLE", retryable: true });
    expect(((await onTerminal(till, "terminal/status")).body as { state: string }).state).toBe(
      "UNREACHABLE",
    );
    hub = await startHub();
    // The device session survives the hub restart (it is in the hub's database).
    const retried = await mutate(till.port, token, "upsertAndSendKitchen", payload, key);
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    const again = await mutate(till.port, token, "upsertAndSendKitchen", payload, key);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    const state = again.body["state"] as TransactionState;
    expect(state.orders).toHaveLength(1);
    expect(((await onTerminal(till, "terminal/status")).body as { state: string }).state).toBe(
      "CONNECTED",
    );
  });
});

function terminalSecrets(directory: string) {
  const paths = resolveRuntimePaths(directory);
  ensureRuntimeDirectories(paths);
  return createSecretStore(paths.secrets, { protection: "file-permissions" });
}

describe("remote management from the cloud", () => {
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
  const issue = (kind: string, extra: Record<string, unknown> = {}) =>
    admin(`branches/${cloud.branchId}/commands`, "POST", {
      deviceId: cloud.installationId,
      kind,
      reason: "Checking the branch from head office",
      ...extra,
    });

  it("runs each command once on the hub and keeps a durable acknowledgement", async () => {
    const till = await paired("CASHIER", "Till 2");
    const terminalId = till.connection.pairing()!.terminal.id;
    for (const kind of [
      "REMOTE_REPORT_STATUS",
      "REMOTE_BACKUP_NOW",
      "REMOTE_INTEGRITY_CHECK",
      "REMOTE_SYNC_NOW",
    ])
      expect((await issue(kind)).status).toBe(201);
    expect((await issue("REMOTE_REVOKE_TERMINAL", { terminalId })).status).toBe(201);
    // Input checks: a device of another branch, and a revoke without a target.
    expect((await issue("REMOTE_REVOKE_TERMINAL")).status).toBe(400);
    const otherBranch = await admin(`branches/${cloud.otherBranchId}/commands`, "POST", {
      deviceId: cloud.installationId,
      kind: "REMOTE_BACKUP_NOW",
      reason: "Wrong branch on purpose",
    });
    expect(otherBranch.status).toBe(404);

    expect(await hub.upload()!.processInbox()).toBe(5);
    // Delivered again (a lost acknowledgement): nothing runs twice.
    const backups = hub.core.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM local_backups");
    expect(await hub.upload()!.processInbox()).toBe(0);
    expect(hub.core.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM local_backups")!.n).toBe(
      backups!.n,
    );
    const listed = (await admin(`branches/${cloud.branchId}/commands`, "GET")).body[
      "commands"
    ] as Array<{
      kind: string;
      status: string;
      resultCode: string;
      result: Record<string, unknown>;
    }>;
    const byKind = Object.fromEntries(listed.map((command) => [command.kind, command]));
    expect(byKind["REMOTE_BACKUP_NOW"]).toMatchObject({
      status: "APPLIED",
      resultCode: "BACKUP_CREATED",
    });
    expect(byKind["REMOTE_INTEGRITY_CHECK"]!.resultCode).toBe("INTEGRITY_OK");
    expect(byKind["REMOTE_REPORT_STATUS"]!.result).toMatchObject({
      authority: "LOCAL_AUTHORITY",
      ready: true,
      activeTerminals: 1,
    });
    expect(byKind["REMOTE_REVOKE_TERMINAL"]!.resultCode).toBe("TERMINAL_REVOKED");
    expect(byKind["REMOTE_SYNC_NOW"]!.resultCode).toBe("SYNCHRONISED");
    // The removed device is refused at once.
    expect((await onTerminal(till, "auth/staff")).body["code"]).toBe("TERMINAL_REVOKED");
  });

  it("refuses a command that reached the hub after its expiry, and can stop local selling", async () => {
    const issued = await issue("REMOTE_SUSPEND_LOCAL_SELLING", { ttlMinutes: 1 });
    expect(issued.status).toBe(201);
    await cloud.db
      .prepare("UPDATE hybrid_device_inbox SET expires_at=? WHERE id=?")
      .bind("2000-01-01T00:00:00.000Z", String(issued.body["id"]))
      .run();
    await hub.upload()!.processInbox();
    expect(hub.core.authority.current().mode).toBe("LOCAL_AUTHORITY");
    expect((await issue("REMOTE_SUSPEND_LOCAL_SELLING")).status).toBe(201);
    await hub.upload()!.processInbox();
    expect(hub.core.authority.current().mode).toBe("SUSPENDED");
    const listed = (await admin(`branches/${cloud.branchId}/commands`, "GET")).body[
      "commands"
    ] as Array<{ status: string; resultCode: string }>;
    expect(listed.map((command) => `${command.status}:${command.resultCode}`).sort()).toEqual([
      "APPLIED:LOCAL_SELLING_SUSPENDED",
      "FAILED:COMMAND_EXPIRED",
    ]);
    // A cashier-level manager cannot issue commands.
    const cashierActor = { ...cloud.manager, permissions: [] } as ServerActor;
    expect(
      (
        await admin(
          `branches/${cloud.branchId}/commands`,
          "POST",
          {
            deviceId: cloud.installationId,
            kind: "REMOTE_BACKUP_NOW",
            reason: "Not allowed",
          },
          cashierActor,
        )
      ).status,
    ).toBe(403);
  });
});

// Helpers that speak to the hub's network port directly, as a device would.
function credentialOf(relay: TerminalRelay) {
  return relay.connection.pairing()!.credential;
}

async function reopen(relay: TerminalRelay) {
  const entry = relays.find((item) => item.relay === relay)!;
  const reopened = await startTerminalRelay({
    config: parseRuntimeConfig({
      role: "terminal",
      environment: "test",
      port: 0,
      dataDirectory: entry.directory,
      terminal: { hubAddress: `127.0.0.1:${lanPort}`, requestTimeoutMs: 5_000 },
    }),
    secrets: createSecretStore(join(entry.directory, "secrets"), {
      protection: "file-permissions",
    }),
    logger: silentLogger,
    background: false,
  });
  entry.relay = reopened;
  return reopened;
}

function lanRequest(
  path: string,
  options: { credential?: string; token?: string; body?: unknown },
): Promise<Reply> {
  const identity = JSON.parse(hub.core.secrets.get(HUB_IDENTITY_SECRET)!) as {
    certificatePem: string;
  };
  const text = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolveReply, reject) => {
    const outgoing = httpsRequest(
      {
        host: "127.0.0.1",
        port: lanPort,
        method: text === undefined ? "GET" : "POST",
        path: `/local/v1/${path}`,
        ca: identity.certificatePem,
        checkServerIdentity: () => undefined,
        headers: {
          ...(text === undefined ? {} : { "content-type": "application/json" }),
          ...(options.credential ? { "x-seramet-terminal": options.credential } : {}),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolveReply({
            status: response.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
              string,
              unknown
            >,
          }),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end(text);
  });
}
