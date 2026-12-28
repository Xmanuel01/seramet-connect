import { permissions } from "@/platform/permissions";
import { clearOfflineBoot } from "@/lib/pos-offline-shell";
import { clearSavedOperationalMenus } from "@/hooks/operational-menu-cache";
import { clearPosDrafts } from "@/lib/pos-draft";
export type AuthRestaurant = {
  tenantId: string;
  slug: string;
  name: string;
  onboardingStatus?: "IN_PROGRESS" | "COMPLETED";
};

export type AuthStatus = {
  ok: true;
  authenticated: boolean;
  identity?: { email: string | null; phone: string | null; displayName?: string | null };
  restaurants: AuthRestaurant[];
};

export type DeviceStartup = {
  ok: true;
  state: "UNREGISTERED" | "ACTIVATION_PENDING" | "ACTIVE" | "LOCKED" | "REVOKED" | "RETIRED";
  device?: { id: string; name: string; tenantName: string; branchId: string; branchName: string };
  policy?: { pinLength: 4 | 6; allowEmployeeTiles: boolean; inactivityLockMinutes: number };
  employees?: Array<{ employeeCode: string; displayName: string }>;
};

export async function deviceStartup(signal?: AbortSignal): Promise<DeviceStartup> {
  const request = new AbortController();
  const cancel = () => request.abort(signal?.reason);
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(
    () => request.abort(new DOMException("Device check timed out", "TimeoutError")),
    10_000,
  );
  try {
    const response = await fetch("/api/seramet/public/device/startup", {
      credentials: "same-origin",
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: request.signal,
    });
    if (!response.ok) throw new Error("Device status is temporarily unavailable");
    return (await response.json()) as DeviceStartup;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
}

export async function employeePinLogin(identifier: string, pin: string) {
  const response = await fetch("/api/seramet/public/employee/login", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identifier, pin }),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    message?: string;
    nextPath?: string;
    mustChangePin?: boolean;
    pinLength?: 4 | 6;
    anyDevice?: boolean;
    employee?: { tenantId?: string };
  };
  if (!response.ok) throw new Error(payload.message ?? "Employee identifier or PIN is incorrect");
  return payload;
}

