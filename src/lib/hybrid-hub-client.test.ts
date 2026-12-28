import { describe, expect, it, vi } from "vitest";
import {
  createHubClient,
  DEFAULT_HUB_ENDPOINT,
  HubRequestError,
  HubSignInRequiredError,
  HubUnavailableError,
  hubSendRefusal,
  locallyEligible,
  type HubScope,
} from "@/lib/hybrid-hub-client";
import { connectionPresentation } from "@/lib/pos-sync-status";

const scope: HubScope = { tenantId: "tenant-a", branchId: "branch-a", userId: "user-amina" };

function memoryStore() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const status = (effective: boolean, overrides: Record<string, unknown> = {}) => ({
  scope: { tenantId: scope.tenantId, branchId: scope.branchId },
  mode: "cloud",
  capabilities: [
    { capability: "cloud-sync", requested: true, effective: true },
    { capability: "offline-sales", requested: effective, effective },
  ],
  ...overrides,
});

type Loopback = (path: string, init?: RequestInit) => Response | Promise<Response>;

function setup(options: {
  cloud?: () => Response | Promise<Response>;
  loopback?: Loopback;
  online?: boolean;
  now?: () => number;
}) {
  const storage = memoryStore();
  const session = memoryStore();
  const loopbackCalls: string[] = [];
  const cloudCalls: string[] = [];
  let online = options.online ?? true;
  const client = createHubClient({
    fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url.startsWith(`${DEFAULT_HUB_ENDPOINT}/local/v1/`)).toBe(true);
      const path = url.slice(`${DEFAULT_HUB_ENDPOINT}/local/v1/`.length);
      loopbackCalls.push(`${init?.method ?? "GET"} ${path}`);
      if (!options.loopback) throw new TypeError("Failed to fetch");
      return options.loopback(path, init);
    }) as unknown as typeof fetch,
    cloudFetch: vi.fn(async (path: string) => {
      cloudCalls.push(path);
      if (!options.cloud) throw new TypeError("Failed to fetch");
      return options.cloud();
    }),
    storage,
    sessionStorage: session,
    online: () => online,
    now: options.now ?? Date.now,
  });
  return {
    client,
    storage,
    session,
    loopbackCalls,
    cloudCalls,
    setOnline: (value: boolean) => (online = value),
  };
}

const hubHealth = (authority: string) => ({
  ok: true,
  installation: "READY",
  authority,
  database: "OK",
});

/** A hub on this computer: terminal/status is a terminal-only route, so the hub answers 404. */
const hub =
  (authority = "LOCAL_AUTHORITY", extra: Loopback = () => json(404, {})): Loopback =>
  (path, init) => {
    if (path === "terminal/status") return json(404, { ok: false, code: "NOT_FOUND" });
    if (path === "health") return json(200, hubHealth(authority));
    return extra(path, init);
  };

