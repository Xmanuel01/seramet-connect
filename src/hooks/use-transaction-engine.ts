import type { Loading } from "@/lib/loading";
import {
  HOLDS_HEADER,
  holdsHeader,
  stateFromAnswer,
  type HeldState,
  type TransactionStateChanges,
} from "@/lib/transaction-state-changes";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { commandTargetsUnchanged } from "@/lib/command-rebase";
import { changesTransactions } from "@/lib/realtime-relevance";
import { getSerametAccessToken } from "@/lib/access-token";
import { closingMutationActions } from "@/payments/daily-closing";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { posConnectivity, usePosConnectivity } from "@/lib/pos-connectivity";
import { tracePos } from "@/lib/pos-lifecycle-trace";
import { serializeOfflineReplay } from "@/offline/replay-coordinator";
import { useAppContext } from "@/lib/app-context";
import { applyServerMutation } from "@/lib/seramet-repository";
import {
  TransactionEngine,
  createEmptyTransactionState,
  type TransactionState,
} from "@/lib/transaction-engine";
import { acknowledgedSyncStatus, offlineStore } from "@/offline/offline-store";
import {
  createTransactionRefreshCoordinator,
  mayApplyRemoteSnapshot,
  readOptionalOfflineSnapshot,
} from "@/lib/transaction-refresh-coordinator";
import {
  offlineAllowedCommands,
  type OfflineAllowedCommand,
  type OfflineCommand,
} from "@/offline/types";
import { UserFacingError } from "@/lib/user-facing-error";
import { hubClient } from "@/hooks/use-hub-execution";
import {
  HubRequestError,
  HubSignInRequiredError,
  HubUnavailableError,
  hubSendRefusal,
  isHubMode,
  locallyEligible,
  type HubClient,
  type HubExecution,
  type HubScope,
} from "@/lib/hybrid-hub-client";
import type { ExecutionMode } from "@/lib/hybrid-execution-router";
import {
  clearPendingPosCommand,
  forgetUnconfirmedHubCommand,
  pendingCommandTarget,
  rememberUnconfirmedHubCommand,
  unconfirmedHubCommandKey,
  setPendingPosCommandTarget,
  updatePendingPosCommandRevision,
  preparePosCommand,
  readPendingPosCommand,
  recoverablePosActions,
  type PendingPosCommand,
} from "@/lib/pos-command-recovery";

export type BackendStatus =
  | "loading"
  | "synced"
  | "syncing"
  | "offline"
  | "reconnecting"
  | "conflict"
  | "error"
  | "service-error";

type PersistenceMode = "unknown" | "development" | "authoritative";

// Shared by every page in this tab. Each page used to repeat the health and session requests
// before it could ask for its snapshot; the server's persistence mode cannot change while the
// tab is open, and a sign-in scope only needs proving once (an auth rejection forgets it).
let probedPersistenceMode: Exclude<PersistenceMode, "unknown"> | undefined;
const validatedSessions = new Map<string, { deviceId?: string }>();

/**
 * Through the hub: follow its change notifications so sales on the branch's other tills, the
 * kitchen and the bar show here, with a slow poll in case notifications stop, and check the
 * branch's authority again regularly. Each refresh is window-wide, so the tab keeps one stream
 * and one set of timers per hub scope however many pages use the engine.
 */
const hubFollowers = new Map<string, { users: number; stop: () => void }>();

function startHubFollow(hub: HubClient, scope: HubScope) {
  const controller = new AbortController();
  let stopped = false;
  const refresh = () => window.dispatchEvent(new Event("seramet:refresh"));
  void (async () => {
    while (!stopped) {
      await hub.follow(scope, refresh, controller.signal).catch(() => undefined);
      if (stopped) return;
      await new Promise((resume) => window.setTimeout(resume, 3_000));
      if (!stopped) refresh();
    }
  })();
  const poll = window.setInterval(() => {
    if (document.visibilityState !== "hidden") refresh();
  }, 15_000);
  // Authority can be suspended or handed back to the cloud: check again regularly.
  const recheck = window.setInterval(
    () => void hub.resolve(scope, { force: true }).catch(() => undefined),
    30_000,
  );
  return () => {
    stopped = true;
    controller.abort();
    window.clearInterval(poll);
    window.clearInterval(recheck);
  };
}

function followHub(hub: HubClient, scope: HubScope) {
  const key = `${scope.tenantId}:${scope.branchId}:${scope.userId}`;
  const entry = hubFollowers.get(key) ?? { users: 0, stop: startHubFollow(hub, scope) };
  entry.users += 1;
  hubFollowers.set(key, entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.users -= 1;
    if (entry.users > 0) return;
    if (hubFollowers.get(key) === entry) hubFollowers.delete(key);
    entry.stop();
  };
}

/**
 * How often a command refused because something else in the restaurant changed is sent again by
 * itself. Each time only when nothing it names changed; the same key lets it apply once.
 */
const MAX_BUSY_RESENDS = 6;
/** Every send of an approver's PIN counts toward its limit of tries, so only a few. */
const MAX_PIN_RESENDS = 2;

/**
 * The empty state a screen starts with. Its zeros are not figures, and neither are the records
 * saved from the last visit, which know nothing of today. `loading` lasts until the first answer
 * for this branch; when that fails, the saved records are the best there is and are shown.
 */
const placeholders = new WeakSet<TransactionState>();
function placeholderState(tenantId: string) {
  const state = createEmptyTransactionState(tenantId);
  placeholders.add(state);
  return state;
}

/** The state in a server's answer: whole, or as changes to the copy the request named. */
type StateAnswer = {
  state?: TransactionState;
  changes?: TransactionStateChanges;
  revision?: number;
  view?: string;
};

/**
 * `records: "open"` is for screens that show only current work: it loads open and recent records
 * and the last numbers used, not the restaurant's history. Every other screen loads everything.
 */
