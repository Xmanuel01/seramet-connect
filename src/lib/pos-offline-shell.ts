/**
 * The offline POS page for tills that sell through their branch hub
 * (docs/hybrid/phase-6/POS_HUB_ROUTING.md#offline-page).
 *
 * Two parts, both only on a till whose branch is released for hub selling and whose hub holds
 * authority, and both removed when the branch goes back to the cloud:
 *
 * 1. A service worker (`public/pos-offline-sw.js`) that keeps a copy of the selling pages and
 *    their built files, so the page itself opens without internet.
 * 2. A start-up record: the signed-in person and the restaurant set-up from the last successful
 *    cloud start, so the app can start without the cloud. It is used only when the cloud cannot
 *    be reached, the tab still holds this person's interactive sign-in, the record is at most
 *    `OFFLINE_BOOT_MAX_AGE_MS` old (the hub's offline authorisation period), and the hub on this
 *    computer holds the branch. Every sale still needs the person's PIN on the hub, which checks
 *    it and their permissions itself. If the browser was restarted (no interactive sign-in in the
 *    tab, for example after a power cut), only the saved person can start, and only after their
 *    PIN on the hub; anyone else waits for the internet to sign in.
 *
 * Cloud-only tills register nothing and keep nothing: today's behaviour.
 */
import { offlineStore } from "@/offline/offline-store";
import { isHubMode, type HubClient, type HubScope } from "@/lib/hybrid-hub-client";
import type { BranchId, PlatformState } from "@/platform/types";

export const OFFLINE_SHELL_SCRIPT = "/pos-offline-sw.js";
const OFFLINE_SHELL_CACHE_PREFIX = "seramet-pos-shell-";
const OFFLINE_BOOT_KEY = "hybrid-offline-boot-v1";
/** Same as the hub's default offline authorisation period (72 hours). */
export const OFFLINE_BOOT_MAX_AGE_MS = 72 * 3_600_000;

export type OfflineBootRecord<Actor, Configuration> = {
  version: 1;
  actor: Actor;
  configuration: Configuration;
  savedAt: string;
};

type ScopedActor = { id: string; tenantId: string; branchId: string };

export type OfflineShellDependencies = {
  serviceWorker: Pick<ServiceWorkerContainer, "register" | "getRegistrations" | "ready"> | null;
  caches: Pick<CacheStorage, "keys" | "delete"> | null;
  /** Same-origin files this page already loaded, and the page itself. */
  loadedUrls: () => string[];
  store: Pick<typeof offlineStore, "getPreference" | "setPreference">;
  now: () => number;
};

export function browserOfflineShellDependencies(): OfflineShellDependencies {
  const usable =
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator;
  return {
    serviceWorker: usable ? navigator.serviceWorker : null,
    caches: typeof caches === "undefined" ? null : caches,
    loadedUrls: () => {
      if (typeof window === "undefined") return [];
      const resources = performance
        .getEntriesByType("resource")
        .map((entry) => entry.name)
        .filter((name) => name.startsWith(window.location.origin));
      return [window.location.pathname, ...resources];
    },
    store: offlineStore,
    now: Date.now,
  };
}

const scopeOf = (actor: ScopedActor): HubScope => ({
  tenantId: actor.tenantId,
  branchId: actor.branchId,
  userId: actor.id,
});

const isOurs = (registration: ServiceWorkerRegistration) =>
  [registration.active, registration.waiting, registration.installing].some((worker) =>
    worker?.scriptURL.endsWith(OFFLINE_SHELL_SCRIPT),
  );

export async function enableOfflineShell(deps: OfflineShellDependencies) {
  if (!deps.serviceWorker) return false;
  await deps.serviceWorker.register(OFFLINE_SHELL_SCRIPT, { scope: "/" });
  const ready = await deps.serviceWorker.ready;
  ready.active?.postMessage({ type: "save-current", urls: deps.loadedUrls() });
  return true;
}

export async function disableOfflineShell(deps: OfflineShellDependencies) {
  let removed = false;
  if (deps.serviceWorker)
    for (const registration of await deps.serviceWorker.getRegistrations())
      if (isOurs(registration)) removed = (await registration.unregister()) || removed;
  if (deps.caches)
    for (const key of await deps.caches.keys())
      if (key.startsWith(OFFLINE_SHELL_CACHE_PREFIX))
        removed = (await deps.caches.delete(key)) || removed;
  return removed;
}

