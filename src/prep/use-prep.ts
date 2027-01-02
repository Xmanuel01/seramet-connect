import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuietRefresh } from "@/hooks/use-quiet-refresh";
import { getSerametAccessToken } from "@/lib/access-token";
import { useAppContext } from "@/lib/app-context";

export type PrepMethodStep = {
  step?: number;
  title?: string;
  instruction?: string;
  durationMinutes?: number;
  temperature?: string;
  checkpoint?: string;
};

export type PrepTask = {
  id: string;
  branchId: string;
  businessDate: string;
  recipeId: string;
  recipeName: string;
  recipeVersionId: string;
  recipeVersion: number;
  currentRecipeVersionId: string | null;
  outputItemId: string;
  outputItemName: string;
  defaultWarehouseId: string | null;
  yieldQuantityMicro: number;
  yieldUnitId: string;
  yieldUnitSymbol: string | null;
  forecastRequiredMicro: number;
  preparedAvailableMicro: number;
  safetyBufferMicro: number;
  recommendedBatchMicro: number;
  targetQuantityMicro: number | null;
  effectiveTargetMicro: number;
  dueAt: string | null;
  stationId: string | null;
  stationName: string | null;
  warehouseId: string | null;
  warehouseName: string | null;
  productionBatchId: string | null;
  productionStatus: string | null;
  actualOutputQuantityMicro: number | null;
  status: "RECOMMENDED" | "ADJUSTED" | "APPROVED" | "STARTED" | "COMPLETED" | "DISMISSED";
  quality: "HIGH" | "MEDIUM" | "LOW" | "INSUFFICIENT_DATA";
  explanation: Record<string, unknown>;
  adjustmentReason: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  dismissedBy: string | null;
  dismissedAt: string | null;
  dismissalReason: string | null;
  revision: number;
  generatedAt: string;
  updatedAt: string;
  recipeVersionCurrent: boolean;
  cookbookPublished: boolean;
  cookbook: {
    id: string;
    revision: number;
    prepMinutes: number;
    cookMinutes: number;
    portionLabel: string | null;
    imageUrl: string | null;
    chefNotes: string | null;
    method: PrepMethodStep[];
    sourceDocument: string | null;
    sourceReference: string | null;
    changeSummary: string | null;
    publishedAt: string;
  } | null;
  ingredients: Array<{
    id: string;
    inventoryItemId: string | null;
    subRecipeId: string | null;
    name: string;
    recipeQuantityMicro: number;
    scaledQuantityMicro: number;
    requiredWithWasteMicro: number;
    unitId: string;
    unitSymbol: string | null;
    wasteFactorBps: number;
    optional: boolean;
  }>;
};

export type PrepWarehouse = { id: string; code: string; name: string };
export type PrepStation = { id: string; code: string; name: string; station_type: string };

export type PrepLibrary = {
  branchId: string;
  businessDate: string;
  tasks: PrepTask[];
  recipes?: Array<{ id: string; name: string; yield_unit_symbol: string | null }>;
  warehouses: PrepWarehouse[];
  stations: PrepStation[];
  generatedAt: string;
};

// Bounded polling: a short wait for the background worker, never a fixed fake delay.
const REGENERATE_CHECKS = 5;
const REGENERATE_CHECK_INTERVAL_MS = 2000;

function latestGeneration(library: PrepLibrary | null) {
  return (library?.tasks ?? []).reduce(
    (latest, task) => (task.generatedAt > latest ? task.generatedAt : latest),
    "",
  );
}

export function usePrep(enabled: boolean) {
  const { activeTenantId, branchId, currentUser, role } = useAppContext();
  const [data, setData] = useState<PrepLibrary | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [error, setError] = useState("");

  const headers = useMemo(() => {
    const token = getSerametAccessToken();
    return {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
      "x-seramet-user-id": currentUser.id,
      "x-seramet-tenant-id": activeTenantId,
      "x-seramet-branch-id": branchId,
      "x-seramet-user": currentUser.name,
      "x-seramet-role": role,
    };
  }, [activeTenantId, branchId, currentUser.id, currentUser.name, role]);

  // Only the newest answer counts, so a slow one can't bring back how things were.
  const newest = useRef(0);
  const refresh = useCallback(
    async ({ quiet = false } = {}): Promise<PrepLibrary | null> => {
      if (!enabled) {
        setStatus("idle");
        setError("");
        setData(null);
        return null;
      }
      const request = ++newest.current;
      if (!quiet) {
        setStatus("loading");
        setError("");
      }
      setData((current) => (current?.branchId === branchId ? current : null));
      try {
        const response = await fetch(
          "/api/seramet/prep/library?branchId=" + encodeURIComponent(branchId),
          { headers },
        );
        const payload = (await response.json().catch(() => ({}))) as {
          prep?: PrepLibrary;
          message?: string;
          error?: string;
        };
        if (!response.ok) {
          throw new Error(
            payload.message ?? payload.error ?? "Prep query failed (" + response.status + ")",
          );
        }
        if (request === newest.current) {
          setData(payload.prep ?? null);
          setStatus("ready");
          setError("");
        }
        return payload.prep ?? null;
      } catch (cause) {
        if (request !== newest.current) return null;
        const message = cause instanceof Error ? cause.message : "Prep query failed";
        if (quiet) {
          // What is on the screen stays; a first load that was overtaken still has to end.
          setStatus((current) => (current === "loading" ? "error" : current));
          return null;
        }
        setData(null);
        setError(message);
        setStatus("error");
        return null;
      }
    },
    [branchId, enabled, headers],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useQuietRefresh(refresh, enabled);

  const command = useCallback(
    async <T>(path: string, body: unknown): Promise<T> => {
      if (!enabled)
        throw new Error("Can't reach Seramet right now. Check your connection, then try again.");
      const response = await fetch(path, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => ({}))) as T & {
        message?: string;
        error?: string;
      };
      if (!response.ok) {
        throw new Error(payload.message ?? payload.error ?? "That wasn't saved. Try again.");
      }
      await refresh();
      return payload;
    },
    [enabled, headers, refresh],
  );

  // Regeneration runs in the background worker. The result says what actually happened:
  // the list changed, the job is still queued, or this hour's run was already requested.
  const regenerate = useCallback(async (): Promise<string> => {
    if (!enabled)
      throw new Error("Can't reach Seramet right now. Check your connection, then try again.");
    const before = latestGeneration(data);
    const response = await fetch("/api/seramet/prep/regenerate", {
      method: "POST",
      headers,
      body: JSON.stringify({ branchId }),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      message?: string;
      error?: string;
      queued?: { duplicate?: boolean };
    };
    if (!response.ok) {
      throw new Error(payload.message ?? payload.error ?? "Couldn't make a new list. Try again.");
    }
    for (let attempt = 0; attempt < REGENERATE_CHECKS; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, REGENERATE_CHECK_INTERVAL_MS));
      const latest = latestGeneration(await refresh());
      if (latest && latest !== before) return "Prep list updated.";
    }
    return payload.queued?.duplicate
      ? "This hour's prep list was already requested. It will show here shortly."
      : "A new list is being made. It will show here in a minute.";
  }, [branchId, data, enabled, headers, refresh]);

  return { data, status, error, refresh, command, regenerate };
}
