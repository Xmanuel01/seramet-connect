/**
 * Hybrid execution routing (docs/hybrid/phase-3/FRONTEND_ROUTING.md).
 *
 * Decides, for each request the POS makes, which backend runs it: the cloud API or the local
 * runtime on this till. The same screens and the same request contracts are used in every mode
 * (the local API mirrors `/api/seramet/transactions/mutate`), so no workflow is implemented
 * twice. The rules that keep money safe:
 *
 * - Authority decides, not connectivity. While the till holds local authority every eligible
 *   command goes to the local runtime, even when the cloud is reachable; while it does not, every
 *   command goes to the cloud, even when the cloud is down (the command then fails visibly).
 *   Nothing ever switches silently from one to the other.
 * - A command whose cloud outcome is uncertain is retried only against the cloud, with the same
 *   key, until its outcome is known. It is never re-created locally.
 * - Failures are classified (no internet, cloud unavailable, business refusal, local runtime
 *   down, ...) so a refused command is never mistaken for a lost connection.
 *
 * Pure functions: the caller supplies probes and state, so the rules are unit-tested.
 */
export type ExecutionMode =
  /** Today's behaviour: everything goes to the cloud. */
  | "CLOUD_ONLY"
  /** Local runtime available and authoritative, cloud reachable. */
  | "HYBRID_CONNECTED"
  /** Local runtime authoritative, cloud unreachable: the till keeps trading locally. */
  | "HYBRID_DISCONNECTED"
  /** Local runtime authoritative but not answering, or its database failed: stop and recover. */
  | "RECOVERY";

export type AuthorityMode = "SHADOW" | "LOCAL_AUTHORITY" | "SUSPENDED";

export type ConnectivitySnapshot = {
  /** Browser reports a network connection (navigator.onLine). */
  internet: boolean;
  cloudApi: "AVAILABLE" | "UNAVAILABLE" | "UNKNOWN";
  localRuntime: "AVAILABLE" | "UNAVAILABLE" | "NOT_INSTALLED";
  localDatabase: "OK" | "FAILED" | "UNKNOWN";
  localAuthority: AuthorityMode | null;
  /** External payment providers are reachable only through the cloud. */
  paymentProviders: "AVAILABLE" | "UNAVAILABLE";
  printers: "AVAILABLE" | "DEGRADED" | "UNKNOWN";
  sync: "CURRENT" | "BEHIND" | "FAILING" | "NOT_CONFIGURED";
  /** The cloud's hybrid status says local execution is an effective (released) capability. */
  localExecutionReleased: boolean;
};

export function executionMode(snapshot: ConnectivitySnapshot): ExecutionMode {
  if (!snapshot.localExecutionReleased || snapshot.localRuntime === "NOT_INSTALLED")
    return "CLOUD_ONLY";
  if (snapshot.localAuthority !== "LOCAL_AUTHORITY") return "CLOUD_ONLY";
  if (snapshot.localRuntime === "UNAVAILABLE" || snapshot.localDatabase === "FAILED")
    return "RECOVERY";
  return snapshot.internet && snapshot.cloudApi === "AVAILABLE"
    ? "HYBRID_CONNECTED"
    : "HYBRID_DISCONNECTED";
}

/** Requests the local runtime serves, and its path for each. */
const localPaths: ReadonlyArray<[method: string, cloud: string, local: string]> = [
  ["POST", "/api/seramet/transactions/mutate", "/local/v1/transactions/mutate"],
  ["GET", "/api/seramet/transactions", "/local/v1/transactions"],
  ["GET", "/api/seramet/menu/catalog", "/local/v1/menu"],
];

/** Commands the local runtime accepts (mirrors src/local-runtime/local-command-policy.ts). */
export type RouteDecision =
  | { target: "CLOUD"; url: string }
  | { target: "LOCAL"; url: string }
  | {
      target: "REFUSE";
      code: "CLOUD_REQUIRED_UNDER_LOCAL_AUTHORITY" | "LOCAL_RUNTIME_RECOVERY";
      message: string;
    };

export function routeRequest(input: {
  mode: ExecutionMode;
  method: string;
  /** Path and query of the cloud request, e.g. /api/seramet/transactions?branchId=x. */
  cloudPath: string;
  localBaseUrl: string;
  /** For mutations: whether the local runtime accepts the action. */
  locallyEligible?: boolean;
}): RouteDecision {
  if (input.mode === "CLOUD_ONLY") return { target: "CLOUD", url: input.cloudPath };
  if (input.mode === "RECOVERY")
    return {
      target: "REFUSE",
      code: "LOCAL_RUNTIME_RECOVERY",
      message: "The till's local service is not answering. Restart it before taking more orders.",
    };
  const [path, query = ""] = input.cloudPath.split("?");
  const local = localPaths.find(([method, cloud]) => method === input.method && cloud === path);
  if (local && (input.method !== "POST" || input.locallyEligible))
    return {
      target: "LOCAL",
      url: `${input.localBaseUrl.replace(/\/$/, "")}${local[2]}${query ? `?${query}` : ""}`,
    };
  // Everything the local runtime does not run would race its records if sent to the cloud for
  // this branch now; reads that the cloud alone holds (reports, settings) may still go there.
  if (input.method !== "GET")
    return {
      target: "REFUSE",
      code: "CLOUD_REQUIRED_UNDER_LOCAL_AUTHORITY",
      message: "This step is not available while the till is trading locally.",
    };
  return { target: "CLOUD", url: input.cloudPath };
}

export type PendingCommand = {
  idempotencyKey: string;
  /** Where the first attempt was sent. */
  target: "CLOUD" | "LOCAL";
  /** CONFIRMED and REJECTED are final; UNCERTAIN means the reply was lost. */
  outcome: "PENDING" | "CONFIRMED" | "REJECTED" | "UNCERTAIN";
};

/**
 * A retried command goes back where it was first sent, with the same key, so that backend's
 * idempotency record answers it. An uncertain cloud command is never re-created locally.
 */
export function retryTarget(command: PendingCommand): "CLOUD" | "LOCAL" | null {
  if (command.outcome === "CONFIRMED" || command.outcome === "REJECTED") return null;
  return command.target;
}

export type FailureKind =
  | "INTERNET_UNAVAILABLE"
  | "CLOUD_UNAVAILABLE"
  | "LOCAL_RUNTIME_UNAVAILABLE"
  | "BUSINESS_REFUSAL"
  | "AUTHENTICATION"
  | "CONFLICT"
  | "UNKNOWN";

/** Classifies one failed request. A business refusal is never treated as a connectivity loss. */
export function classifyFailure(input: {
  target: "CLOUD" | "LOCAL";
  /** Thrown by fetch (network) rather than an HTTP response. */
  networkError?: boolean;
  status?: number;
  online?: boolean;
}): FailureKind {
  if (input.networkError) {
    if (input.target === "LOCAL") return "LOCAL_RUNTIME_UNAVAILABLE";
    return input.online === false ? "INTERNET_UNAVAILABLE" : "CLOUD_UNAVAILABLE";
  }
  const status = input.status ?? 0;
  if (status === 401 || status === 403) return "AUTHENTICATION";
  if (status === 409) return "CONFLICT";
  if (status === 429 || status === 502 || status === 503 || status === 504)
    return input.target === "CLOUD" ? "CLOUD_UNAVAILABLE" : "LOCAL_RUNTIME_UNAVAILABLE";
  if (status >= 400 && status < 500) return "BUSINESS_REFUSAL";
  return "UNKNOWN";
}
