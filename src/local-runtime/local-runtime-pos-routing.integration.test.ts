/**
 * The POS's own hub client (src/lib/hybrid-hub-client.ts), the code the cashier screens use,
 * driven against a real branch hub: the same decisions and requests the browser makes, with the
 * allowed origin, through the hub's loopback API (docs/hybrid/phase-6/POS_HUB_ROUTING.md).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import {
  configureTransactionRecordIdNamespace,
  type TransactionState,
} from "@/lib/transaction-engine";
import {
  createHubClient,
  HubRequestError,
  HubSignInRequiredError,
  type HubClient,
  type HubScope,
} from "@/lib/hybrid-hub-client";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { CREDENTIAL_SECRET } from "@/local-runtime/core";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { createSecretStore } from "@/local-runtime/secret-store";
import { startRuntime, type RunningRuntime } from "@/local-runtime/runtime";
import {
  CLOUD_URL,
  createCloudFixture,
  type CloudFixture,
} from "@/testing/local-runtime-cloud-fixture";

vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

const ORIGIN = "https://pos.seramet.co.ke";
let cloud: CloudFixture;
let runtime: RunningRuntime;
let directory: string;
let cloudStatusUp = true;
let released = true;

function memoryStore() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

async function start(port = 0) {
  const paths = resolveRuntimePaths(directory);
  return startRuntime({
    config: parseRuntimeConfig({
      environment: "test",
      port,
      cloudBaseUrl: CLOUD_URL,
      dataDirectory: directory,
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

/** The client exactly as the browser builds it, with the browser's origin on every request. */
function browserClient(storage = memoryStore()): { client: HubClient; scope: HubScope } {
  const scope = { tenantId: cloud.tenantId, branchId: cloud.branchId, userId: "user-amina" };
  const client = createHubClient({
    endpoint: `http://127.0.0.1:${runtime.http.port}`,
    fetch: (input, init) =>
      fetch(input, { ...init, headers: { ...(init?.headers as object), origin: ORIGIN } }),
    cloudFetch: async () => {
      if (!cloudStatusUp) throw new TypeError("Failed to fetch");
      return Response.json({
        scope: { tenantId: cloud.tenantId, branchId: cloud.branchId },
        mode: "cloud",
        capabilities: [{ capability: "offline-sales", requested: released, effective: released }],
      });
    },
    storage,
    sessionStorage: memoryStore(),
    online: () => true,
    now: Date.now,
  });
  return { client, scope };
}

