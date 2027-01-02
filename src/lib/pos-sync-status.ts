import { useEffect, useState } from "react";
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

type Presentation = ReturnType<typeof connectionPresentation>;

/** How long a worse connection state must last before the till shows it. */
export const CONNECTION_SETTLE_MS = 8_000;

/**
 * What the till shows, with short blips held back: a worse state (offline, reconnecting,
 * unstable, connecting) appears only once it has lasted {@link CONNECTION_SETTLE_MS}, while a recovery shows
 * at once. A single slow answer or a Wi-Fi hiccup no longer flips the pill back and forth.
 * Display only: offline sales and saving still follow the live connection.
 */
export function useSteadyConnection(live: Presentation, settleMs = CONNECTION_SETTLE_MS) {
  // Opening another page reloads the branch's sales, which starts as "Connecting". Carry the
  // last shown state over instead, so moving between pages does not flash the pill.
  const [shown, setShown] = useState(() => lastShownConnection ?? live);
  useEffect(() => {
    lastShownConnection = shown;
  }, [shown]);
  useEffect(() => {
    const wait = connectionSettleDelay(shown, live, settleMs);
    if (wait === null) return;
    if (wait === 0) {
      setShown(live);
      return;
    }
    const timer = setTimeout(() => setShown(live), wait);
    return () => clearTimeout(timer);
  }, [live.label, live.health, shown.label, shown.health, settleMs]); // eslint-disable-line react-hooks/exhaustive-deps
  return shown;
}

/** The pill's last shown state in this window, kept across page changes. */
let lastShownConnection: Presentation | undefined;

/** null: nothing to change; 0: show the new state now; otherwise how long it must last first. */
export function connectionSettleDelay(
  shown: Presentation,
  live: Presentation,
  settleMs = CONNECTION_SETTLE_MS,
) {
  if (live.label === shown.label && live.health === shown.health) return null;
  // A recovery, and a sync conflict that needs staff, show at once.
  return live.health === "online" || live.label === "Sync conflict" ? 0 : settleMs;
}
