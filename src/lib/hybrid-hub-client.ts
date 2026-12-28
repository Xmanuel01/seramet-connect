/**
 * The till's connection to the branch hub (docs/hybrid/phase-6/POS_HUB_ROUTING.md).
 *
 * Decides, from evidence, whether this browser sells through the branch hub or through the
 * cloud, and carries the requests it sends to the hub. The rules themselves live in
 * `hybrid-execution-router.ts`; this module gathers their inputs:
 *
 * 1. The cloud's hybrid status for the signed-in branch and device. Unless it says local selling
 *    (`offline-sales`) is effective here, the till is CLOUD_ONLY and this module never contacts
 *    the loopback address at all, so cloud-only tills see no local-network permission prompt
 *    and no change. The answer is remembered per restaurant and branch, so a till that loses the
 *    internet keeps the last answer instead of guessing.
 * 2. The local service on this computer (`127.0.0.1:47821`): the hub itself, or an enrolled
 *    terminal that relays to the hub. Its health says whether it holds LOCAL_AUTHORITY. The last
 *    authority it reported is remembered too, so a hub that stops answering puts the till in
 *    RECOVERY (refuse, say so) rather than silently back on the cloud.
 *
 * The hub signs people in with their Seramet PIN (`auth/pin`, same PIN as the cloud). Its session
 * token is kept for this tab only (sessionStorage), per restaurant, branch and person.
 *
 * Every dependency is injected so the rules are tested against a real hub in node.
 */
import {
  executionMode,
  type AuthorityMode,
  type ConnectivitySnapshot,
  type ExecutionMode,
} from "@/lib/hybrid-execution-router";
import { localCommandPolicies } from "@/local-runtime/local-command-policy";

/** Default address of the Seramet branch service (technical constant of the runtime). */
export const DEFAULT_HUB_ENDPOINT = "http://127.0.0.1:47821";
/** The rollout capability that lets a branch's tills sell through its hub. */
export const LOCAL_SALES_CAPABILITY = "offline-sales";
const API = "/local/v1/";

export type HubScope = { tenantId: string; branchId: string; userId: string };
export type HubRole = "HUB" | "TERMINAL";

export type HubExecution = {
  mode: ExecutionMode;
  role: HubRole | null;
  /** The cloud says (or last said) local selling is effective for this branch and device. */
  released: boolean;
  cloud: "AVAILABLE" | "UNAVAILABLE" | "UNKNOWN";
  hub: "AVAILABLE" | "UNAVAILABLE" | "NOT_INSTALLED";
  authority: AuthorityMode | null;
  /** Why the till cannot sell right now (RECOVERY), in words for the cashier. */
  message?: string;
  checkedAt: number;
};

type KeyValueStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type HubClientDependencies = {
  /** Plain fetch for the loopback service. */
  fetch: typeof fetch;
  /** Authenticated fetch for the cloud (same session the POS already uses). */
  cloudFetch: (path: string, init?: RequestInit) => Promise<Response>;
  /** Survives the tab (released flag, last authority seen). */
  storage: KeyValueStore | null;
  /** This tab only (hub session tokens). */
  sessionStorage: KeyValueStore | null;
  online: () => boolean;
  now: () => number;
  endpoint?: string;
  /** How long a hub mode answer is reused before asking again in the background. */
  ttlMs?: number;
  /** How long a cloud-only answer is reused before asking again in the background. */
  cloudOnlyTtlMs?: number;
  probeTimeoutMs?: number;
};

export class HubSignInRequiredError extends Error {
  override name = "HubSignInRequiredError";
  constructor() {
    super("Sign in to the branch hub with your PIN to keep selling.");
  }
}

/** The hub (or the terminal relaying to it) did not answer. */
export class HubUnavailableError extends Error {
  override name = "HubUnavailableError";
  constructor(message = "The branch hub is not answering. Check the hub computer, then retry.") {
    super(message);
  }
}

