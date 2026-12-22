import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { changesRecords } from "@/lib/realtime-relevance";
import { createScopedReadGuard } from "@/lib/scoped-read-guard";
import { createTransactionRefreshCoordinator } from "@/lib/transaction-refresh-coordinator";
import { getSerametAccessToken } from "@/lib/access-token";
import { useAppContext } from "@/lib/app-context";
import type {
  FoodCostBridge,
  ManagementControlCentre,
  OwnerControlCentre,
} from "@/management/types";
import { RequestError, reportError } from "@/lib/user-facing-error";

export function useManagementIntelligence(enabled = true) {
  const { activeTenantId, branchId, branchRecords, currentUser, isAllBranches, role } =
    useAppContext();
  const selectedBranchIds = useMemo(
    () => (isAllBranches ? branchRecords.map((branch) => branch.id) : [branchId]),
    [branchId, branchRecords, isAllBranches],
  );
  const branchKey = selectedBranchIds.join("|");
  const scopeKey = `${activeTenantId}:${currentUser.id}:${role}:${branchKey}:${enabled}`;
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const readGuard = useMemo(() => createScopedReadGuard(() => scopeRef.current), []);
  const headers = useMemo(() => {
    const token = getSerametAccessToken();
    return {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "x-seramet-user-id": currentUser.id,
      "x-seramet-tenant-id": activeTenantId,
      "x-seramet-branch-id": branchId,
      "x-seramet-user": currentUser.name,
      "x-seramet-role": role,
      ...(isAllBranches ? { "x-seramet-branch-scope": "ALL" } : {}),
    };
  }, [activeTenantId, branchId, currentUser.id, currentUser.name, isAllBranches, role]);
  const [controls, setControls] = useState<ManagementControlCentre[]>([]);
  const [owner, setOwner] = useState<OwnerControlCentre | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [error, setError] = useState("");
  const [asOf, setAsOf] = useState<string | null>(null);
  // The scope whose figures are on screen: a refresh that fails keeps them instead of
  // replacing a loaded page with an error.
  const loadedScope = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    if (scopeRef.current !== scopeKey) return;
    const read = readGuard.begin(scopeKey);
    if (!enabled) {
      setControls([]);
      setOwner(null);
      setStatus("idle");
      return;
    }
    const refreshing = loadedScope.current === scopeKey;
    if (!refreshing) setStatus("loading");
    setError("");
    try {
      const branchIds = branchKey.split("|").filter(Boolean);
      const [controlRows, ownerPayload] = await Promise.all([
        Promise.all(
          branchIds.map(async (selectedBranchId) => {
            const response = await fetch(
              `/api/seramet/management/control-centre?branchId=${encodeURIComponent(selectedBranchId)}&limit=100`,
              { headers, signal: read.signal },
            );
            const body = (await response.json().catch(() => ({}))) as {
              controlCentre?: ManagementControlCentre;
              message?: string;
              error?: string;
            };
            if (!response.ok || !body.controlCentre) {
              throw new RequestError(response.status, body.message ?? body.error ?? "");
            }
            return body.controlCentre;
          }),
        ),
        isAllBranches
          ? fetch("/api/seramet/management/owner", { headers, signal: read.signal }).then(
              async (response) => {
                const body = (await response.json().catch(() => ({}))) as {
                  owner?: OwnerControlCentre;
                  message?: string;
                };
                if (!response.ok || !body.owner) {
                  throw new RequestError(response.status, body.message ?? "");
                }
                return body.owner;
              },
            )
          : Promise.resolve(null),
      ]);
      if (!read.isCurrent()) return;
      setControls(controlRows);
      setOwner(ownerPayload);
      loadedScope.current = scopeKey;
      setStatus("ready");
      setAsOf(new Date().toISOString());
    } catch (cause) {
      if (!read.isCurrent()) return;
      if (refreshing) {
        // Keep the figures already shown; the next refresh brings them up to date.
        reportError(cause, "");
        setStatus("ready");
        return;
      }
      setControls([]);
      setOwner(null);
      setError(reportError(cause, "Something went wrong on our side. Try again in a moment."));
      setStatus("error");
    }
  }, [branchKey, enabled, headers, isAllBranches, readGuard, scopeKey]);

  useEffect(() => {
    setControls([]);
    setOwner(null);
    setAsOf(null);
    loadedScope.current = null;
    void refresh();
    return () => readGuard.cancel();
  }, [readGuard, refresh]);

  useEffect(() => {
    if (!enabled) return;
    const coordinator = createTransactionRefreshCoordinator({
      refresh,
      now: Date.now,
      schedule: (run, delay) => window.setTimeout(run, delay),
      cancel: (timer) => window.clearTimeout(timer),
    });
    const onRefresh = () => coordinator.request();
    const onLive = (event: Event) => {
      if (changesRecords((event as CustomEvent).detail)) onRefresh();
    };
    window.addEventListener("seramet:realtime", onLive);
    window.addEventListener("seramet:refresh", onRefresh);
    return () => {
      coordinator.stop();
      window.removeEventListener("seramet:realtime", onLive);
      window.removeEventListener("seramet:refresh", onRefresh);
    };
  }, [enabled, refresh]);

  const command = useCallback(
    async <T>(path: string, body: unknown): Promise<T> => {
      const response = await fetch(path, { method: "POST", headers, body: JSON.stringify(body) });
      const payload = (await response.json().catch(() => ({}))) as T & {
        message?: string;
        error?: string;
      };
      if (!response.ok) {
        throw new RequestError(response.status, payload.message ?? payload.error ?? "");
      }
      await refresh();
      return payload;
    },
    [headers, refresh],
  );

  const recalculate = useCallback(
    () =>
      command<{ queued: unknown }>("/api/seramet/management/recalculate", {
        ...(isAllBranches ? {} : { branchId }),
      }),
    [branchId, command, isAllBranches],
  );

  const transitionAction = useCallback(
    (
      actionId: string,
      nextStatus: "ACKNOWLEDGED" | "IN_PROGRESS" | "RESOLVED" | "DISMISSED",
      note: string,
    ) =>
      command(`/api/seramet/management/actions/${encodeURIComponent(actionId)}/transition`, {
        status: nextStatus,
        note,
      }),
    [command],
  );

  const loadFoodCostBridge = useCallback(
    async (input: {
      branchId: string;
      currentStart: string;
      currentEnd: string;
      previousStart: string;
      previousEnd: string;
    }) => {
      const query = new URLSearchParams(input).toString();
      const response = await fetch(`/api/seramet/management/food-cost-bridge?${query}`, {
        headers,
      });
      const payload = (await response.json().catch(() => ({}))) as {
        bridge?: FoodCostBridge;
        message?: string;
      };
      if (!response.ok || !payload.bridge) {
        throw new Error(payload.message ?? `Food-cost bridge unavailable (${response.status})`);
      }
      return payload.bridge;
    },
    [headers],
  );

  const combined = useMemo(
    () => ({
      netSalesMinor: controls.reduce((sum, row) => sum + (row.latest?.netSalesMinor ?? 0), 0),
      grossProfitMinor: controls.reduce((sum, row) => sum + (row.latest?.grossProfitMinor ?? 0), 0),
      orderCount: controls.reduce((sum, row) => sum + (row.latest?.orderCount ?? 0), 0),
      openActions: controls.reduce((sum, row) => sum + row.actions.length, 0),
    }),
    [controls],
  );

  return {
    controls,
    control: controls[0] ?? null,
    owner,
    combined,
    asOf,
    status,
    error,
    refresh,
    recalculate,
    transitionAction,
    loadFoodCostBridge,
  };
}
