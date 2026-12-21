import { describe, expect, it, vi } from "vitest";
import type { PlatformState } from "@/platform/types";
import { createHubClient, DEFAULT_HUB_ENDPOINT } from "@/lib/hybrid-hub-client";
import {
  disableOfflineShell,
  enableOfflineShell,
  OFFLINE_BOOT_MAX_AGE_MS,
  OFFLINE_SHELL_SCRIPT,
  offlineBootConfiguration,
  offlineStart,
  rememberForOfflineStart,
  type OfflineShellDependencies,
} from "@/lib/pos-offline-shell";

const actor = { id: "user-amina", tenantId: "tenant-a", branchId: "branch-a", name: "Amina" };
const configuration = { tenants: [{ id: "tenant-a" }] };

function memoryStore() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

const json = (status: number, body: unknown) => Response.json(body, { status });

function setup(options: { cloud: "released" | "cloud-only" | "down"; authority?: string | null }) {
  const now = Date.parse("2026-12-20T08:00:00Z");
  let clock = now;
  const localStorage = memoryStore();
  const loopback = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input).slice(`${DEFAULT_HUB_ENDPOINT}/local/v1/`.length);
    if (options.authority === null) throw new TypeError("connection refused");
    if (path === "terminal/status") return json(404, {});
    return json(200, {
      ok: true,
      installation: "READY",
      authority: options.authority ?? "LOCAL_AUTHORITY",
      database: "OK",
    });
  });
  const hub = createHubClient({
    fetch: loopback as unknown as typeof fetch,
    cloudFetch: async () => {
      if (options.cloud === "down") throw new TypeError("offline");
      return json(200, {
        scope: { tenantId: actor.tenantId, branchId: actor.branchId },
        capabilities: [{ capability: "offline-sales", effective: options.cloud === "released" }],
      });
    },
    storage: localStorage,
    sessionStorage: memoryStore(),
    online: () => options.cloud !== "down",
    now: () => clock,
  });
  const preferences = new Map<string, unknown>();
  const registrations: Array<{ scriptURL: string; unregistered: boolean }> = [];
  const posted: unknown[] = [];
  const cacheNames = new Set(["seramet-pos-shell-v1", "other-cache"]);
  const deps: OfflineShellDependencies = {
    serviceWorker: {
      register: vi.fn(async (script: string | URL) => {
        registrations.push({
          scriptURL: `https://pos.seramet.co.ke${script}`,
          unregistered: false,
        });
        return {} as ServiceWorkerRegistration;
      }),
      getRegistrations: async () =>
        registrations.map(
          (entry) =>
            ({
              active: { scriptURL: entry.scriptURL },
              waiting: null,
              installing: null,
              unregister: async () => (entry.unregistered = true),
            }) as unknown as ServiceWorkerRegistration,
        ),
      ready: Promise.resolve({
        active: { postMessage: (message: unknown) => posted.push(message) },
      } as unknown as ServiceWorkerRegistration),
    },
    caches: {
      keys: async () => [...cacheNames],
      delete: async (name: string) => cacheNames.delete(name),
    },
    loadedUrls: () => ["/pos", "https://pos.seramet.co.ke/assets/a.js"],
    store: {
      getPreference: async <T>(id: string) => preferences.get(id) as T | undefined,
      setPreference: async (id: string, value: unknown) => void preferences.set(id, value),
    },
    now: () => clock,
  };
  return {
    hub,
    deps,
    preferences,
    registrations,
    posted,
    cacheNames,
    localStorage,
    loopback,
    advance: (ms: number) => (clock += ms),
    setCloud: (cloud: typeof options.cloud) => (options.cloud = cloud),
    setAuthority: (authority: string | null) => (options.authority = authority),
  };
}