export function useTransactionEngine({ records = "all" }: { records?: "open" | "all" } = {}) {
  const { activeTenantId, branch, branchId, role, currentUser, isAllBranches } = useAppContext();
  const [state, setState] = useState<TransactionState>(() => placeholderState(""));
  const stateRef = useRef(state);
  stateRef.current = state;
  const connection = usePosConnectivity();
  const [backendStatus, setBackendStatus] = useState<BackendStatus>("loading");
  const [firstAnswer, setFirstAnswer] = useState(false);
  const [persistenceMode, setPersistenceMode] = useState<PersistenceMode>("unknown");
  const [revision, setRevision] = useState(0);
  const revisionRef = useRef(0);
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [activeMutationCount, setActiveMutationCount] = useState(0);
  const [offlineReplayInProgress, setOfflineReplayInProgress] = useState(false);
  const [offlineStorageAvailable, setOfflineStorageAvailable] = useState(true);
  const deviceIdRef = useRef("development-pos");
  // Branch hub (docs/hybrid/phase-6/POS_HUB_ROUTING.md): which backend records this till's sales.
  const hub = hubClient();
  useSyncExternalStore(hub.subscribe, hub.version, () => 0);
  const hubScope = useMemo(
    () => ({ tenantId: activeTenantId, branchId, userId: currentUser.id }),
    [activeTenantId, branchId, currentUser.id],
  );
  const execution = hub.current(hubScope);
  const executionModeNow: ExecutionMode = execution?.mode ?? "CLOUD_ONLY";
  /** Resolves the mode; a failed check keeps today's cloud behaviour. */
  const resolveExecution = useCallback(
    async (force = false): Promise<HubExecution | null> =>
      hub.resolve(hubScope, { force }).catch(() => null),
    [hub, hubScope],
  );
  const scopeKey = `${activeTenantId}:${branchId}:${currentUser.id}:${currentUser.deviceId ?? "account"}`;
  const scopeRef = useRef(scopeKey);
  const [pendingPosCommand, setPendingPosCommand] = useState<PendingPosCommand | null>(null);
  const completedPosCommandRef = useRef<{ scope: string; key: string } | null>(null);
  useEffect(() => {
    try {
      setPendingPosCommand(readPendingPosCommand(scopeKey));
    } catch {
      setPendingPosCommand(null);
    }
  }, [scopeKey]);
  const hydrationScopeRef = useRef("");
  const sessionScopeRef = useRef("");
  // The cloud's last answer exactly as it gave it, apart from what is shown (which can include
  // offline work). The server sends only what changed since this copy.
  const heldRef = useRef<{ scope: string; held: HeldState } | null>(null);
  const serverScopeRef = useRef("");
  const modeRef = useRef<PersistenceMode>("unknown");
  const refreshInFlightRef = useRef<{
    scope: string;
    promise: Promise<{ state: TransactionState; revision: number } | undefined>;
  } | null>(null);
  const mutationInFlightRef = useRef(0);
  const refreshAfterMutationRef = useRef(false);
  const localMutationGenerationRef = useRef(0);
  const flushInFlightRef = useRef<Promise<void> | null>(null);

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
      "x-seramet-branch": branch,
    };
  }, [activeTenantId, branch, branchId, currentUser.id, currentUser.name, role]);

  const heldFor = useCallback(
    (scope: string) => (heldRef.current?.scope === scope ? heldRef.current.held : null),
    [],
  );
  /** Turns an answer into the whole state, and keeps it as the copy later changes build on. */
  const receiveState = useCallback(
    (scope: string, held: HeldState | null, answer: StateAnswer | undefined) => {
      const received = stateFromAnswer(answer, held);
      if (received && answer?.view && answer.revision !== undefined)
        heldRef.current = {
          scope,
          held: { state: received, revision: answer.revision, view: answer.view },
        };
      return received;
    },
    [],
  );

  const refreshPendingCount = useCallback(async () => {
    try {
      const pending = (await offlineStore.pending(activeTenantId, deviceIdRef.current)).filter(
        (command) => command.branchId === branchId && command.actorId === currentUser.id,
      );
      setPendingSyncCount(pending.length);
      setOfflineStorageAvailable(true);
    } catch {
      setOfflineStorageAvailable(false);
    }
  }, [activeTenantId, branchId, currentUser.id]);

  // Which backend the shown snapshot and revision came from. Revisions are per backend, so a
  // change of backend starts from that backend's snapshot instead of comparing numbers.
  const sourceRef = useRef<"CLOUD" | "LOCAL">("CLOUD");
  const switchSource = (source: "CLOUD" | "LOCAL") => {
    if (sourceRef.current === source) return;
    sourceRef.current = source;
    serverScopeRef.current = "";
    revisionRef.current = 0;
  };

  /** Reads the branch's working state from the hub (same shape as the cloud's). */
  const refreshFromHub = useCallback(
    async (routed: HubExecution, requestScope: string) => {
      switchSource("LOCAL");
      modeRef.current = "authoritative";
      setPersistenceMode("authoritative");
      if (routed.mode === "RECOVERY") {
        setBackendStatus("service-error");
        return undefined;
      }
      const known =
        serverScopeRef.current === requestScope ? `?knownRevision=${revisionRef.current}` : "";
      const body = await hub.request<{
        state?: TransactionState;
        revision?: number;
        unchanged?: boolean;
      }>(hubScope, "GET", `transactions${known}`, undefined, { timeoutMs: 12_000 });
      if (scopeRef.current !== requestScope) return undefined;
      tracePos(body.unchanged ? "SNAPSHOT_UNCHANGED" : "SNAPSHOT_READ", "hub", body.revision);
      if (body.unchanged && serverScopeRef.current === requestScope) {
        setBackendStatus((current) => (current === "conflict" ? current : "synced"));
        return { state: stateRef.current, revision: revisionRef.current };
      }
      if (!body.state)
        throw new HubRequestError(502, "NO_STATE", "The branch hub did not return the orders");
      if (mutationInFlightRef.current > 0) {
        refreshAfterMutationRef.current = true;
        return undefined;
      }
      const nextRevision = body.revision ?? 0;
      if (
        !mayApplyRemoteSnapshot({
          sameScope: scopeRef.current === requestScope,
          inFlightMutations: mutationInFlightRef.current,
          pendingLocalCommands: 0,
          nextRevision,
          currentRevision: serverScopeRef.current === requestScope ? revisionRef.current : 0,
        })
      )
        return undefined;
      if (nextRevision !== revisionRef.current || serverScopeRef.current !== requestScope) {
        setState(body.state);
        setRevision(nextRevision);
        revisionRef.current = nextRevision;
        serverScopeRef.current = requestScope;
      }
      setBackendStatus("synced");
      return { state: body.state, revision: nextRevision };
    },
    [hub, hubScope],
  );

  // Refresh is a silent read once the POS is online. An in-flight background
  // read must never overwrite a newer mutation or a different branch.
  const syncFromBackend = useCallback(async () => {
    const requestScope = scopeKey;
    if (refreshInFlightRef.current?.scope === requestScope) {
      return refreshInFlightRef.current.promise;
    }
    const refresh = async () => {
      setBackendStatus((current) =>
        current === "offline" ? "reconnecting" : current === "loading" ? "loading" : current,
      );
      try {
        const routed = await resolveExecution();
        if (scopeRef.current !== requestScope) return undefined;
        if (routed && routed.mode !== "CLOUD_ONLY")
          return await refreshFromHub(routed, requestScope);
        switchSource("CLOUD");
        let mode = modeRef.current;
        if (mode === "unknown") {
          if (!probedPersistenceMode) {
            const health = await fetch("/api/seramet/health");
            if (!health.ok) {
              throw Object.assign(new Error(`Server health failed: ${health.status}`), {
                httpStatus: health.status,
              });
            }
            const healthBody = (await health.json()) as { database?: string };
            if (healthBody.database !== "authoritative" && !import.meta.env.DEV)
              throw new Error("Authoritative persistence unavailable");
            probedPersistenceMode =
              healthBody.database === "authoritative" ? "authoritative" : "development";
          }
          mode = probedPersistenceMode;
          if (scopeRef.current !== requestScope) return undefined;
          modeRef.current = mode;
          setPersistenceMode(mode);
        }
        if (mode === "development") {
          const localState = TransactionEngine.load();
          if (scopeRef.current !== requestScope) return undefined;
          setState(localState);
          setRevision(0);
          revisionRef.current = 0;
          setBackendStatus("synced");
          await refreshPendingCount();
          return { state: localState, revision: 0 };
        }
        if (sessionScopeRef.current !== requestScope) {
          let validated = validatedSessions.get(requestScope);
          if (!validated) {
            const session = await authenticatedFetch("/api/seramet/auth/session", {
              headers,
              signal: AbortSignal.timeout(12_000),
            });
            if (!session.ok) {
              throw Object.assign(new Error(`Session validation failed: ${session.status}`), {
                httpStatus: session.status,
              });
            }
            const sessionBody = (await session.json()) as { actor?: { deviceId?: string } };
            const deviceId = sessionBody.actor?.deviceId;
            validated = deviceId ? { deviceId } : {};
            validatedSessions.set(requestScope, validated);
          }
          if (scopeRef.current !== requestScope) return undefined;
          if (validated.deviceId) deviceIdRef.current = validated.deviceId;
          sessionScopeRef.current = requestScope;
        }
        if (hydrationScopeRef.current !== requestScope) {
          hydrationScopeRef.current = requestScope;
          // Browsers with unavailable IndexedDB can still use the authoritative POS.
          const hydrationGeneration = localMutationGenerationRef.current;
          const cached = await readOptionalOfflineSnapshot(() =>
            offlineStore.readCachedState(activeTenantId, branchId, scopeKey),
          );
          if (
            cached &&
            scopeRef.current === requestScope &&
            localMutationGenerationRef.current === hydrationGeneration &&
            serverScopeRef.current !== requestScope
          ) {
            setState(cached.state);
            setRevision(cached.revision);
            revisionRef.current = cached.revision;
          }
        }
        const held = heldFor(requestScope);
        const response = await authenticatedFetch(
          `/api/seramet/transactions?branchId=${encodeURIComponent(branchId)}${serverScopeRef.current === requestScope ? `&knownRevision=${revisionRef.current}` : ""}${records === "open" ? "&records=open" : ""}`,
          {
            headers: { ...headers, [HOLDS_HEADER]: holdsHeader(held) },
            signal: AbortSignal.timeout(12_000),
          },
        );
        if (!response.ok) {
          throw Object.assign(new Error(`Transaction refresh failed: ${response.status}`), {
            httpStatus: response.status,
          });
        }
        const body = (await response.json()) as StateAnswer & { unchanged?: boolean };
        tracePos(
          body.unchanged ? "SNAPSHOT_UNCHANGED" : "SNAPSHOT_READ",
          posConnectivity.id,
          body.revision,
        );
        if (body.unchanged && serverScopeRef.current === requestScope) {
          if (scopeRef.current !== requestScope) return undefined;
          await refreshPendingCount();
          setBackendStatus((current) => (current === "conflict" ? current : "synced"));
          return { state: stateRef.current, revision: revisionRef.current };
        }
        const received = receiveState(requestScope, held, body);
        if (!received) throw new Error("Transaction refresh did not return state");
        if (scopeRef.current !== requestScope) return undefined;
        const nextRevision = body.revision ?? 0;
        // Never replace optimistic offline changes with a server snapshot before
        // all local commands for this branch have been acknowledged. Resolve the
        // queue before comparing revisions, since queued edits share the base revision.
        const unresolved =
          typeof indexedDB === "undefined"
            ? []
            : await offlineStore.pending(activeTenantId, deviceIdRef.current).catch(() => []);
        if (scopeRef.current !== requestScope) return undefined;
        if (mutationInFlightRef.current > 0) {
          refreshAfterMutationRef.current = true;
          return undefined;
        }
        const branchPending = unresolved.filter(
          (command) => command.branchId === branchId && command.actorId === currentUser.id,
        );
        if (branchPending.length > 0) {
          setPendingSyncCount(unresolved.length);
          setBackendStatus(
            branchPending.some((command) => command.syncStatus === "CONFLICT")
              ? "conflict"
              : "synced",
          );
          // Return readiness to the startup/reconnect caller so it can replay,
          // without replacing the locally edited snapshot in the UI.
          return { state: received, revision: nextRevision };
        }
        if (
          !mayApplyRemoteSnapshot({
            sameScope: scopeRef.current === requestScope,
            inFlightMutations: mutationInFlightRef.current,
            pendingLocalCommands: branchPending.length,
            nextRevision,
            currentRevision: revisionRef.current,
          })
        ) {
          return undefined;
        }
        if (nextRevision !== revisionRef.current || serverScopeRef.current !== requestScope) {
          setState(received);
          setRevision(nextRevision);
          revisionRef.current = nextRevision;
          serverScopeRef.current = requestScope;
          void offlineStore
            .cacheState(activeTenantId, branchId, received, nextRevision, scopeKey)
            .catch(() => undefined);
        }
        setBackendStatus("synced");
        await refreshPendingCount();
        return { state: received, revision: nextRevision };
      } catch (error) {
        if (scopeRef.current !== requestScope) return undefined;
        if (
          error instanceof HubSignInRequiredError ||
          error instanceof HubUnavailableError ||
          error instanceof HubRequestError
        ) {
          // The hub, not the cloud, answered (or failed to): cloud connectivity is not involved.
          if (error instanceof HubUnavailableError) void resolveExecution(true);
          setBackendStatus(
            error instanceof HubSignInRequiredError
              ? "loading"
              : error instanceof HubUnavailableError
                ? "service-error"
                : "error",
          );
          return undefined;
        }
        const httpStatus = (error as { httpStatus?: number }).httpStatus;
        if (httpStatus === 401 || httpStatus === 403) {
          validatedSessions.delete(requestScope);
          sessionScopeRef.current = "";
        }
        // HTTP rejections are NOT an internet outage and must not enable
        // offline mutations or overwrite a valid working state with stale cache.
        posConnectivity.failure(httpStatus, !navigator.onLine);
        void posConnectivity.requestVerification();
        setBackendStatus(
          httpStatus === 409
            ? "conflict"
            : httpStatus !== undefined && httpStatus >= 500
              ? "service-error"
              : "error",
        );
        return undefined;
      }
    };
    const promise = refresh();
    refreshInFlightRef.current = { scope: requestScope, promise };
    try {
      return await promise;
    } finally {
      if (refreshInFlightRef.current?.promise === promise) {
        refreshInFlightRef.current = null;
      }
    }
  }, [
    activeTenantId,
    branchId,
    headers,
    refreshPendingCount,
    scopeKey,
    currentUser.id,
    resolveExecution,
    refreshFromHub,
    heldFor,
    receiveState,
    records,
  ]);

  const flushOfflineCommands = useCallback(async () => {
    if (flushInFlightRef.current) return flushInFlightRef.current;
    let replayStarted = false;
    const run = async () => {
      const requestScope = scopeKey;
      if (posConnectivity.getSnapshot().state !== "ONLINE") return;
      // Commands this browser queued for the cloud are only ever replayed to the cloud. While the
      // branch sells through its hub the cloud refuses them, so they wait (and block hub sales).
      if ((hub.current(hubScope)?.mode ?? "CLOUD_ONLY") !== "CLOUD_ONLY") return;
      const replayable = await readOptionalOfflineSnapshot(() =>
        offlineStore.replayable(activeTenantId, deviceIdRef.current),
      );
      if (!replayable) {
        setOfflineStorageAvailable(false);
        return;
      }
      const commands = replayable
        .filter((command) => command.branchId === branchId && command.actorId === currentUser.id)
        .slice(0, 50);
      if (!commands.length) return;
      if (scopeRef.current !== requestScope) return;
      tracePos("REPLAY_START", posConnectivity.id, commands.length);
      replayStarted = true;
      setOfflineReplayInProgress(true);
      for (const command of commands) {
        await offlineStore.updateCommand({ ...command, syncStatus: "SYNCING" });
      }
      const response = await authenticatedFetch("/api/seramet/offline/sync", {
        method: "POST",
        headers,
        body: JSON.stringify({ commands }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        // Keep original identities unresolved for idempotent replay.
        if ([401, 403].includes(response.status))
          for (const command of commands)
            await offlineStore.updateCommand({
              ...command,
              syncStatus: "FAILED",
              error: "AUTHORIZATION_REJECTED",
            });
        throw Object.assign(new Error("Offline synchronization unavailable"), {
          httpStatus: response.status,
        });
      }
      const result = (await response.json()) as {
        commands?: Array<{ id: string; status: string; code?: string }>;
      };
      let conflicts = false;
      let failures = false;
      for (const command of commands) {
        const server = result.commands?.find((item) => item.id === command.id);
        const syncStatus = acknowledgedSyncStatus(server?.status);
        conflicts ||= syncStatus === "CONFLICT";
        failures ||= syncStatus === "FAILED";
        await offlineStore.updateCommand({
          ...command,
          syncStatus,
          ...(server?.code ? { error: server.code } : {}),
          ...(!server ? { error: "MISSING_SERVER_ACKNOWLEDGEMENT" } : {}),
        });
      }
      await refreshPendingCount();
      if (scopeRef.current !== requestScope) return;
      if (conflicts || failures) {
        setBackendStatus(conflicts ? "conflict" : "error");
        return;
      }
      await syncFromBackend();
    };
    const promise = serializeOfflineReplay(scopeKey, run);
    flushInFlightRef.current = promise;
    try {
      await promise;
    } finally {
      if (replayStarted) tracePos("REPLAY_END", posConnectivity.id);
      setOfflineReplayInProgress(false);
      if (flushInFlightRef.current === promise) flushInFlightRef.current = null;
    }
  }, [
    activeTenantId,
    branchId,
    currentUser.id,
    headers,
    refreshPendingCount,
    syncFromBackend,
    scopeKey,
    hub,
    hubScope,
  ]);

  useEffect(() => {
    // Switching branches must invalidate all branch-filtered snapshots.
    scopeRef.current = scopeKey;
    hydrationScopeRef.current = "";
    sessionScopeRef.current = "";
    serverScopeRef.current = "";
    modeRef.current = "unknown";
    revisionRef.current = 0;
    setRevision(0);
    setState(placeholderState(activeTenantId));
    setPersistenceMode("unknown");
    setBackendStatus("loading");
    setFirstAnswer(false);
    const requestScope = scopeKey;
    void syncFromBackend().then((snapshot) => {
      if (scopeRef.current === requestScope) setFirstAnswer(true);
      if (snapshot && navigator.onLine && scopeRef.current === requestScope) {
        void flushOfflineCommands().catch(() => setBackendStatus("error"));
      }
    });
  }, [activeTenantId, flushOfflineCommands, scopeKey, syncFromBackend]);

  useEffect(() => {
    const coordinator = createTransactionRefreshCoordinator({
      refresh: syncFromBackend,
      now: Date.now,
      schedule: (run, delay) => window.setTimeout(run, delay),
      cancel: (timer) => window.clearTimeout(timer),
    });
    const refresh = () => {
      if (document.visibilityState !== "hidden") coordinator.request();
    };
    // Skip live events that can't move the snapshot (background jobs, revisions we hold).
    const live = (event: Event) => {
      if (changesTransactions((event as CustomEvent).detail, revisionRef.current)) refresh();
    };
    // No per-event full reload: one bounded, trailing refresh per event burst.
    window.addEventListener("seramet:realtime", live);
    window.addEventListener("seramet:refresh", refresh);
    return () => {
      coordinator.stop();
      window.removeEventListener("seramet:realtime", live);
      window.removeEventListener("seramet:refresh", refresh);
    };
  }, [syncFromBackend]);

  // A change of backend (the branch moved to its hub, the hub stopped answering, authority went
  // back to the cloud) is read at once from the backend that now records sales.
  const previousModeRef = useRef<ExecutionMode | null>(null);
  useEffect(() => {
    const previous = previousModeRef.current;
    previousModeRef.current = executionModeNow;
    if (previous !== null && previous !== executionModeNow) void syncFromBackend();
  }, [executionModeNow, syncFromBackend]);

  // Through the hub: one shared stream and timer set per hub scope (see followHub).
  useEffect(() => {
    if (!isHubMode(executionModeNow) || typeof window === "undefined") return;
    return followHub(hub, hubScope);
  }, [executionModeNow, hub, hubScope]);

  useEffect(() => {
    const verified = () => {
      if (posConnectivity.getSnapshot().state !== "ONLINE") return;
      void syncFromBackend().then((snapshot) => {
        if (snapshot) void flushOfflineCommands().catch(() => setBackendStatus("error"));
      });
    };
    return posConnectivity.subscribe(verified);
  }, [flushOfflineCommands, syncFromBackend]);

  const localActor = useMemo(
    () => ({
      id: currentUser.id,
      name: currentUser.name,
      tenantId: activeTenantId,
      roleIds: [],
      permissions: [],
      assignedBranchIds: [branchId],
      assignedBranches: [{ id: branchId, name: branch }],
      branchScope: { type: "BRANCH" as const, branchId },
      branchId,
      role,
      branch,
      deviceId: deviceIdRef.current,
    }),
    [activeTenantId, branch, branchId, currentUser.id, currentUser.name, role],
  );

  const createOfflineCommand = useCallback(
    async (
      action: OfflineAllowedCommand,
      payload: unknown,
      idempotencyKey: string,
      localEffects?: OfflineCommand["localEffects"],
      expectedRevision?: number,
    ): Promise<OfflineCommand> => {
      const id = crypto.randomUUID();
      return {
        id,
        tenantId: activeTenantId,
        branchId,
        deviceId: deviceIdRef.current,
        actorId: currentUser.id,
        commandType: action,
        payload,
        createdAt: new Date().toISOString(),
        clientSequence: await offlineStore.nextSequence(deviceIdRef.current),
        idempotencyKey,
        syncStatus: "PENDING",
        correlationId: crypto.randomUUID(),
        expectedRevision: expectedRevision ?? revisionRef.current,
        ...(localEffects ? { localEffects } : {}),
      };
    },
    [activeTenantId, branchId, currentUser.id],
  );

  const mutate = useCallback(
    async (
      action: string,
      payload: unknown,
      optimistic?: (current: TransactionState) => TransactionState,
      localEffects?: OfflineCommand["localEffects"],
      expectedRevision?: number,
    ) => {
      const tracked =
        persistenceMode !== "development" && recoverablePosActions.has(action)
          ? await preparePosCommand(
              scopeKey,
              action,
              payload,
              expectedRevision ?? revisionRef.current,
            )
          : undefined;
      if (tracked) {
        payload = tracked.payload;
        setPendingPosCommand(tracked.pending);
      }
      let idempotencyKey = tracked?.pending.key ?? `command:${crypto.randomUUID()}`;
      const finishTracked = () => {
        if (!tracked) return;
        try {
          clearPendingPosCommand(scopeKey, tracked.pending.key);
          if (scopeRef.current === scopeKey) setPendingPosCommand(null);
        } catch {
          /* Keep the recovery marker if storage denies removal. */
        }
      };
      const markTrackedCompleted = () => {
        if (tracked) completedPosCommandRef.current = { scope: scopeKey, key: tracked.pending.key };
      };
      const mutationScope = scopeKey;
      localMutationGenerationRef.current += 1;
      const applyOptimistic = () => {
        const next = optimistic
          ? optimistic(state)
          : applyServerMutation(state, action, payload, localActor);
        setState(next);
        void offlineStore
          .cacheState(activeTenantId, branchId, next, revision, scopeKey)
          .catch(() => undefined);
        return next;
      };
      if (persistenceMode === "development") {
        if (action === "closeCashDrawer") {
          const next = applyServerMutation(state, action, payload, localActor);
          await persistDevelopmentSnapshot(next, headers);
          TransactionEngine.save(next);
          setState(next);
          return { state: next, revision };
        }
        const next = applyOptimistic();
        TransactionEngine.save(next);
        await persistDevelopmentSnapshot(next, headers);
        return { state: next, revision };
      }
      const routed = await resolveExecution();
      if (routed && routed.mode !== "CLOUD_ONLY") {
        // The branch sells through its hub: never the cloud, never this browser's offline queue.
        const heldForCloud =
          routed.mode === "RECOVERY" || !locallyEligible(action)
            ? 0
            : (
                await offlineStore.pending(activeTenantId, deviceIdRef.current).catch(() => [])
              ).filter((command) => command.branchId === branchId).length;
        const refusal = hubSendRefusal({
          mode: routed.mode,
          action,
          resumedTarget: tracked?.resumed ? pendingCommandTarget(tracked.pending) : null,
          heldForCloud,
          ...(routed.message ? { recoveryMessage: routed.message } : {}),
        });
        if (refusal) {
          // Nothing was sent: a fresh recovery reference is released, a resumed one is kept.
          if (!tracked?.resumed) finishTracked();
          throw new UserFacingError(refusal);
        }
        if (tracked) setPendingPosCommandTarget(scopeKey, tracked.pending.key, "LOCAL");
        // An identical command whose earlier send got no answer goes again under the same key.
        if (!tracked)
          idempotencyKey =
            (await unconfirmedHubCommandKey(scopeKey, action, payload)) ?? idempotencyKey;
        const requestScope = scopeKey;
        mutationInFlightRef.current += 1;
        setActiveMutationCount((count) => count + 1);
        type HubResult = {
          state: TransactionState;
          revision?: number;
          orderId?: string;
          duplicate?: boolean;
        };
        const send = (revisionToCheck: number) =>
          hub.request<HubResult>(hubScope, "POST", "transactions/mutate", {
            action,
            payload,
            idempotencyKey,
            expectedRevision: revisionToCheck,
          });
        try {
          let body: HubResult | undefined;
          let sendOn = tracked?.pending.revision ?? expectedRevision ?? revisionRef.current;
          for (let resends = 0; !body; resends += 1) {
            try {
              body = await send(sendOn);
            } catch (error) {
              // Same rule as the cloud: while only the revision moved and nothing this command
              // names changed, send it again on the new revision with the same key.
              if (
                resends >= MAX_BUSY_RESENDS ||
                !(error instanceof HubRequestError) ||
                error.httpStatus !== 409 ||
                error.code !== "CONFLICT" ||
                expectedRevision !== undefined ||
                closingMutationActions.has(action)
              )
                throw error;
              const latest = await hub.request<{ state?: TransactionState; revision?: number }>(
                hubScope,
                "GET",
                "transactions",
              );
              if (
                !latest.state ||
                latest.revision === undefined ||
                scopeRef.current !== requestScope ||
                !commandTargetsUnchanged(state, latest.state, payload)
              ) {
                if (latest.state && scopeRef.current === requestScope) {
                  setState(latest.state);
                  setRevision(latest.revision ?? revisionRef.current);
                  revisionRef.current = latest.revision ?? revisionRef.current;
                  setBackendStatus("conflict");
                }
                throw error;
              }
              setState(latest.state);
              setRevision(latest.revision);
              revisionRef.current = latest.revision;
              if (tracked)
                updatePendingPosCommandRevision(scopeKey, tracked.pending.key, latest.revision);
              sendOn = latest.revision;
            }
          }
          if (!body.state || (tracked && !body.orderId))
            throw new UserFacingError(
              "The order outcome could not be confirmed. Check the previous order before retrying.",
            );
          markTrackedCompleted();
          if (!tracked) void forgetUnconfirmedHubCommand(requestScope, action, payload);
          if (scopeRef.current !== requestScope) return body;
          setState(body.state);
          const nextRevision = body.revision ?? revisionRef.current + 1;
          setRevision(nextRevision);
          revisionRef.current = nextRevision;
          serverScopeRef.current = requestScope;
          setBackendStatus("synced");
          return body;
        } catch (error) {
          if (error instanceof HubSignInRequiredError) {
            // The hub refused the session before running anything: nothing was recorded.
            if (tracked && !tracked.resumed) finishTracked();
            throw new UserFacingError(
              "Sign in to the branch hub with your PIN, then send this again.",
            );
          }
          if (error instanceof HubRequestError) {
            // The hub answered, so the command's outcome is known: no key to keep.
            if (!tracked) void forgetUnconfirmedHubCommand(requestScope, action, payload);
            if (
              tracked &&
              !tracked.resumed &&
              [400, 403, 404, 405, 409, 413, 415, 422].includes(error.httpStatus)
            )
              finishTracked();
            throw Object.assign(new UserFacingError(error.message), {
              httpStatus: error.httpStatus,
              code: error.code,
            });
          }
          // No answer from the hub: the outcome is unknown. Keep the recovery reference; a retry
          // goes back to the hub with the same key and the hub records it at most once.
          if (!tracked)
            await rememberUnconfirmedHubCommand(requestScope, action, payload, idempotencyKey);
          void resolveExecution(true);
          if (scopeRef.current === requestScope) setBackendStatus("service-error");
          if (tracked)
            throw new UserFacingError(
              `Order outcome unconfirmed. Check previous order before retrying. Reference: ${tracked.pending.key}`,
            );
          throw error instanceof HubUnavailableError ? new UserFacingError(error.message) : error;
        } finally {
          mutationInFlightRef.current -= 1;
          setActiveMutationCount((count) => Math.max(0, count - 1));
          if (mutationInFlightRef.current === 0 && refreshAfterMutationRef.current) {
            refreshAfterMutationRef.current = false;
            queueMicrotask(() => void syncFromBackend());
          }
        }
      }
      if (tracked?.resumed && pendingCommandTarget(tracked.pending) === "LOCAL")
        throw new UserFacingError(
          "The previous order was sent to the branch hub and is not confirmed. Check it on the hub before retrying.",
        );
      if (tracked) setPendingPosCommandTarget(scopeKey, tracked.pending.key, "CLOUD");
      if (!navigator.onLine || posConnectivity.getSnapshot().state === "OFFLINE") {
        if (tracked?.resumed)
          throw new UserFacingError(
            "Reconnect and check the previous order before sending another offline command.",
          );
        try {
          if (!offlineAllowedCommands.has(action as OfflineAllowedCommand)) {
            // Shown as is: the command name stays in the console, not on screen.
            throw new UserFacingError("You're offline. Reconnect, then try again.");
          }
          if (
            !currentUser.deviceId ||
            Date.now() - posConnectivity.getSnapshot().verifiedAt > 5 * 60_000
          )
            throw new UserFacingError(
              "No internet, and offline sales aren't on for this till. Reconnect, then try again.",
            );
          const command = await createOfflineCommand(
            action as OfflineAllowedCommand,
            payload,
            idempotencyKey,
            localEffects,
            expectedRevision,
          );
          await offlineStore.enqueue(command);
        } catch (error) {
          finishTracked(); // No network send was attempted and local enqueue did not acknowledge.
          throw error;
        }
        markTrackedCompleted();
        const nextState = applyOptimistic();
        setBackendStatus("offline");
        await refreshPendingCount();
        return { state: nextState, revision, offline: true as const };
      }
      // A normal online save does not mean connectivity is lost or offline replay is running.
      // The separate activity counter drives the unobtrusive "Saving" badge in POS.
      mutationInFlightRef.current += 1;
      setActiveMutationCount((count) => count + 1);
      let receivedServerResponse = false;
      let serverConflict = false;
      const requestScope = scopeKey;
      try {
        let held = heldFor(requestScope);
        const send = (revisionToCheck: number) => {
          held = heldFor(requestScope);
          return authenticatedFetch("/api/seramet/transactions/mutate", {
            method: "POST",
            headers: {
              ...headers,
              [HOLDS_HEADER]: holdsHeader(held),
              "Idempotency-Key": idempotencyKey,
              "x-correlation-id": idempotencyKey,
              "x-seramet-branch-scope": isAllBranches ? "ALL" : "BRANCH",
            },
            body: JSON.stringify({
              action,
              payload,
              idempotencyKey,
              expectedRevision: revisionToCheck,
            }),
            signal: AbortSignal.timeout(20_000),
          });
        };
        let response = await send(
          tracked?.pending.revision ?? expectedRevision ?? revisionRef.current,
        );
        receivedServerResponse = true;
        // Revisions are restaurant-wide, so any change elsewhere (another table, the kitchen,
        // another till) refuses this command. While nothing it names changed, send it
        // again on the new revision, with the same idempotency key so it can only apply once.
        // A busy restaurant can move on again before the next send, so one is not enough.
        // Not for a caller that pinned its own revision, nor for closing.
        for (
          let resends = 0;
          resends < MAX_BUSY_RESENDS &&
          response.status === 409 &&
          expectedRevision === undefined &&
          !closingMutationActions.has(action);
          resends += 1
        ) {
          const refused = (await response
            .clone()
            .json()
            .catch(() => ({}))) as {
            code?: string;
            current?: StateAnswer;
          };
          // Only a specific revision rejection permits advancing an uncertain command.
          // Keep the original payload and key. A duplicate-key error must never be rebased.
          const latest = refused.current;
          const latestState = receiveState(requestScope, held, latest);
          if (
            !latest ||
            !latestState ||
            latest.revision === undefined ||
            (tracked?.resumed &&
              !(
                refused.code === "CONFLICT" &&
                Number.isSafeInteger(latest.revision) &&
                latest.revision > tracked.pending.revision
              )) ||
            scopeRef.current !== requestScope ||
            !commandTargetsUnchanged(state, latestState, payload)
          )
            break;
          setState(latestState);
          setRevision(latest.revision);
          revisionRef.current = latest.revision;
          if (tracked)
            updatePendingPosCommandRevision(scopeKey, tracked.pending.key, latest.revision);
          response = await send(latest.revision);
        }
        if (closingMutationActions.has(action) && scopeRef.current !== mutationScope) {
          const result = (await response.json()) as StateAnswer & { message?: string };
          if (!response.ok) throw new Error(result.message ?? "Closing was not acknowledged");
          const closed = stateFromAnswer(result, held);
          if (!closed) throw new Error("Closing was not acknowledged");
          return { ...result, state: closed };
        }
        if (!response.ok) {
          const failure = (await response.json().catch(() => ({}))) as {
            code?: string;
            message?: string;
            correlationId?: string;
            current?: StateAnswer;
          };
          // The branch's hub holds authority now: drop the cached cloud-only answer so the
          // till's next send routes to the hub. This send is not retried.
          if (failure.code === "HYBRID_WRITER_FENCED") void resolveExecution(true);
          const currentState = receiveState(requestScope, held, failure.current);
          if (response.status === 409 && currentState && failure.current) {
            serverConflict = true;
            const currentRevision = failure.current.revision ?? revisionRef.current;
            if (scopeRef.current !== requestScope)
              throw new Error("Branch changed while command was processing");
            setState(currentState);
            setRevision(currentRevision);
            revisionRef.current = currentRevision;
            setBackendStatus("conflict");
          }
          if (
            tracked &&
            !tracked.resumed &&
            [400, 401, 403, 404, 405, 409, 422].includes(response.status)
          )
            finishTracked();
          throw Object.assign(
            new Error(
              failure.message ?? `Transaction command failed with status ${response.status}`,
            ),
            { httpStatus: response.status, correlationId: failure.correlationId },
          );
        }
        const answer = (await response.json()) as StateAnswer & {
          orderId?: string;
          followupPending?: boolean;
        };
        const saved = receiveState(requestScope, held, answer);
        if (!saved || (tracked && !answer.orderId))
          throw new UserFacingError(
            "The order outcome could not be confirmed. Check the previous order before retrying.",
          );
        const body = { ...answer, state: saved };
        markTrackedCompleted();
        if (scopeRef.current !== requestScope) return body;
        setState(body.state);
        const nextRevision = body.revision ?? revisionRef.current + 1;
        setRevision(nextRevision);
        revisionRef.current = nextRevision;
        // IndexedDB cache failures must never misreport a committed server save as failed.
        void offlineStore
          .cacheState(activeTenantId, branchId, body.state, nextRevision, scopeKey)
          .catch(() => undefined);
        setBackendStatus("synced");
        return body;
      } catch (error) {
        if (closingMutationActions.has(action) && scopeRef.current !== mutationScope) throw error;
        if (
          !receivedServerResponse &&
          !tracked?.resumed &&
          offlineAllowedCommands.has(action as OfflineAllowedCommand) &&
          scopeRef.current === requestScope &&
          currentUser.deviceId &&
          Date.now() - posConnectivity.getSnapshot().verifiedAt <= 5 * 60_000
        ) {
          const command = await createOfflineCommand(
            action as OfflineAllowedCommand,
            payload,
            idempotencyKey,
            localEffects,
            expectedRevision,
          );
          await offlineStore.enqueue(command);
          markTrackedCompleted();
          const nextState = applyOptimistic();
          posConnectivity.failure(undefined, !navigator.onLine);
          void posConnectivity.requestVerification();
          await refreshPendingCount();
          return { state: nextState, revision, offline: true as const };
        }
        if (!serverConflict && scopeRef.current === requestScope) {
          const status = (error as { httpStatus?: number }).httpStatus;
          if (status === undefined) {
            setBackendStatus("error");
            posConnectivity.failure(undefined, !navigator.onLine);
          } else if (status >= 500) {
            // A server actually responded. This is not proof of a broken internet connection.
            setBackendStatus("service-error");
          }
          if (status === undefined || status >= 500 || status === 401 || status === 403)
            void posConnectivity.requestVerification();
        }
        if (tracked) {
          let unresolved = true;
          try {
            unresolved = readPendingPosCommand(scopeKey)?.key === tracked.pending.key;
          } catch {
            /* Fail closed. */
          }
          if (unresolved)
            throw new UserFacingError(
              `Order outcome unconfirmed. Check previous order before retrying. Reference: ${tracked.pending.key}`,
            );
        }
        throw error;
      } finally {
        mutationInFlightRef.current -= 1;
        setActiveMutationCount((count) => Math.max(0, count - 1));
        if (mutationInFlightRef.current === 0 && refreshAfterMutationRef.current) {
          refreshAfterMutationRef.current = false;
          queueMicrotask(() => void syncFromBackend());
        }
      }
    },
    [
      activeTenantId,
      branchId,
      createOfflineCommand,
      headers,
      localActor,
      persistenceMode,
      refreshPendingCount,
      revision,
      state,
      scopeKey,
      currentUser.deviceId,
      isAllBranches,
      syncFromBackend,
      hub,
      hubScope,
      resolveExecution,
      heldFor,
      receiveState,
    ],
  );

  const apply = useCallback(
    (updater: (current: TransactionState) => TransactionState) => {
      if (persistenceMode === "authoritative") {
        setBackendStatus("error");
        throw new Error("Authoritative deployments require a typed server mutation");
      }
      setState((current) => {
        const next = updater(current);
        TransactionEngine.save(next);
        setBackendStatus("syncing");
        void persistDevelopmentSnapshot(next, headers)
          .then(() => setBackendStatus("synced"))
          .catch(() => setBackendStatus("error"));
        return next;
      });
    },
    [headers, persistenceMode],
  );

  const reset = useCallback(() => {
    if (persistenceMode === "authoritative") {
      throw new Error("Authoritative data cannot be reset from the browser");
    }
    const next = TransactionEngine.reset();
    setState(next);
    void persistDevelopmentSnapshot(next, headers);
  }, [headers, persistenceMode]);

  const checkPendingPosCommand = async () => {
    const pending = readPendingPosCommand(scopeKey);
    if (!pending) return { outcome: "UNCONFIRMED" as const };
    if (pendingCommandTarget(pending) === "LOCAL") {
      // Checked where it was sent: the branch hub's own record of the command.
      try {
        const result = await hub.request<{
          outcome: "COMMITTED" | "UNCONFIRMED";
          orderId?: string;
        }>(
          hubScope,
          "GET",
          `transactions?commandKey=${encodeURIComponent(pending.key)}`,
          undefined,
          {
            timeoutMs: 12_000,
          },
        );
        return {
          outcome: result.outcome,
          ...(result.orderId ? { orderId: result.orderId } : {}),
          key: pending.key,
        };
      } catch {
        throw new UserFacingError(
          "The previous order status is unavailable from the branch hub. Do not create a replacement order.",
        );
      }
    }
    const response = await authenticatedFetch(
      `/api/seramet/transactions?branchId=${encodeURIComponent(branchId)}&commandKey=${encodeURIComponent(pending.key)}`,
      {
        headers: { ...headers, "x-seramet-branch-scope": "BRANCH" },
        signal: AbortSignal.timeout(12_000),
      },
    );
    if (!response.ok)
      throw new UserFacingError(
        "The previous order status is unavailable. Do not create a replacement order.",
      );
    const result = (await response.json()) as {
      outcome: "COMMITTED" | "UNCONFIRMED";
      orderId?: string;
    };
    return { ...result, key: pending.key };
  };

  const acknowledgePendingPosCommand = async (key: string) => {
    // Recheck server evidence, not a caller-supplied assertion.
    const result = await checkPendingPosCommand();
    if (!("key" in result) || result.key !== key || result.outcome !== "COMMITTED")
      throw new UserFacingError("The previous order is still unconfirmed.");
    completedPosCommandRef.current = { scope: scopeKey, key };
    return result;
  };

  const completePendingPosCommand = () => {
    const completed = completedPosCommandRef.current;
    if (!completed || completed.scope !== scopeKey) return;
    try {
      clearPendingPosCommand(scopeKey, completed.key);
      completedPosCommandRef.current = null;
      setPendingPosCommand(null);
    } catch {
      /* Retain the recovery reference rather than risk a duplicate. */
    }
  };

  /**
   * A supervisor approves or rejects a cashier's pay-out on this till with their own code and
   * PIN. Cloud tills only: through a branch hub the supervisor approves from Payment Control
   * on their own sign-in (docs/KNOWN_ISSUES.md KI-401-HUB-SUPERVISOR-PIN).
   */
  const decidePayoutWithSupervisorPin = useCallback(
    async (input: {
      requestId: string;
      decision: "APPROVE" | "REJECT";
      reason?: string;
      identifier: string;
      pin: string;
    }) => {
      if (executionModeNow !== "CLOUD_ONLY")
        throw new UserFacingError(
          "On this till, someone who can approve pay-outs does it from Payment Control, signed in as themselves.",
        );
      const requestScope = scopeKey;
      let held = heldFor(requestScope);
      const send = (expectedRevision: number) => {
        held = heldFor(requestScope);
        return authenticatedFetch("/api/seramet/transactions/mutate", {
          method: "POST",
          headers: { ...headers, [HOLDS_HEADER]: holdsHeader(held) },
          body: JSON.stringify({
            action: "decideDrawerPayout",
            payload: {
              requestId: input.requestId,
              decision: input.decision,
              ...(input.reason ? { reason: input.reason } : {}),
            },
            idempotencyKey: `command:${crypto.randomUUID()}`,
            expectedRevision,
            approver: { identifier: input.identifier, pin: input.pin },
          }),
          signal: AbortSignal.timeout(20_000),
        });
      };
      let response = await send(revisionRef.current);
      type Answer = StateAnswer & { message?: string; current?: { revision?: number } };
      let body = (await response.json().catch(() => ({}))) as Answer;
      // Another till changed something meanwhile: the request is checked again on the new revision.
      for (
        let resends = 0;
        resends < MAX_PIN_RESENDS &&
        response.status === 409 &&
        typeof body.current?.revision === "number";
        resends += 1
      ) {
        response = await send(body.current.revision);
        body = (await response.json().catch(() => ({}))) as Answer;
      }
      const decided = response.ok ? receiveState(requestScope, held, body) : undefined;
      if (!decided) {
        throw new UserFacingError(
          response.status === 401
            ? "Approver code or PIN is incorrect."
            : response.status === 429
              ? "Too many tries. Wait a few minutes, or approve from Payment Control."
              : response.status === 403
                ? "That person can't approve pay-outs."
                : (body.message ?? "The approval didn't save. Try again."),
        );
      }
      // The till moved to another branch or business meanwhile: never install this scope's state there.
      if (scopeRef.current !== requestScope)
        throw new UserFacingError(
          "The decision was saved, but this till has switched branch since.",
        );
      setState(decided);
      if (typeof body.revision === "number") {
        setRevision(body.revision);
        revisionRef.current = body.revision;
      }
      return decided;
    },
    [executionModeNow, headers, scopeKey, heldFor, receiveState],
  );

  return {
    state,
    loading: (!firstAnswer || (placeholders.has(state) && "failed")) as Loading,
    revision,
    completePendingPosCommand,
    pendingPosCommand,
    checkPendingPosCommand,
    acknowledgePendingPosCommand,
    apply,
    mutate,
    decidePayoutWithSupervisorPin,
    reset,
    executionMode: executionModeNow,
    hubRole: execution?.role ?? null,
    backendStatus: (backendStatus === "conflict"
      ? "conflict"
      : // Through the hub, the cloud's reachability does not decide whether this till can sell.
        executionModeNow !== "CLOUD_ONLY"
        ? backendStatus
        : connection.state === "OFFLINE"
          ? "offline"
          : connection.state === "RECONNECTING"
            ? "reconnecting"
            : connection.state === "DEGRADED"
              ? backendStatus === "service-error"
                ? "service-error"
                : "error"
              : backendStatus) as BackendStatus,
    persistenceMode,
    pendingSyncCount,
    activeMutationCount,
    offlineReplayInProgress,
    offlineStorageAvailable,
    syncFromBackend,
    flushOfflineCommands,
  };
}

async function persistDevelopmentSnapshot(
  state: TransactionState,
  headers: Record<string, string>,
) {
  const idempotencyKey = `snapshot:${crypto.randomUUID()}`;
  const response = await fetch("/api/seramet/transactions", {
    method: "PUT",
    headers: { ...headers, "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({ state, idempotencyKey }),
  });
  if (!response.ok)
    throw new Error(`Development transaction persistence failed: ${response.status}`);
}