describe("hub client: which backend records this till's sales", () => {
  it("keeps a cloud-only till on the cloud and never touches the loopback address", async () => {
    const t = setup({ cloud: () => json(200, status(false)), loopback: hub() });
    const execution = await t.client.resolve(scope);
    expect(execution.mode).toBe("CLOUD_ONLY");
    expect(t.loopbackCalls).toEqual([]);
    // A refusal (older server, no assigned branch) is cloud-only too, and remembered.
    const refused = setup({ cloud: () => json(403, { message: "Assigned branch required" }) });
    expect((await refused.client.resolve(scope)).mode).toBe("CLOUD_ONLY");
    expect(refused.loopbackCalls).toEqual([]);
    expect([...refused.storage.values.values()].join()).toContain('"released":false');
  });

  it("does not wait for the check once the branch is known to be cloud-only", async () => {
    let now = 1_000;
    const t = setup({ cloud: () => json(200, status(false)), now: () => now });
    await t.client.resolve(scope);
    expect(t.cloudCalls).toHaveLength(1);
    // A new tab (fresh client, same device storage) answers at once, then checks in the background.
    const second = createHubClient({
      fetch: vi.fn() as unknown as typeof fetch,
      cloudFetch: vi.fn(async () => json(200, status(false))),
      storage: t.storage,
      sessionStorage: memoryStore(),
      online: () => true,
      now: () => now,
    });
    const answer = await second.resolve(scope);
    expect(answer.mode).toBe("CLOUD_ONLY");
    expect(answer.checkedAt).toBe(0);
    // Within five minutes the same client does not ask again.
    now += 60_000;
    await t.client.resolve(scope);
    expect(t.cloudCalls).toHaveLength(1);
  });

  it("sells through the hub when released and the hub holds authority", async () => {
    const t = setup({ cloud: () => json(200, status(true)), loopback: hub() });
    const execution = await t.client.resolve(scope);
    expect(execution).toMatchObject({ mode: "HYBRID_CONNECTED", role: "HUB", released: true });
  });

  it("stays on the cloud while the hub only shadows the cloud or is not set up", async () => {
    const shadow = setup({ cloud: () => json(200, status(true)), loopback: hub("SHADOW") });
    expect((await shadow.client.resolve(scope)).mode).toBe("CLOUD_ONLY");
    const none = setup({ cloud: () => json(200, status(true)) });
    expect((await none.client.resolve(scope)).mode).toBe("CLOUD_ONLY");
    const unpaired = setup({
      cloud: () => json(200, status(true)),
      loopback: (path) =>
        path === "terminal/status"
          ? json(200, { ok: true, role: "terminal", state: "NOT_PAIRED" })
          : json(503, { code: "NOT_PAIRED" }),
    });
    expect((await unpaired.client.resolve(scope)).mode).toBe("CLOUD_ONLY");
  });

  it("refuses a status answer for another branch", async () => {
    const t = setup({
      cloud: () =>
        json(200, status(true, { scope: { tenantId: scope.tenantId, branchId: "branch-b" } })),
      loopback: hub(),
    });
    expect((await t.client.resolve(scope)).mode).toBe("CLOUD_ONLY");
  });

  it("keeps selling through the hub when the internet goes, from the remembered release", async () => {
    let cloudUp = true;
    const t = setup({
      cloud: () => (cloudUp ? json(200, status(true)) : Promise.reject(new TypeError("offline"))),
      loopback: hub(),
    });
    expect((await t.client.resolve(scope)).mode).toBe("HYBRID_CONNECTED");
    cloudUp = false;
    expect((await t.client.resolve(scope, { force: true })).mode).toBe("HYBRID_DISCONNECTED");
    t.setOnline(false);
    expect((await t.client.resolve(scope, { force: true })).mode).toBe("HYBRID_DISCONNECTED");
  });

  it("goes to recovery, not back to the cloud, when a hub that held authority stops answering", async () => {
    let hubUp = true;
    const t = setup({
      cloud: () => json(200, status(true)),
      loopback: (path, init) => {
        if (!hubUp) throw new TypeError("connection refused");
        return hub()(path, init);
      },
    });
    expect((await t.client.resolve(scope)).mode).toBe("HYBRID_CONNECTED");
    hubUp = false;
    const execution = await t.client.resolve(scope, { force: true });
    expect(execution.mode).toBe("RECOVERY");
    expect(execution.message).toMatch(/not answering/);
  });

  it("reads a terminal's relay and reports a hub it cannot reach as recovery", async () => {
    let state = "CONNECTED";
    const t = setup({
      cloud: () => json(200, status(true)),
      loopback: (path) => {
        if (path === "terminal/status") return json(200, { ok: true, role: "terminal", state });
        if (state !== "CONNECTED")
          return json(503, { ok: false, code: "HUB_UNREACHABLE", retryable: true });
        return json(200, hubHealth("LOCAL_AUTHORITY"));
      },
    });
    expect(await t.client.resolve(scope)).toMatchObject({
      mode: "HYBRID_CONNECTED",
      role: "TERMINAL",
    });
    state = "UNREACHABLE";
    const execution = await t.client.resolve(scope, { force: true });
    expect(execution.mode).toBe("RECOVERY");
    expect(execution.message).toMatch(/cannot reach the branch hub/);
  });

  it("does not answer a forced check with one that started before it", async () => {
    let released = false;
    let answerFirst = () => {};
    let asked = 0;
    const t = setup({
      cloud: () => {
        asked += 1;
        const answer = json(200, status(released));
        return asked === 1
          ? new Promise<Response>((resolve) => (answerFirst = () => resolve(answer)))
          : answer;
      },
      loopback: hub(),
    });
    const before = t.client.resolve(scope);
    await vi.waitFor(() => expect(asked).toBe(1));
    released = true;
    const forced = t.client.resolve(scope, { force: true });
    answerFirst();
    expect((await before).mode).toBe("CLOUD_ONLY");
    expect((await forced).mode).toBe("HYBRID_CONNECTED");
  });

  it("forgets the hub when the cloud withdraws the release", async () => {
    let released = true;
    const t = setup({ cloud: () => json(200, status(released)), loopback: hub() });
    expect((await t.client.resolve(scope)).mode).toBe("HYBRID_CONNECTED");
    released = false;
    expect((await t.client.resolve(scope, { force: true })).mode).toBe("CLOUD_ONLY");
    expect([...t.storage.values.keys()].some((key) => key.includes("hub-seen"))).toBe(false);
  });
});

