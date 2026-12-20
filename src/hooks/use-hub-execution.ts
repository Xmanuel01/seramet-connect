import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { useAppContext } from "@/lib/app-context";
import { createHubClient, type HubClient, type HubScope } from "@/lib/hybrid-hub-client";

const browserStorage = (kind: "localStorage" | "sessionStorage") => {
  try {
    return typeof window === "undefined" ? null : window[kind];
  } catch {
    return null;
  }
};

let browserClient: HubClient | null = null;

/** The one hub connection for this tab (shared by every screen). */
export function hubClient(): HubClient {
  browserClient ??= createHubClient({
    fetch: (input, init) => fetch(input, init),
    cloudFetch: (path, init) => authenticatedFetch(path, init),
    storage: browserStorage("localStorage"),
    sessionStorage: browserStorage("sessionStorage"),
    online: () => (typeof navigator === "undefined" ? true : navigator.onLine),
    now: Date.now,
  });
  return browserClient;
}

/** Test hook: replace the tab's client. */
export function setHubClientForTests(client: HubClient | null) {
  browserClient = client;
}

export function useHubScope(): HubScope {
  const { activeTenantId, branchId, currentUser } = useAppContext();
  return useMemo(
    () => ({ tenantId: activeTenantId, branchId, userId: currentUser.id }),
    [activeTenantId, branchId, currentUser.id],
  );
}

/** How this till sells right now, and the hub sign-in state, for screens to show. */
export function useHubExecution() {
  const scope = useHubScope();
  const client = hubClient();
  useSyncExternalStore(client.subscribe, client.version, () => 0);
  useEffect(() => {
    void client.resolve(scope).catch(() => undefined);
  }, [client, scope]);
  const signIn = useCallback((pin: string) => client.signIn(scope, pin), [client, scope]);
  return {
    scope,
    execution: client.current(scope),
    signInRequired: client.signInRequired(scope),
    signIn,
  };
}
