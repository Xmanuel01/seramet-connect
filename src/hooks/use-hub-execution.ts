import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useAppContext } from "@/lib/app-context";
import { hubClient } from "@/lib/hub-client-instance";
import type { HubScope } from "@/lib/hybrid-hub-client";

export { hubClient, setHubClientForTests } from "@/lib/hub-client-instance";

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