describe("hub client: sessions and requests", () => {
  it("asks for the PIN when there is no hub session and after the hub ends one", async () => {
    let accepted = true;
    const t = setup({
      cloud: () => json(200, status(true)),
      loopback: hub("LOCAL_AUTHORITY", (path, init) => {
        if (path === "auth/pin") {
          const body = JSON.parse(String(init?.body)) as { userId: string; pin: string };
          expect(body.userId).toBe(scope.userId);
          return body.pin === "4826"
            ? json(200, { ok: true, token: "t".repeat(43), expiresAt: "2999-01-01T00:00:00Z" })
            : json(401, { ok: false, code: "SIGN_IN_FAILED", message: "Sign-in failed" });
        }
        if (path === "transactions")
          return accepted
            ? json(200, { ok: true, state: {}, revision: 3 })
            : json(401, { ok: false, code: "SESSION_EXPIRED" });
        return json(404, {});
      }),
    });
    await expect(t.client.request(scope, "GET", "transactions")).rejects.toBeInstanceOf(
      HubSignInRequiredError,
    );
    expect(t.client.signInRequired(scope)).toBe(true);
    expect(t.loopbackCalls).not.toContain("GET transactions");
    await expect(t.client.signIn(scope, "1111")).rejects.toThrow(/PIN was not accepted/);
    await t.client.signIn(scope, "4826");
    expect(t.client.signInRequired(scope)).toBe(false);
    expect(await t.client.request(scope, "GET", "transactions")).toMatchObject({ revision: 3 });
    accepted = false;
    await expect(t.client.request(scope, "GET", "transactions")).rejects.toBeInstanceOf(
      HubSignInRequiredError,
    );
    expect(t.client.token(scope)).toBeNull();
  });

  it("tells a refusal apart from a hub that cannot be reached", async () => {
    let answer: () => Response | Promise<Response> = () => json(200, {});
    const t = setup({
      cloud: () => json(200, status(true)),
      loopback: hub("LOCAL_AUTHORITY", (path) =>
        path === "auth/pin" ? json(200, { ok: true, token: "t".repeat(43) }) : answer(),
      ),
    });
    await t.client.signIn(scope, "4826");
    answer = () =>
      json(422, { ok: false, code: "TENDER_NOT_ALLOWED_OFFLINE", message: "Cash only offline" });
    const refused = await t.client
      .request(scope, "POST", "transactions/mutate", {})
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(HubRequestError);
    expect(refused).toMatchObject({ httpStatus: 422, code: "TENDER_NOT_ALLOWED_OFFLINE" });
    answer = () =>
      json(503, { ok: false, code: "HUB_UNREACHABLE", message: "No hub", retryable: true });
    await expect(t.client.request(scope, "POST", "transactions/mutate", {})).rejects.toBeInstanceOf(
      HubUnavailableError,
    );
    answer = () => Promise.reject(new TypeError("connection reset"));
    await expect(t.client.request(scope, "GET", "transactions")).rejects.toBeInstanceOf(
      HubUnavailableError,
    );
  });

  it("sends only the headers the hub's browser policy allows", async () => {
    const seen: Array<Record<string, string>> = [];
    const t = setup({
      cloud: () => json(200, status(true)),
      loopback: hub("LOCAL_AUTHORITY", (path, init) => {
        seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
        return path === "auth/pin"
          ? json(200, { ok: true, token: "t".repeat(43) })
          : json(200, { ok: true });
      }),
    });
    await t.client.signIn(scope, "4826");
    await t.client.request(scope, "POST", "transactions/mutate", { action: "createOrder" });
    const allowed = new Set(["authorization", "content-type"]);
    for (const headers of seen)
      expect(Object.keys(headers).every((name) => allowed.has(name))).toBe(true);
  });
});