export async function authStatus(): Promise<AuthStatus> {
  const response = await fetch("/api/seramet/public/auth/status", {
    credentials: "same-origin",
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error("Authentication service is unavailable");
  return response.json() as Promise<AuthStatus>;
}

export async function authMutation(
  action:
    | "login"
    | "signup"
    | "logout"
    | "refresh"
    | "change-password"
    | "forgot-password"
    | "reset-password",
  body?: unknown,
) {
  const response = await fetch(`/api/seramet/public/auth/${action}`, {
    method: "POST",
    credentials: "same-origin",
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    message?: string;
    authenticated?: boolean;
    verificationRequired?: boolean;
    signedOutElsewhere?: boolean;
  };
  if (!response.ok) throw new Error(payload.message ?? "The request could not be completed");
  return payload;
}

/** How the person in this browser signed in: an account with a password, or a staff PIN. */
export async function signInKind(): Promise<"PASSWORD" | "PIN"> {
  if ((await authStatus()).authenticated) return "PASSWORD";
  // The account's access cookie lasts an hour; the browser may still hold what renews it.
  const renewed = await fetch("/api/seramet/public/auth/refresh", {
    method: "POST",
    credentials: "same-origin",
  });
  if (renewed.ok) return "PASSWORD";
  if (renewed.status === 401) return "PIN";
  throw new Error("Couldn't check how you signed in. Try again.");
}

export async function changeOwnPin(input: {
  currentPin: string;
  pin: string;
  pinConfirmation: string;
}) {
  const response = await fetch("/api/seramet/public/employee/change-pin", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const payload = (await response.json().catch(() => ({}))) as { message?: string };
  if (!response.ok) throw new Error(payload.message ?? "Your PIN was not changed. Try again.");
}

export async function enterRestaurant(restaurant: string | AuthRestaurant, path?: string) {
  const tenantId = typeof restaurant === "string" ? restaurant : restaurant.tenantId;
  window.localStorage.setItem("seramet.session.tenant-id", tenantId);
  if (path) {
    window.location.assign(path);
    return;
  }
  try {
    const response = await fetch("/api/seramet/auth/session", {
      credentials: "same-origin",
      headers: { "x-seramet-tenant-id": tenantId },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error("Session access could not be verified");
    const result = (await response.json()) as { actor: { permissions: string[] } };
    const allowed = result.actor.permissions;
    if (
      typeof restaurant !== "string" &&
      restaurant.onboardingStatus === "IN_PROGRESS" &&
      allowed.includes(permissions.setupView) &&
      allowed.includes(permissions.setupManage)
    ) {
      window.location.assign("/seramet-setup");
      return;
    }
    window.location.assign(
      !allowed.includes(permissions.dashboardView) &&
        (allowed.includes(permissions.attendanceUse) || allowed.includes(permissions.staffManage))
        ? "/attendance"
        : "/",
    );
  } catch {
    // The protected entry point will enforce authentication; no cached access is granted.
    window.location.assign("/");
  }
}

// This is only a browser navigation gate. Authorization always happens on the server.
const interactiveSignInKey = "seramet.session.interactive-sign-in";

export function markInteractiveSignIn() {
  window.sessionStorage.setItem(interactiveSignInKey, "1");
  // A cloud sign-in in this tab replaces an earlier hub PIN check.
  window.sessionStorage.removeItem(hubPinSignInKey);
}

export function hasInteractiveSignIn() {
  return (
    typeof window !== "undefined" && window.sessionStorage.getItem(interactiveSignInKey) === "1"
  );
}

// A PIN check on the branch hub while the cloud could not be reached. It lets a reload of this
// tab start offline again without a second PIN, and never counts as a cloud sign-in.
const hubPinSignInKey = "seramet.session.hub-pin-sign-in";

export function markHubPinSignIn() {
  window.sessionStorage.setItem(hubPinSignInKey, "1");
}

export function hasHubPinSignIn() {
  return typeof window !== "undefined" && window.sessionStorage.getItem(hubPinSignInKey) === "1";
}

/** The hub PIN session of this tab is over; the tab is back to having no sign-in of its own. */
export function clearHubPinSignIn() {
  if (typeof window !== "undefined") window.sessionStorage?.removeItem(hubPinSignInKey);
}

/**
 * This tab's only sign-in is a hub PIN check. The browser may still hold a cloud session cookie
 * from whoever last signed in to the cloud on this till, possibly someone else, so the tab must
 * not use it: the person at the till signs in to the cloud themselves.
 */
export function hasHubPinSignInOnly() {
  return hasHubPinSignIn() && !hasInteractiveSignIn();
}

/** A cloud request refused in the browser because the tab holds only a hub PIN sign-in. */
export class CloudSignInRequiredError extends TypeError {
  constructor() {
    // A TypeError, like a fetch that could not reach the server: screens treat it as no cloud.
    super(
      "You signed in with only your PIN while the internet was down. Sign out, then sign in to Seramet again to do this.",
    );
    this.name = "CloudSignInRequiredError";
  }
}

/** A request to this site's cloud API that acts as the signed-in person (not a public route). */
export function isCloudApiRequest(input: RequestInfo | URL, origin: string) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let url: URL;
  try {
    url = new URL(raw, origin);
  } catch {
    return false;
  }
  return (
    url.origin === origin &&
    url.pathname.startsWith("/api/seramet/") &&
    !url.pathname.startsWith("/api/seramet/public/")
  );
}

type FetchHost = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  location: { origin: string };
};

/**
 * While the tab holds only a hub PIN sign-in, refuse every request to the cloud API, so the
 * browser's cloud cookie never acts in the tab (many screens call `fetch` directly). Public
 * routes stay open, so sign-in and sign-out still work. The hub itself is another origin and is
 * not affected. Tabs without a hub PIN sign-in are untouched. Returns the uninstaller.
 */
export function installHubPinCloudGuard(host?: FetchHost) {
  const target: FetchHost | undefined =
    host ?? (typeof window === "undefined" ? undefined : window);
  if (!target) return () => undefined;
  const original = target.fetch;
  const guarded: FetchHost["fetch"] = (input, init) => {
    if (hasHubPinSignInOnly() && isCloudApiRequest(input, target.location.origin))
      return Promise.reject(new CloudSignInRequiredError());
    return original.call(target, input, init);
  };
  target.fetch = guarded;
  return () => {
    if (target.fetch === guarded) target.fetch = original;
  };
}

export function clearInteractiveSignIn() {
  clearPosDrafts();
  clearSavedOperationalMenus();
  // The offline start-up record belongs to the person who signed in; it goes with the sign-in.
  void clearOfflineBoot();
  if (typeof window !== "undefined") {
    window.sessionStorage?.removeItem(interactiveSignInKey);
    window.sessionStorage?.removeItem(hubPinSignInKey);
  }
}

/** Revoke both account and device-PIN sessions; never treat a failed request as success. */
export async function revokeAllBrowserSessions() {
  const endpoints = ["/api/seramet/public/auth/logout", "/api/seramet/public/employee/logout"];
  const results = await Promise.allSettled(
    endpoints.map((url) => fetch(url, { method: "POST", credentials: "same-origin" })),
  );
  if (results.some((result) => result.status === "rejected" || !result.value.ok)) {
    throw new Error("Could not confirm that all sessions were revoked. Check your connection.");
  }
  try {
    for (const key of Object.keys(window.sessionStorage))
      if (key.startsWith("seramet.attendance.")) window.sessionStorage.removeItem(key);
  } catch {
    /* Storage may be disabled; server revocation remains authoritative. */
  }
}
