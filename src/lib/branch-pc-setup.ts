/**
 * Connects the Windows app on this computer to a branch (docs/hybrid/phase-6/ONBOARDING.md), using
 * the same management and loopback routes as the manual steps. The installation credential goes
 * straight from the cloud's answer to the app and is never stored in the browser. Connecting only
 * makes a copy that follows the cloud: it never gives the PC the branch's sales.
 */
import { DEFAULT_HUB_ENDPOINT } from "@/lib/hybrid-hub-client";
import { windowsRuntimeVersion } from "@/lib/windows-runtime-download";

const PROTOCOL_VERSION = 1;
const SYNC = "/api/seramet/hybrid/sync/v1/devices";
const ROLLOUT = "/api/seramet/platform/hybrid/rollout";

export type SetupStep = { step: string; status: string; detail: string };
export type LocalApp =
  | { state: "MISSING" }
  | { state: "TERMINAL" }
  | { state: "OTHER_BRANCH" }
  | { state: "READY" | "STARTED" | "NOT_CONNECTED"; steps: SetupStep[]; complete: boolean };
export type ConnectedPc = {
  id: string;
  hardwareDeviceId: string;
  status: string;
  lastSeenAt: string | null;
};
export type BranchPcStatus = {
  allowed: boolean;
  /** This person may switch the branch on themselves (platform administrators only). */
  canAllow: boolean;
  /** The installation made from this browser, when it is still connected; null if removed. */
  thisPcId: string | null | undefined;
  pcs: ConnectedPc[];
};

export class BranchPcError extends Error {
  override name = "BranchPcError";
  constructor(
    message: string,
    readonly code = "",
    readonly status = 0,
  ) {
    super(message);
  }
}

type Body = Record<string, unknown>;
type Rollout = {
  enabled: boolean;
  policy: {
    revision: number;
    rules: { capability: string; branchId?: string; deviceId?: string; enabled: boolean }[];
  };
};

export type BranchPcDependencies = {
  scope: { tenantId: string; branchId: string };
  cloudFetch: (path: string, init?: RequestInit) => Promise<Response>;
  localFetch: typeof fetch;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  endpoint?: string;
};

async function read(response: Response): Promise<Body> {
  const body = (await response.json().catch(() => ({}))) as Body;
  if (!response.ok)
    throw new BranchPcError(
      String(body["message"] ?? body["error"] ?? `The request failed (${response.status}).`),
      String(body["code"] ?? ""),
      response.status,
    );
  return body;
}