export async function clearOfflineBoot(store: OfflineShellDependencies["store"] = offlineStore) {
  await store.setPreference(OFFLINE_BOOT_KEY, null).catch(() => undefined);
}

/**
 * The restaurant set-up an offline start needs, and no more: the record sits in this browser's
 * IndexedDB for up to `OFFLINE_BOOT_MAX_AGE_MS`. Payment connections keep their names and
 * status but not their settings or account references; staff keep their names and roles but
 * not their e-mail addresses; only the saved branch's printers and print routes are kept, since
 * the till prints its own receipts and tickets while offline.
 */
export function offlineBootConfiguration(state: PlatformState, branchId: BranchId): PlatformState {
  return {
    ...state,
    connections: state.connections.map(
      ({ secretReference: _s, externalAccountId: _e, statusMessage: _m, ...connection }) => ({
        ...connection,
        configuration: {},
        metadata: {},
      }),
    ),
    devices: state.devices.filter((device) => device.branchId === branchId),
    printRoutes: state.printRoutes.filter((route) => route.branchId === branchId),
    users: state.users.map(({ email: _email, ...user }) => user),
  };
}

/**
 * After a successful cloud start: on a hub till, keep the page and the start-up record current;
 * on a till the cloud says is cloud-only, remove both. When the answer is unknown (cloud not
 * reached), change nothing.
 */
export async function rememberForOfflineStart<Actor extends ScopedActor, Configuration>(
  hub: HubClient,
  actor: Actor,
  configuration: Configuration,
  deps: OfflineShellDependencies,
) {
  const execution = await hub.resolve(scopeOf(actor), { force: true });
  if (isHubMode(execution.mode)) {
    const record: OfflineBootRecord<Actor, Configuration> = {
      version: 1,
      actor,
      configuration,
      savedAt: new Date(deps.now()).toISOString(),
    };
    await deps.store.setPreference(OFFLINE_BOOT_KEY, record);
    await enableOfflineShell(deps).catch(() => false);
    return "ENABLED" as const;
  }
  if (execution.mode === "CLOUD_ONLY" && execution.cloud === "AVAILABLE" && !execution.released) {
    await clearOfflineBoot(deps.store);
    await disableOfflineShell(deps).catch(() => false);
    return "REMOVED" as const;
  }
  return "UNCHANGED" as const;
}

/**
 * Start without the cloud. Returns the saved person and set-up only when every condition in the
 * module comment holds; otherwise null, and the app shows its usual "cannot connect" screen.
 */
export async function offlineStart<Actor extends ScopedActor, Configuration>(
  hub: HubClient,
  deps: OfflineShellDependencies,
  expected: {
    tenantId?: string | null;
    /**
     * When the tab holds no interactive sign-in (the browser was restarted), start only if the
     * cloud really cannot be reached; with internet the person signs in to the cloud as usual.
     */
    requireCloudUnreachable?: boolean;
  },
): Promise<OfflineBootRecord<Actor, Configuration> | null> {
  const record = await deps.store
    .getPreference<OfflineBootRecord<Actor, Configuration> | null>(OFFLINE_BOOT_KEY)
    .catch(() => null);
  if (!record) return null;
  const age = deps.now() - Date.parse(record.savedAt);
  if (
    record.version !== 1 ||
    !record.actor ||
    !record.configuration ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > OFFLINE_BOOT_MAX_AGE_MS
  ) {
    // Unusable or past its offline period: it can never start the app, so it is not kept.
    await clearOfflineBoot(deps.store);
    return null;
  }
  if (expected.tenantId && expected.tenantId !== record.actor.tenantId) return null;
  const execution = await hub.resolve(scopeOf(record.actor), { force: true });
  if (expected.requireCloudUnreachable && execution.cloud !== "UNAVAILABLE") return null;
  return isHubMode(execution.mode) ? record : null;
}

/** Scope of the saved person, for the hub PIN check of a locked offline start. */
export const offlineStartScope = (actor: ScopedActor) => scopeOf(actor);
