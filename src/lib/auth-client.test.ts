import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CloudSignInRequiredError,
  clearHubPinSignIn,
  enterRestaurant,
  hasHubPinSignIn,
  hasHubPinSignInOnly,
  installHubPinCloudGuard,
  isCloudApiRequest,
  markHubPinSignIn,
  markInteractiveSignIn,
  revokeAllBrowserSessions,
} from "@/lib/auth-client";
import { permissions } from "@/platform/permissions";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sign out", () => {
  it("revokes administrator and employee sessions together", async () => {
    const request = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", request);

    await revokeAllBrowserSessions();

    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledWith("/api/seramet/public/auth/logout", {
      method: "POST",
      credentials: "same-origin",
    });
    expect(request).toHaveBeenCalledWith("/api/seramet/public/employee/logout", {
      method: "POST",
      credentials: "same-origin",
    });
  });

  it("does not claim a successful logout if employee revocation fails", async () => {
    const request = vi.fn(
      async (url: string) =>
        new Response(null, {
          status: url.includes("/employee/logout") ? 503 : 200,
        }),
    );
    vi.stubGlobal("fetch", request);

    await expect(revokeAllBrowserSessions()).rejects.toThrow(
      "Could not confirm that all sessions were revoked",
    );
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("fails safely if either logout request cannot reach the server", async () => {
    const request = vi.fn(async (url: string) => {
      if (url.includes("/auth/logout")) throw new Error("offline");
      return Response.json({ ok: true });
    });
    vi.stubGlobal("fetch", request);

    await expect(revokeAllBrowserSessions()).rejects.toThrow(
      "Could not confirm that all sessions were revoked",
    );
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("restaurant entry", () => {
  it.each([
    {
      status: "IN_PROGRESS" as const,
      allowed: [permissions.dashboardView, permissions.setupView, permissions.setupManage],
      path: "/seramet-setup",
    },
    {
      status: "IN_PROGRESS" as const,
      allowed: [permissions.dashboardView, permissions.setupView],
      path: "/",
    },
    {
      status: "COMPLETED" as const,
      allowed: [permissions.dashboardView, permissions.setupView],
      path: "/",
    },
    { status: undefined, allowed: [permissions.dashboardView, permissions.setupView], path: "/" },
    { status: "IN_PROGRESS" as const, allowed: [permissions.dashboardView], path: "/" },
    { status: "IN_PROGRESS" as const, allowed: [permissions.attendanceUse], path: "/attendance" },
  ])(
    "routes $status using authoritative permissions to $path",
    async ({ status, allowed, path }) => {
      const assign = vi.fn();
      const setItem = vi.fn();
      vi.stubGlobal("window", { localStorage: { setItem }, location: { assign } });
      const request = vi.fn(async () => Response.json({ actor: { permissions: allowed } }));
      vi.stubGlobal("fetch", request);
      await enterRestaurant({
        tenantId: "owner-tenant",
        slug: "fixture",
        name: "Fixture",
        onboardingStatus: status,
      });
      expect(setItem).toHaveBeenCalledWith("seramet.session.tenant-id", "owner-tenant");
      expect(assign).toHaveBeenCalledWith(path);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps explicit attendance destinations unchanged", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { localStorage: { setItem: vi.fn() }, location: { assign } });
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await enterRestaurant(
      {
        tenantId: "owner-tenant",
        slug: "fixture",
        name: "Fixture",
        onboardingStatus: "IN_PROGRESS",
      },
      "/attendance",
    );
    expect(assign).toHaveBeenCalledWith("/attendance");
    expect(request).not.toHaveBeenCalled();
  });

  it("does not use onboarding metadata when the authoritative session is rejected", async () => {
    const assign = vi.fn();
    vi.stubGlobal("window", { localStorage: { setItem: vi.fn() }, location: { assign } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 401 })),
    );
    await enterRestaurant({
      tenantId: "owner-tenant",
      slug: "fixture",
      name: "Fixture",
      onboardingStatus: "IN_PROGRESS",
    });
    expect(assign).toHaveBeenCalledWith("/");
    expect(assign).not.toHaveBeenCalledWith("/seramet-setup");
  });
});

describe("hub PIN sign-in", () => {
  const origin = "https://pos.example";
  const stubTab = () => {
    const values = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, String(value)),
        removeItem: (key: string) => void values.delete(key),
      },
    });
  };
  const guarded = () => {
    const original = vi.fn(async () => Response.json({ ok: true }));
    const host: {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
      location: { origin: string };
    } = { fetch: original, location: { origin } };
    const remove = installHubPinCloudGuard(host);
    return { host, original, remove };
  };

  it("is replaced by a cloud sign-in in the same tab", () => {
    stubTab();
    markHubPinSignIn();
    expect(hasHubPinSignInOnly()).toBe(true);
    markInteractiveSignIn();
    expect(hasHubPinSignIn()).toBe(false);
    expect(hasHubPinSignInOnly()).toBe(false);
  });

  it("tells cloud API requests from public routes and other origins", () => {
    expect(isCloudApiRequest("/api/seramet/auth/session", origin)).toBe(true);
    expect(isCloudApiRequest(`${origin}/api/seramet/transactions`, origin)).toBe(true);
    expect(isCloudApiRequest(new URL("/api/seramet/hybrid/status", origin), origin)).toBe(true);
    expect(isCloudApiRequest("/api/seramet/public/auth/logout", origin)).toBe(false);
    expect(isCloudApiRequest("http://127.0.0.1:47821/local/v1/health", origin)).toBe(false);
    expect(isCloudApiRequest("/assets/app.js", origin)).toBe(false);
  });

  it("keeps the browser's cloud cookie out of a tab signed in on the hub only", async () => {
    stubTab();
    markHubPinSignIn();
    const { host, original, remove } = guarded();

    await expect(host.fetch("/api/seramet/auth/session")).rejects.toBeInstanceOf(
      CloudSignInRequiredError,
    );
    await expect(host.fetch("/api/seramet/hybrid/status")).rejects.toBeInstanceOf(TypeError);
    expect(original).not.toHaveBeenCalled();

    // Sign-out and the hub itself still work.
    await host.fetch("/api/seramet/public/auth/logout", { method: "POST" });
    await host.fetch("http://127.0.0.1:47821/local/v1/health");
    expect(original).toHaveBeenCalledTimes(2);

    remove();
    expect(host.fetch).toBe(original);
  });

  it("leaves cloud-signed-in tabs and tabs whose hub session ended untouched", async () => {
    stubTab();
    const { host, original } = guarded();

    await host.fetch("/api/seramet/auth/session");
    markHubPinSignIn();
    markInteractiveSignIn();
    await host.fetch("/api/seramet/auth/session");
    expect(original).toHaveBeenCalledTimes(2);

    stubTab();
    markHubPinSignIn();
    clearHubPinSignIn();
    await host.fetch("/api/seramet/auth/session");
    expect(original).toHaveBeenCalledTimes(3);
  });
});