async function grantAuthority(bootstrap = true) {
  const api = async (path: string, body: unknown, token?: string) => {
    const response = await fetch(`http://127.0.0.1:${runtime.http.port}/local/v1/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return (await response.json()) as Record<string, unknown>;
  };
  if (bootstrap) expect((await api("installation/bootstrap", {}))["ok"]).toBe(true);
  const supervisor = String(
    (await api("auth/pin", { userId: "user-peter", pin: "7391" }))["token"],
  );
  expect((await api("authority/grant", { reason: "POS routing test" }, supervisor))["ok"]).toBe(
    true,
  );
  return supervisor;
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

const draft = (channel: string, lines: ReturnType<typeof line>[]) => ({
  tenantId: cloud.tenantId,
  branchId: cloud.branchId,
  branch: cloud.branchId,
  customer: "Walk-in",
  channel,
  cashier: "user-amina",
  lines,
});

type Result = { state: TransactionState; revision: number; orderId?: string; duplicate?: boolean };

beforeEach(async () => {
  cloudStatusUp = true;
  released = true;
  cloud = await createCloudFixture();
  directory = mkdtempSync(join(tmpdir(), "seramet-pos-routing-"));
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

describe("POS through the branch hub", () => {
  it("stays on the cloud until the hub holds the branch, even when released", async () => {
    const { client, scope } = browserClient();
    // Enrolled but not yet holding authority (SHADOW): the till keeps selling in the cloud.
    await fetch(`http://127.0.0.1:${runtime.http.port}/local/v1/installation/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect((await client.resolve(scope)).mode).toBe("CLOUD_ONLY");
    await grantAuthority(false);
    expect((await client.resolve(scope, { force: true })).mode).toBe("HYBRID_CONNECTED");
    released = false;
    expect((await client.resolve(scope, { force: true })).mode).toBe("CLOUD_ONLY");
  });

  it("takes dine-in, takeaway, delivery, held orders, cash payments and a shift close, offline too", async () => {
    await grantAuthority();
    const { client, scope } = browserClient();
    expect((await client.resolve(scope)).mode).toBe("HYBRID_CONNECTED");
    // No hub session yet: the screens ask for the PIN and send nothing.
    await expect(client.request(scope, "GET", "transactions")).rejects.toBeInstanceOf(
      HubSignInRequiredError,
    );
    expect(client.signInRequired(scope)).toBe(true);
    await expect(client.signIn(scope, "0000")).rejects.toThrow(/PIN was not accepted/);
    await client.signIn(scope, "4826");
    expect(client.signInRequired(scope)).toBe(false);

    const commits: number[] = [];
    const listening = new AbortController();
    const following = client
      .follow(scope, () => commits.push(Date.now()), listening.signal)
      .catch(() => undefined);

    const run = (action: string, payload: unknown, key = `command:${randomUUID()}`) =>
      client.request<Result>(scope, "POST", "transactions/mutate", {
        action,
        payload,
        idempotencyKey: key,
      });

    await run("openPaymentDrawer", {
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
    // The menu the till rings up comes from the hub.
    const menu = await client.request<{ items?: unknown[] }>(scope, "GET", "menu");
    expect(Array.isArray(menu.items)).toBe(true);

    // The internet goes down: the cloud status check fails, the till keeps selling.
    cloudStatusUp = false;
    cloud.network.offline = true;
    expect((await client.resolve(scope, { force: true })).mode).toBe("HYBRID_DISCONNECTED");

    const orders: string[] = [];
    for (const [channel, lines] of [
      ["DINE_IN", [line("NYAMA", 1200, 1), line("JUICE", 250, 2, "BAR")]],
      ["TAKEAWAY", [line("PILAU", 800, 2)]],
      ["DELIVERY", [line("NYAMA", 1200, 2)]],
    ] as const) {
      const placed = await run("upsertAndSendKitchen", { draft: draft(channel, [...lines]) });
      expect(placed.orderId).toMatch(/^ORD-L/);
      orders.push(placed.orderId!);
    }
    // A held table, released later.
    const held = await run("holdOrder", { draft: draft("DINE_IN", [line("CHAI", 150, 2, "BAR")]) });
    await run("releaseHeldOrder", { orderId: held.orderId! });
    await run("sendToKitchen", { orderId: held.orderId! }).catch(() => undefined);
    orders.push(held.orderId!);

    // A retried order with the same key is recorded once (a lost reply, then a retry).
    const key = `command:${randomUUID()}`;
    const payload = { draft: draft("TAKEAWAY", [line("CHAPATI", 50, 4)]) };
    const first = await run("upsertAndSendKitchen", payload, key);
    const second = await run("upsertAndSendKitchen", payload, key);
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.orderId).toBe(first.orderId);
    orders.push(first.orderId!);
    // The unconfirmed-order check finds it on the hub, where it was sent.
    expect(
      await client.request(scope, "GET", `transactions?commandKey=${encodeURIComponent(key)}`),
    ).toMatchObject({ outcome: "COMMITTED", orderId: first.orderId });
    expect(
      await client.request(
        scope,
        "GET",
        `transactions?commandKey=${encodeURIComponent(`command:${randomUUID()}`)}`,
      ),
    ).toMatchObject({ outcome: "UNCONFIRMED" });

    // Bills and cash payments; M-Pesa is refused as a business rule, not a lost connection.
    let state = (await client.request<Result>(scope, "GET", "transactions")).state;
    // What the drawer should hold, kept here: the cashier's own view hides it (blind count).
    let cashMinor = 500_000;
    for (const [index, orderId] of orders.entries()) {
      const order = state.orders.find((row) => row.id === orderId)!;
      const billed = await run("requestBillWithDraft", {
        orderId,
        draft: draft(order.channel, order.lines as never),
      });
      const bill = billed.state.bills.find((row) => row.orderIds.includes(orderId))!;
      if (index === 0) {
        const mpesa = await run("settleInvoice", {
          input: {
            tenantId: cloud.tenantId,
            invoiceId: bill.id,
            paymentMethodId: "mpesa",
            amount: bill.total,
          },
        }).catch((error: unknown) => error);
        expect(mpesa).toBeInstanceOf(HubRequestError);
        expect((mpesa as HubRequestError).httpStatus).toBeGreaterThanOrEqual(400);
        expect((mpesa as HubRequestError).httpStatus).toBeLessThan(500);
      }
      const paid = await run("settleInvoice", {
        input: {
          tenantId: cloud.tenantId,
          invoiceId: bill.id,
          paymentMethodId: "cash",
          amount: bill.total + (index === 0 ? 300 : 0),
        },
      });
      expect(paid.state.bills.find((row) => row.id === bill.id)!.paymentStatus).toBe("PAID");
      cashMinor += Math.round(bill.total * 100);
      state = paid.state;
    }
    expect(state.receipts.filter((row) => orders.includes(row.orderId))).toHaveLength(
      orders.length,
    );
    // A step that needs the cloud is refused by the hub too.
    const closeDay = await run("closeBusinessDay", {
      businessDate: "2026-12-19",
      drawerCounts: [],
      confirmed: true,
    }).catch((error: unknown) => error);
    expect(closeDay).toMatchObject({ httpStatus: 422, code: "NOT_ELIGIBLE_OFFLINE" });

    // Shift close by the supervisor, on the same hub.
    const drawer = state.paymentOperations!.drawerSessions.find(
      (row) => row.status === "OPEN" && row.employeeId === "user-amina",
    )!;
    expect(drawer).toMatchObject({ expectedHidden: true, expectedCashMinor: 0 });
    const supervisor = { ...scope, userId: "user-peter" };
    await client.signIn(supervisor, "7391");
    const closed = await client.request<Result>(supervisor, "POST", "transactions/mutate", {
      action: "closeCashierShift",
      payload: {
        drawerSessionId: drawer.id,
        countedByCurrency: { KES: cashMinor },
      },
      idempotencyKey: `command:${randomUUID()}`,
    });
    expect(
      closed.state.paymentOperations!.drawerSessions.find((row) => row.id === drawer.id)!.status,
    ).toBe("CLOSED");

    // Every sale is held for upload exactly once.
    const outbound = runtime.core.database.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM local_outbound_commands WHERE action='upsertAndSendKitchen'",
    )!.n;
    expect(outbound).toBe(4);
    // The till heard about the commits without polling.
    expect(commits.length).toBeGreaterThan(0);
    listening.abort();
    await following;
  });

  it("puts the till in recovery when the hub stops, instead of selling in the cloud", async () => {
    await grantAuthority();
    const { client, scope } = browserClient();
    expect((await client.resolve(scope)).mode).toBe("HYBRID_CONNECTED");
    const port = runtime.http.port;
    await runtime.stop("test");
    const execution = await client.resolve(scope, { force: true });
    expect(execution.mode).toBe("RECOVERY");
    expect(execution.message).toMatch(/not answering/);
    // The hub restarts on its address: the till sells through it again.
    runtime = await start(port);
    expect((await client.resolve(scope, { force: true })).mode).toBe("HYBRID_CONNECTED");
  });
});