export function createBranchPcSetup(deps: BranchPcDependencies) {
  const { tenantId, branchId } = deps.scope;
  const endpoint = deps.endpoint ?? DEFAULT_HUB_ENDPOINT;
  const memoryKey = `seramet.branch-pc.v1:${tenantId}:${branchId}`;

  const cloud = async (path: string, method = "GET", body?: unknown) =>
    read(
      await deps.cloudFetch(path, {
        method,
        headers: {
          "content-type": "application/json",
          "x-seramet-tenant-id": tenantId,
          "x-seramet-branch-id": branchId,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const local = async (path: string, body?: unknown, timeoutMs = 5_000, token?: string) => {
    let response: Response;
    try {
      response = await deps.localFetch(`${endpoint}/local/v1/${path}`, {
        ...(body === undefined
          ? {}
          : {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(token ? { authorization: `Bearer ${token}` } : {}),
              },
              body: JSON.stringify(body),
            }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new BranchPcError(
        "The Seramet app on this computer stopped answering. Check it is running, then try again.",
        "APP_UNAVAILABLE",
      );
    }
    return read(response);
  };

  /** Ids only, so a retry after a lost answer continues the same registration. */
  const remembered = (): { hardwareDeviceId?: string; registrationKey?: string } => {
    try {
      return JSON.parse(deps.storage?.getItem(memoryKey) ?? "{}") ?? {};
    } catch {
      return {};
    }
  };
  const remember = (value: { hardwareDeviceId: string; registrationKey: string }) => {
    try {
      deps.storage?.setItem(memoryKey, JSON.stringify(value));
    } catch {
      // A private window may refuse storage; only the retry shortcut is lost.
    }
  };

  async function localApp(): Promise<LocalApp> {
    let health: Body;
    try {
      health = await local("health");
    } catch (error) {
      if (error instanceof BranchPcError && error.code === "APP_UNAVAILABLE")
        return { state: "MISSING" };
      throw error;
    }
    if (health["service"] !== "seramet-local-runtime") return { state: "TERMINAL" };
    let scope: { tenantId?: string; branchId?: string } | null;
    let onboarding: { steps: SetupStep[]; eligibleForActivation: boolean };
    try {
      const body = await local("installation/onboarding");
      onboarding = body["onboarding"] as typeof onboarding;
      scope = (body["scope"] ?? null) as typeof scope;
    } catch (error) {
      // An extra till passes requests to the main PC, which refuses set-up from elsewhere.
      if (error instanceof BranchPcError && error.code === "HUB_ONLY") return { state: "TERMINAL" };
      throw error;
    }
    const installation = health["installation"];
    if (
      installation !== "NOT_ENROLLED" &&
      (scope?.tenantId !== tenantId || scope?.branchId !== branchId)
    )
      return { state: "OTHER_BRANCH" };
    return {
      state:
        installation === "READY"
          ? "READY"
          : installation === "NOT_ENROLLED"
            ? "NOT_CONNECTED"
            : "STARTED",
      steps: onboarding.steps,
      complete: onboarding.eligibleForActivation,
    };
  }

  const hybridStatus = async () => {
    const body = (await cloud("/api/seramet/hybrid/status")) as {
      scope?: { branchId?: string; deviceId?: string };
      capabilities?: { capability: string; effective: boolean }[];
    };
    if (body.scope?.branchId !== branchId)
      throw new BranchPcError("Switch to the branch you want to connect, then try again.");
    return body;
  };
  const syncAllowed = (body: Awaited<ReturnType<typeof hybridStatus>>) =>
    body.capabilities?.some((row) => row.capability === "cloud-sync" && row.effective) === true;
  const rolloutPath = `${ROLLOUT}?tenantId=${encodeURIComponent(tenantId)}`;

  async function status(): Promise<BranchPcStatus> {
    const [hybrid, listed] = await Promise.all([hybridStatus(), cloud(SYNC)]);
    const allowed = syncAllowed(hybrid);
    let canAllow = false;
    if (!allowed)
      try {
        await cloud(rolloutPath);
        canAllow = true;
      } catch (error) {
        if (!(error instanceof BranchPcError) || error.status !== 403) throw error;
      }
    const pcs = (listed["devices"] as (ConnectedPc & { branchId: string })[]).filter(
      (row) => row.branchId === branchId && row.status === "ACTIVE",
    );
    const mine = remembered().hardwareDeviceId;
    return {
      allowed,
      canAllow,
      pcs,
      thisPcId: mine ? (pcs.find((row) => row.hardwareDeviceId === mine)?.id ?? null) : undefined,
    };
  }

  /** Adds the copy-only capability for this branch and keeps every other rule as it is. */
  async function allow() {
    const rollout = (await cloud(rolloutPath)) as unknown as Rollout;
    const others = rollout.policy.rules.filter(
      (rule) => !(rule.capability === "cloud-sync" && rule.branchId === branchId && !rule.deviceId),
    );
    if (!rollout.enabled && others.some((rule) => rule.enabled))
      throw new BranchPcError(
        "Offline features are switched off for this restaurant with other settings saved. Review those first; nothing was changed.",
      );
    await cloud(rolloutPath, "PUT", {
      expectedRevision: rollout.policy.revision,
      enabled: true,
      rules: [...others, { capability: "cloud-sync", branchId, enabled: true }],
      reason: "Connect a branch PC from the Windows app screen",
    });
    if (!syncAllowed(await hybridStatus()))
      throw new BranchPcError("Another setting still blocks this branch from connecting a PC.");
  }

  async function register(pcName: string) {
    const saved = remembered();
    let hardwareDeviceId = saved.hardwareDeviceId ?? (await hybridStatus()).scope?.deviceId;
    if (!hardwareDeviceId) {
      const created = (await cloud("/api/seramet/devices/register", "POST", {
        branchId,
        deviceType: "POS_TERMINAL",
        name: pcName,
      })) as { device: { id: string } };
      hardwareDeviceId = created.device.id;
      await cloud(
        `/api/seramet/devices/${encodeURIComponent(hardwareDeviceId)}/activate`,
        "POST",
        {},
      );
    }
    const enrol = async (registrationKey: string) => {
      remember({ hardwareDeviceId, registrationKey });
      return cloud(SYNC, "POST", {
        hardwareDeviceId,
        registrationKey,
        protocolVersion: PROTOCOL_VERSION,
        appVersion: windowsRuntimeVersion,
      });
    };
    try {
      return await enrol(saved.registrationKey ?? crypto.randomUUID());
    } catch (error) {
      if (!(error instanceof BranchPcError)) throw error;
      // The earlier connection was used or removed: its key is spent, so start a new one.
      if (error.code === "REGISTRATION_KEY_REUSED") return enrol(crypto.randomUUID());
      // The remembered computer was removed from Seramet: register it again next time.
      if (error.code === "DEVICE_NOT_TRUSTED") deps.storage?.removeItem(memoryKey);
      throw error;
    }
  }

  /** Connects if needed, then runs every remaining set-up step. Safe to run again. */
  async function connect(pcName: string): Promise<LocalApp> {
    const before = await localApp();
    if (before.state !== "NOT_CONNECTED" && before.state !== "STARTED") return before;
    if (before.state === "NOT_CONNECTED") {
      const registered = await register(pcName);
      await local("installation/enroll", { credential: registered["credential"], replace: true });
    }
    // The first copy of a busy branch can take many minutes.
    await local("installation/onboard", {}, 30 * 60_000);
    return localApp();
  }

  /** Repeats the checks once the copy exists; the app then wants a manager's PIN. */
  async function recheck(userId: string, pin: string): Promise<LocalApp> {
    const signedIn = await local("auth/pin", { userId, pin }, 15_000);
    const token = String(signedIn["token"]);
    try {
      await local("installation/onboard", {}, 30 * 60_000, token);
    } finally {
      await local("auth/sign-out", {}, 5_000, token).catch(() => undefined);
    }
    return localApp();
  }

  const disconnect = async (id: string) => {
    await cloud(`${SYNC}/${encodeURIComponent(id)}/revoke`, "POST", {
      reason: "Disconnected from the Windows app screen",
    });
  };

  return { localApp, status, allow, connect, recheck, disconnect };
}
export type BranchPcSetup = ReturnType<typeof createBranchPcSetup>;