describe("hub send rules", () => {
  const base = { mode: "HYBRID_CONNECTED" as const, resumedTarget: null, heldForCloud: 0 };
  it("lets eligible commands through and refuses the rest with a reason", () => {
    expect(hubSendRefusal({ ...base, action: "upsertAndSendKitchen" })).toBeNull();
    expect(hubSendRefusal({ ...base, action: "settleInvoice" })).toBeNull();
    expect(hubSendRefusal({ ...base, action: "closeCashierShift" })).toBeNull();
    expect(hubSendRefusal({ ...base, action: "closeBusinessDay" })).toMatch(/online system/);
    expect(hubSendRefusal({ ...base, mode: "CLOUD_ONLY", action: "closeBusinessDay" })).toBeNull();
  });
  it("never re-sends an unconfirmed cloud order to the hub", () => {
    expect(
      hubSendRefusal({ ...base, action: "upsertAndSendKitchen", resumedTarget: "CLOUD" }),
    ).toMatch(/sent to the online system/);
    expect(
      hubSendRefusal({ ...base, action: "upsertAndSendKitchen", resumedTarget: "LOCAL" }),
    ).toBeNull();
  });
  it("refuses everything in recovery and while cloud commands wait in this browser", () => {
    expect(
      hubSendRefusal({
        ...base,
        mode: "RECOVERY",
        action: "createOrder",
        recoveryMessage: "Restart it",
      }),
    ).toBe("Restart it");
    expect(hubSendRefusal({ ...base, action: "createOrder", heldForCloud: 2 })).toMatch(
      /2 unsent offline commands/,
    );
  });
  it("mirrors the hub's own list of commands", () => {
    for (const action of [
      "createOrder",
      "holdOrder",
      "releaseHeldOrder",
      "voidOrder",
      "requestRefund",
      "openPaymentDrawer",
      "recordReceiptReprint",
    ])
      expect(locallyEligible(action)).toBe(true);
    expect(locallyEligible("toString")).toBe(false);
    expect(locallyEligible("startMpesaStkPush")).toBe(false);
  });
});

describe("connection label", () => {
  it("names the hub so staff know where sales are recorded", () => {
    expect(connectionPresentation("synced").label).toBe("Online");
    expect(connectionPresentation("synced", "HYBRID_CONNECTED").label).toBe("Branch hub");
    expect(connectionPresentation("synced", "HYBRID_DISCONNECTED")).toMatchObject({
      label: "Branch hub · internet down",
      health: "online",
    });
    expect(connectionPresentation("synced", "RECOVERY").health).toBe("offline");
  });
});
