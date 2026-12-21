import type { ExecutionMode } from "@/lib/hybrid-execution-router";
import type { BackendStatus } from "@/hooks/use-transaction-engine";

/** Connection health is independent of saves and persisted offline commands. */
export function connectionPresentation(
  status: BackendStatus,
  executionMode: ExecutionMode = "CLOUD_ONLY",
) {
  // Through the branch hub the label names the hub, so staff know where sales are recorded.
  if (executionMode === "RECOVERY")
    return { label: "Branch hub not answering", health: "offline" as const };
  if (executionMode !== "CLOUD_ONLY" && (status === "synced" || status === "syncing"))
    return executionMode === "HYBRID_DISCONNECTED"
      ? { label: "Branch hub · internet down", health: "online" as const }
      : { label: "Branch hub", health: "online" as const };
  switch (status) {
    case "synced":
    case "syncing":
      return { label: "Online", health: "online" as const };
    case "reconnecting":
      return { label: "Reconnecting", health: "connecting" as const };
    case "loading":
      return { label: "Connecting", health: "connecting" as const };
    case "offline":
      return { label: "Offline", health: "offline" as const };
    case "conflict":
      return { label: "Sync conflict", health: "warning" as const };
    case "error":
      return { label: "Connection unstable", health: "warning" as const };
    case "service-error":
      return { label: "Service unavailable", health: "warning" as const };
  }
}

export function syncActivityLabel(
  status: BackendStatus,
  activeMutationCount: number,
  pendingSyncCount: number,
  offlineReplayInProgress = false,
) {
  if (offlineReplayInProgress) {
    return `Replaying ${pendingSyncCount} offline command${pendingSyncCount === 1 ? "" : "s"}`;
  }
  const pending = pendingSyncCount
    ? `${pendingSyncCount} offline command${pendingSyncCount === 1 ? "" : "s"} pending`
    : "";
  if (activeMutationCount > 0 || status === "syncing") {
    return pending ? `Saving · ${pending}` : "Saving";
  }
  return pending || null;
}