describe("offline POS page: what a till keeps", () => {
  it("keeps the page and the start-up record only on a hub till", async () => {
    const t = setup({ cloud: "released" });
    expect(await rememberForOfflineStart(t.hub, actor, configuration, t.deps)).toBe("ENABLED");
    expect(t.registrations.map((entry) => entry.scriptURL)).toEqual([
      `https://pos.seramet.co.ke${OFFLINE_SHELL_SCRIPT}`,
    ]);
    expect(t.posted).toEqual([{ type: "save-current", urls: ["/pos", expect.any(String)] }]);
    expect(t.preferences.get("hybrid-offline-boot-v1")).toMatchObject({ actor, configuration });
  });

  it("registers nothing on a cloud-only till and removes what a former hub till kept", async () => {
    const t = setup({ cloud: "cloud-only" });
    expect(await rememberForOfflineStart(t.hub, actor, configuration, t.deps)).toBe("REMOVED");
    expect(t.registrations).toEqual([]);
    expect(t.loopback).not.toHaveBeenCalled();
    const former = setup({ cloud: "released" });
    await rememberForOfflineStart(former.hub, actor, configuration, former.deps);
    former.setCloud("cloud-only");
    expect(await rememberForOfflineStart(former.hub, actor, configuration, former.deps)).toBe(
      "REMOVED",
    );
    expect(former.registrations.every((entry) => entry.unregistered)).toBe(true);
    expect([...former.cacheNames]).toEqual(["other-cache"]);
    expect(former.preferences.get("hybrid-offline-boot-v1")).toBeNull();
  });

  it("changes nothing when the answer is unknown", async () => {
    const t = setup({ cloud: "down" });
    expect(await rememberForOfflineStart(t.hub, actor, configuration, t.deps)).toBe("UNCHANGED");
    expect(t.registrations).toEqual([]);
  });

  it("only touches its own service worker", async () => {
    const t = setup({ cloud: "released" });
    t.registrations.push({
      scriptURL: "https://pos.seramet.co.ke/other-sw.js",
      unregistered: false,
    });
    await enableOfflineShell(t.deps);
    await disableOfflineShell(t.deps);
    expect(
      t.registrations.find((entry) => entry.scriptURL.endsWith("/other-sw.js"))!.unregistered,
    ).toBe(false);
  });
});

describe("offline POS page: starting without the cloud", () => {
  async function saved(t: ReturnType<typeof setup>) {
    await rememberForOfflineStart(t.hub, actor, configuration, t.deps);
    t.setCloud("down");
  }

  it("starts from the saved record while the hub holds the branch", async () => {
    const t = setup({ cloud: "released" });
    await saved(t);
    const record = await offlineStart(t.hub, t.deps, { tenantId: "tenant-a" });
    expect(record).toMatchObject({ actor, configuration });
    // After a browser restart it also starts, because the cloud really cannot be reached.
    expect(
      await offlineStart(t.hub, t.deps, { tenantId: "tenant-a", requireCloudUnreachable: true }),
    ).not.toBeNull();
  });

  it("refuses when the hub does not hold the branch, is not answering, or the record is old", async () => {
    const shadow = setup({ cloud: "released" });
    await saved(shadow);
    shadow.setAuthority("SHADOW");
    expect(await offlineStart(shadow.hub, shadow.deps, {})).toBeNull();

    const stopped = setup({ cloud: "released" });
    await saved(stopped);
    stopped.setAuthority(null);
    // A hub that held the branch and stopped is RECOVERY: nothing to sell through.
    expect(await offlineStart(stopped.hub, stopped.deps, {})).toBeNull();

    const old = setup({ cloud: "released" });
    await saved(old);
    old.advance(OFFLINE_BOOT_MAX_AGE_MS + 1);
    expect(await offlineStart(old.hub, old.deps, {})).toBeNull();
    // An expired record is deleted, not just ignored.
    expect(old.preferences.get("hybrid-offline-boot-v1")).toBeNull();
  });

  it("refuses another restaurant's record and a restart while the cloud answers", async () => {
    const t = setup({ cloud: "released" });
    await saved(t);
    expect(await offlineStart(t.hub, t.deps, { tenantId: "tenant-b" })).toBeNull();
    t.setCloud("released");
    expect(
      await offlineStart(t.hub, t.deps, { tenantId: "tenant-a", requireCloudUnreachable: true }),
    ).toBeNull();
  });

  it("has nothing to start from on a till that never sold through a hub", async () => {
    const t = setup({ cloud: "down" });
    expect(await offlineStart(t.hub, t.deps, {})).toBeNull();
    expect(t.loopback).not.toHaveBeenCalled();
  });
});

describe("offline POS page: what the start-up record holds", () => {
  it("drops connection settings, staff e-mail addresses and other branches' printers", () => {
    const state = {
      connections: [
        {
          id: "c1",
          displayName: "M-Pesa",
          configuration: { shortcode: "123456" },
          metadata: { note: "x" },
          secretReference: "vault://c1",
          externalAccountId: "acct-1",
        },
      ],
      devices: [
        { id: "d1", branchId: "branch-a" },
        { id: "d2", branchId: "branch-b" },
      ],
      printRoutes: [
        { id: "r1", branchId: "branch-a" },
        { id: "r2", branchId: "branch-b" },
      ],
      users: [{ id: "user-amina", name: "Amina", email: "amina@example.com" }],
    } as unknown as PlatformState;
    const kept = offlineBootConfiguration(state, "branch-a");
    expect(kept.connections).toEqual([
      { id: "c1", displayName: "M-Pesa", configuration: {}, metadata: {} },
    ]);
    expect(kept.devices.map((device) => device.id)).toEqual(["d1"]);
    expect(kept.printRoutes.map((route) => route.id)).toEqual(["r1"]);
    expect(kept.users).toEqual([{ id: "user-amina", name: "Amina" }]);
  });
});