/** A request the hub answered with a refusal (business rule, conflict, permission). */
export class HubRequestError extends Error {
  override name = "HubRequestError";
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const scopeKeyOf = (scope: HubScope) =>
  `${scope.tenantId}:${scope.branchId}:${scope.userId}`;
const branchKeyOf = (scope: HubScope) => `${scope.tenantId}:${scope.branchId}`;
const releaseKey = (scope: HubScope) => `seramet.hybrid.release.v1:${branchKeyOf(scope)}`;
const hubSeenKey = (scope: HubScope) => `seramet.hybrid.hub-seen.v1:${branchKeyOf(scope)}`;
const sessionKey = (scope: HubScope) => `seramet.hybrid.hub-session.v1:${scopeKeyOf(scope)}`;

/** Commands the hub runs (mirrors the hub's own policy, which still decides). */
export function locallyEligible(action: string) {
  return Object.prototype.hasOwnProperty.call(localCommandPolicies, action);
}

export const isHubMode = (mode: ExecutionMode) =>
  mode === "HYBRID_CONNECTED" || mode === "HYBRID_DISCONNECTED";

/**
 * Whether a command may be sent to the hub now, and if not, what to tell the cashier. Pure, so
 * the rules that keep a sale from being recorded twice are tested on their own:
 *
 * - an unconfirmed order first sent to the cloud is checked there, never re-sent to the hub;
 * - in RECOVERY nothing is sent;
 * - a command the hub does not run is refused, not sent to the cloud (the cloud is fenced);
 * - commands this browser queued offline for the cloud must be resolved first, or the same sale
 *   could later reach the cloud after being rung up again on the hub.
 */
export function hubSendRefusal(input: {
  mode: ExecutionMode;
  action: string;
  resumedTarget: "CLOUD" | "LOCAL" | null;
  heldForCloud: number;
  recoveryMessage?: string;
}): string | null {
  if (input.mode === "CLOUD_ONLY") return null;
  if (input.resumedTarget === "CLOUD")
    return "The previous order was sent to the online system and is not confirmed. Check it there before selling through the branch hub.";
  if (input.mode === "RECOVERY")
    return (
      input.recoveryMessage ??
      "The branch hub is not answering. Check it before taking more orders."
    );
  if (!locallyEligible(input.action))
    return "This step needs the online system. It isn't available while the branch sells through its hub.";
  if (input.heldForCloud > 0)
    return `This till still holds ${input.heldForCloud} unsent offline command${input.heldForCloud === 1 ? "" : "s"} for the online system. A manager must resolve them before this till sells through the branch hub.`;
  return null;
}

type StoreState = {
  execution: Map<string, HubExecution>;
  signInRequired: Set<string>;
  version: number;
};

export function createHubClient(deps: HubClientDependencies) {
  const endpoint = (deps.endpoint ?? DEFAULT_HUB_ENDPOINT).replace(/\/+$/, "");
  const ttl = deps.ttlMs ?? 10_000;
  const cloudOnlyTtl = deps.cloudOnlyTtlMs ?? 5 * 60_000;
  const probeTimeout = deps.probeTimeoutMs ?? 2_500;
  const state: StoreState = { execution: new Map(), signInRequired: new Set(), version: 0 };
  const listeners = new Set<() => void>();
  const inFlight = new Map<string, Promise<HubExecution>>();

  const changed = () => {
    state.version += 1;
    for (const listener of listeners) listener();
  };

  const read = <T>(store: KeyValueStore | null, key: string): T | null => {
    try {
      const raw = store?.getItem(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  };
  const write = (store: KeyValueStore | null, key: string, value: unknown) => {
    try {
      if (value === null) store?.removeItem(key);
      else store?.setItem(key, JSON.stringify(value));
    } catch {
      /* Storage refused: the next check asks again. */
    }
  };

  const timeout = (ms: number) => AbortSignal.timeout(ms);

  /** Cloud status: is local selling effective for this branch and device? */
  async function cloudRelease(scope: HubScope): Promise<{
    released: boolean;
    cloud: HubExecution["cloud"];
  }> {
    const cached = read<{ released: boolean }>(deps.storage, releaseKey(scope));
    if (!deps.online())
      return { released: cached?.released === true, cloud: "UNAVAILABLE" as const };
    let response: Response;
    try {
      response = await deps.cloudFetch("/api/seramet/hybrid/status", {
        signal: timeout(probeTimeout * 2),
      });
    } catch {
      return { released: cached?.released === true, cloud: "UNAVAILABLE" };
    }
    if (response.status >= 500 || response.status === 429)
      return { released: cached?.released === true, cloud: "UNAVAILABLE" };
    if (!response.ok) {
      // The cloud answered and refused (no branch, older server): not released.
      write(deps.storage, releaseKey(scope), { released: false, at: deps.now() });
      return { released: false, cloud: "AVAILABLE" };
    }
    const body = (await response.json().catch(() => ({}))) as {
      scope?: { tenantId?: string; branchId?: string };
      capabilities?: Array<{ capability?: string; effective?: boolean }>;
    };
    const released =
      body.scope?.tenantId === scope.tenantId &&
      body.scope?.branchId === scope.branchId &&
      (body.capabilities ?? []).some(
        (entry) => entry.capability === LOCAL_SALES_CAPABILITY && entry.effective === true,
      );
    write(deps.storage, releaseKey(scope), { released, at: deps.now() });
    if (!released) write(deps.storage, hubSeenKey(scope), null);
    return { released, cloud: "AVAILABLE" };
  }

  async function loopback(path: string, init: RequestInit = {}, ms = probeTimeout) {
    return deps.fetch(`${endpoint}${API}${path}`, {
      ...init,
      cache: "no-store",
      signal: init.signal ?? timeout(ms),
    });
  }

  /** What the local service says about itself. Never throws. */
  async function probeHub(scope: HubScope): Promise<{
    role: HubRole | null;
    hub: HubExecution["hub"];
    authority: AuthorityMode | null;
  }> {
    const seen = read<{ authority: AuthorityMode; role: HubRole }>(deps.storage, hubSeenKey(scope));
    // A service that held authority and stops answering is a recovery, not a cloud till.
    const unavailable = () =>
      seen
        ? { role: seen.role, hub: "UNAVAILABLE" as const, authority: seen.authority }
        : { role: null, hub: "NOT_INSTALLED" as const, authority: null };
    let role: HubRole = "HUB";
    try {
      const status = await loopback("terminal/status");
      if (status.ok) {
        const body = (await status.json().catch(() => ({}))) as { state?: string };
        role = "TERMINAL";
        if (body.state === "NOT_PAIRED")
          return { role: null, hub: "NOT_INSTALLED", authority: null };
        if (body.state === "REVOKED" || body.state === "IDENTITY_MISMATCH") return unavailable();
      } else if (status.status !== 404) return unavailable();
    } catch {
      return unavailable();
    }
    try {
      const health = await loopback("health");
      if (!health.ok) return unavailable();
      const body = (await health.json().catch(() => ({}))) as {
        installation?: string;
        authority?: AuthorityMode;
        database?: string;
      };
      if (body.installation !== "READY") return { role, hub: "NOT_INSTALLED", authority: null };
      const authority = body.authority ?? null;
      write(
        deps.storage,
        hubSeenKey(scope),
        authority === "LOCAL_AUTHORITY" ? { authority, role, at: deps.now() } : null,
      );
      return { role, hub: body.database === "OK" ? "AVAILABLE" : "UNAVAILABLE", authority };
    } catch {
      return unavailable();
    }
  }

  async function resolveNow(scope: HubScope): Promise<HubExecution> {
    const { released, cloud } = await cloudRelease(scope);
    const base = { released, cloud, checkedAt: deps.now() };
    if (!released)
      return { ...base, mode: "CLOUD_ONLY", role: null, hub: "NOT_INSTALLED", authority: null };
    const local = await probeHub(scope);
    const snapshot: ConnectivitySnapshot = {
      internet: deps.online(),
      cloudApi: cloud,
      localRuntime: local.hub,
      localDatabase: local.hub === "AVAILABLE" ? "OK" : "UNKNOWN",
      localAuthority: local.authority,
      paymentProviders: cloud === "AVAILABLE" ? "AVAILABLE" : "UNAVAILABLE",
      printers: "UNKNOWN",
      sync: "NOT_CONFIGURED",
      localExecutionReleased: released,
    };
    const mode = executionMode(snapshot);
    return {
      ...base,
      mode,
      role: local.role,
      hub: local.hub,
      authority: local.authority,
      ...(mode === "RECOVERY"
        ? {
            message:
              local.role === "TERMINAL"
                ? "This till cannot reach the branch hub. Check the hub computer and the network, then retry."
                : "The branch hub service on this computer is not answering. Restart it before taking more orders.",
          }
        : {}),
    };
  }

  /**
   * The mode for this scope. A fresh answer is reused; a stale one is returned at once and checked
   * again in the background, so a cloud-only till never waits for this check on a sale. Only the
   * first check of a branch whose last known answer was "released" (or that has none) waits.
   * Cloud-only answers stay fresh for `cloudOnlyTtlMs`, hub answers for `ttlMs`.
   */
  async function resolve(scope: HubScope, options: { force?: boolean } = {}) {
    const key = scopeKeyOf(scope);
    let current = state.execution.get(key);
    if (!current && !options.force) {
      const cached = read<{ released: boolean }>(deps.storage, releaseKey(scope));
      if (cached && cached.released === false) {
        current = {
          mode: "CLOUD_ONLY",
          role: null,
          released: false,
          cloud: "UNKNOWN",
          hub: "NOT_INSTALLED",
          authority: null,
          checkedAt: 0,
        };
        state.execution.set(key, current);
      }
    }
    if (!options.force && current) {
      const fresh =
        deps.now() - current.checkedAt < (current.mode === "CLOUD_ONLY" ? cloudOnlyTtl : ttl);
      if (!fresh && !inFlight.has(key)) void refresh(scope, key).catch(() => undefined);
      return current;
    }
    // A check already under way may have asked before whatever prompted this one.
    const running = options.force ? inFlight.get(key) : undefined;
    if (running) await running.catch(() => undefined);
    return refresh(scope, key);
  }

  function refresh(scope: HubScope, key: string) {
    const running = inFlight.get(key);
    if (running) return running;
    const promise = resolveNow(scope)
      .then((execution) => {
        const previous = state.execution.get(key);
        state.execution.set(key, execution);
        if (
          !previous ||
          previous.mode !== execution.mode ||
          previous.role !== execution.role ||
          previous.message !== execution.message
        )
          changed();
        return execution;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
  }

  function token(scope: HubScope) {
    const saved = read<{ token: string; expiresAt?: string }>(
      deps.sessionStorage,
      sessionKey(scope),
    );
    if (!saved?.token) return null;
    if (saved.expiresAt && Date.parse(saved.expiresAt) <= deps.now()) {
      write(deps.sessionStorage, sessionKey(scope), null);
      return null;
    }
    return saved.token;
  }

  function requireSignIn(scope: HubScope) {
    write(deps.sessionStorage, sessionKey(scope), null);
    const key = scopeKeyOf(scope);
    if (!state.signInRequired.has(key)) {
      state.signInRequired.add(key);
      changed();
    }
  }

  async function signIn(scope: HubScope, pin: string) {
    let response: Response;
    try {
      response = await loopback(
        "auth/pin",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ userId: scope.userId, pin }),
        },
        10_000,
      );
    } catch {
      throw new HubUnavailableError();
    }
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok)
      throw new HubRequestError(
        response.status,
        String(body["code"] ?? "SIGN_IN_FAILED"),
        response.status === 401
          ? "That PIN was not accepted by the branch hub."
          : String(body["message"] ?? "The branch hub refused the sign-in."),
        body,
      );
    write(deps.sessionStorage, sessionKey(scope), {
      token: String(body["token"] ?? ""),
      ...(typeof body["expiresAt"] === "string" ? { expiresAt: body["expiresAt"] } : {}),
    });
    if (state.signInRequired.delete(scopeKeyOf(scope))) changed();
    return { ok: true as const };
  }

  async function signOut(scope: HubScope) {
    const current = token(scope);
    write(deps.sessionStorage, sessionKey(scope), null);
    if (!current) return;
    await loopback("auth/sign-out", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${current}` },
      body: "{}",
    }).catch(() => undefined);
  }

  /**
   * One request to the hub with this person's hub session. Throws HubSignInRequiredError when
   * there is no session (or the hub ended it), HubUnavailableError when nothing answered, and
   * HubRequestError for any refusal, so a refusal is never mistaken for a lost connection.
   */
  async function request<T = Record<string, unknown>>(
    scope: HubScope,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const current = token(scope);
    if (!current) {
      requireSignIn(scope);
      throw new HubSignInRequiredError();
    }
    let response: Response;
    try {
      response = await loopback(
        path,
        {
          method,
          headers: {
            authorization: `Bearer ${current}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          ...(options.signal ? { signal: options.signal } : {}),
        },
        options.timeoutMs ?? 20_000,
      );
    } catch {
      throw new HubUnavailableError();
    }
    const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status === 401) {
      requireSignIn(scope);
      throw new HubSignInRequiredError();
    }
    if (!response.ok) {
      const code = String(parsed["code"] ?? "REQUEST_REFUSED");
      if (
        code === "HUB_UNREACHABLE" ||
        response.status === 502 ||
        (response.status === 503 && parsed["retryable"] === true)
      )
        throw new HubUnavailableError(
          typeof parsed["message"] === "string"
            ? `${parsed["message"]}. Check the hub computer, then retry.`
            : undefined,
        );
      throw new HubRequestError(
        response.status,
        code,
        String(parsed["message"] ?? `The branch hub refused the request (${response.status})`),
        parsed,
      );
    }
    return parsed as T;
  }

  /**
   * Follows the hub's change notifications (`GET events`, server-sent events read through fetch
   * because EventSource cannot send the session). Calls `onCommitted` for each commit on any till
   * of the branch. Resolves when the stream ends; the caller decides when to listen again.
   */
  async function follow(scope: HubScope, onCommitted: () => void, signal: AbortSignal) {
    const current = token(scope);
    if (!current) return;
    const response = await deps.fetch(`${endpoint}${API}events`, {
      headers: { authorization: `Bearer ${current}`, accept: "text/event-stream" },
      cache: "no-store",
      signal,
    });
    if (response.status === 401) {
      requireSignIn(scope);
      return;
    }
    if (!response.ok || !response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = chunk
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("");
        try {
          const event = JSON.parse(data) as { type?: string };
          if (event.type === "committed") onCommitted();
        } catch {
          /* Ignore a malformed notification; the next refresh reads the state anyway. */
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  }

  return {
    endpoint,
    resolve,
    current: (scope: HubScope) => state.execution.get(scopeKeyOf(scope)) ?? null,
    token,
    signIn,
    signOut,
    request,
    follow,
    requireSignIn,
    signInRequired: (scope: HubScope) => state.signInRequired.has(scopeKeyOf(scope)),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => state.version,
    /** Forget everything held for this scope (sign-out of the POS). */
    forget(scope: HubScope) {
      state.execution.delete(scopeKeyOf(scope));
      write(deps.sessionStorage, sessionKey(scope), null);
      if (state.signInRequired.delete(scopeKeyOf(scope))) changed();
    },
  };
}

export type HubClient = ReturnType<typeof createHubClient>;
