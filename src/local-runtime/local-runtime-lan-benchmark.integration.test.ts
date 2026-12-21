import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { configureTransactionRecordIdNamespace } from "@/lib/transaction-engine";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { CREDENTIAL_SECRET } from "@/local-runtime/core";
import { silentLogger } from "@/local-runtime/logger";
import { ensureRuntimeDirectories, resolveRuntimePaths } from "@/local-runtime/paths";
import { createSecretStore } from "@/local-runtime/secret-store";
import { startRuntime, type RunningRuntime } from "@/local-runtime/runtime";
import { startTerminalRelay, type TerminalRelay } from "@/local-runtime/lan/terminal-relay";
import {
  CLOUD_URL,
  createCloudFixture,
  type CloudFixture,
} from "@/testing/local-runtime-cloud-fixture";

/**
 * Hybrid Phase 5 measurement (docs/hybrid/phase-5/RESOURCE_COMPARISON.md). Runs only with
 * SERAMET_LAN_BENCHMARK=<results.json>. Same in-process hub and terminals as the certification
 * tests; numbers are for this machine and loopback networking, not a restaurant LAN.
 *
 * Several branch devices sharing one hub over the network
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

function terminalSecrets(directory: string) {
  const paths = resolveRuntimePaths(directory);
  ensureRuntimeDirectories(paths);
  return createSecretStore(paths.secrets, { protection: "file-permissions" });
}

const resultsFile = process.env["SERAMET_LAN_BENCHMARK"];

function percentile(values: number[], p: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return (
    Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]! * 10) /
    10
  );
}

describe.skipIf(!resultsFile)("branch network measurements", () => {
  it("measures order latency, concurrent throughput and cloud requests", async () => {
    const tills = [
      await paired("CASHIER", "Till 1"),
      await paired("CASHIER", "Till 2"),
      await paired("CASHIER", "Till 3"),
      await paired("CASHIER", "Till 4"),
    ];
    const tokens = await Promise.all(tills.map((till) => signIn(till.port, "user-amina", "4826")));
    const hubToken = await signIn(hub.http.port, "user-amina", "4826");
    const order = (port: number, token: string) =>
      mutate(port, token, "upsertAndSendKitchen", {
        draft: draft("TAKEAWAY", [line("PILAU", 800, 1), line("JUICE", 250, 1, "BAR")]),
      });
    // Warm-up.
    await order(hub.http.port, hubToken);
    await order(tills[0]!.port, tokens[0]!);
    const cloudBefore = cloud.network.requests;
    const sequential = async (port: number, token: string, count: number) => {
      const times: number[] = [];
      for (let index = 0; index < count; index++) {
        const started = performance.now();
        const result = await order(port, token);
        times.push(performance.now() - started);
        expect(result.status).toBe(200);
      }
      return times;
    };
    const direct = await sequential(hub.http.port, hubToken, 60);
    const relayed = await sequential(tills[0]!.port, tokens[0]!, 60);
    const started = performance.now();
    const concurrent = await Promise.all(
      tills.flatMap((till, index) =>
        Array.from({ length: 15 }, () => order(till.port, tokens[index]!)),
      ),
    );
    const concurrentMs = performance.now() - started;
    expect(concurrent.every((result) => result.status === 200)).toBe(true);
    const cloudDuringTrading = cloud.network.requests - cloudBefore;
    // One inbound synchronisation pass and one upload pass of the hub (the only cloud client).
    const beforeSync = cloud.network.requests;
    await hub.sync()?.syncOnce();
    const syncRequests = cloud.network.requests - beforeSync;
    const beforeUpload = cloud.network.requests;
    await hub.upload()?.runOnce();
    const uploadRequests = cloud.network.requests - beforeUpload;
    const results = {
      measuredAt: new Date().toISOString(),
      machine: { platform: process.platform, node: process.version },
      orders: { direct: direct.length, relayed: relayed.length, concurrent: concurrent.length },
      latencyMs: {
        hubLoopback: { p50: percentile(direct, 50), p95: percentile(direct, 95) },
        terminalThroughHub: { p50: percentile(relayed, 50), p95: percentile(relayed, 95) },
      },
      concurrent: {
        terminals: tills.length,
        orders: concurrent.length,
        totalMs: Math.round(concurrentMs),
        ordersPerSecond: Math.round((concurrent.length / concurrentMs) * 10_000) / 10,
      },
      cloudRequests: {
        duringTradingFromAllDevices: cloudDuringTrading,
        hubInboundSyncPass: syncRequests,
        hubUploadPass: uploadRequests,
      },
    };
    writeFileSync(resultsFile!, JSON.stringify(results, null, 2));
    expect(cloudDuringTrading).toBe(0);
    // Opt-in measurement: several hundred orders through relays take longer than the default.
  }, 180_000);
});
