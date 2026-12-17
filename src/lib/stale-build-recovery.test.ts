import { describe, expect, it, vi } from "vitest";
import {
  compareBuildIds,
  installStaleBuildRecovery,
  isStaleBuildError,
  recoveryUrl,
} from "@/lib/stale-build-recovery";

describe("stale build recovery", () => {
  it("recognises a page whose code was replaced by a deploy", () => {
    for (const message of [
      "Failed to fetch dynamically imported module: https://pos.seramet.co.ke/assets/pos-abc123.js",
      "error loading dynamically imported module",
      "Importing a module script failed.",
      "Unable to preload CSS for /assets/index-1a2b.css",
      "Expected a JavaScript module script but the server responded with a MIME type of 'text/html'. 'text/html' is not a valid JavaScript MIME type.",
    ])
      expect(isStaleBuildError(new TypeError(message)), message).toBe(true);
    expect(isStaleBuildError(Object.assign(new Error("x"), { name: "ChunkLoadError" }))).toBe(true);
  });

  it("leaves ordinary failures to the error screen", () => {
    expect(isStaleBuildError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isStaleBuildError(new Error("Failed to fetch"))).toBe(false);
    expect(isStaleBuildError(undefined)).toBe(false);
  });
  it("only confirms a release change with two valid immutable IDs", () => {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    expect(compareBuildIds(a, b)).toBe("updated");
    expect(compareBuildIds(a, a)).toBe("current");
    expect(compareBuildIds(a, null)).toBe("unknown");
    expect(compareBuildIds("preview", b)).toBe("unknown");
    expect(compareBuildIds(null, b)).toBe("unknown");
  });

  it("preserves route, existing query parameters and hash on an explicit retry", () => {
    const href = "https://pos.seramet.co.ke/pos?tab=orders&_seramet_recovery=1#cart";
    const url = new URL(recoveryUrl(href, 1234));
    expect(url.pathname).toBe("/pos");
    expect(url.searchParams.get("tab")).toBe("orders");
    expect(url.searchParams.getAll("_seramet_recovery")).toEqual(["1234"]);
    expect(url.hash).toBe("#cart");
  });

  it("does not reload or cancel a preload failure and removes its listener", () => {
    const target = new EventTarget();
    const reload = vi.fn();
    const replace = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("window", Object.assign(target, { location: { reload, replace } }));
    try {
      const cleanup = installStaleBuildRecovery();
      const event = new Event("vite:preloadError", { cancelable: true });
      target.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(reload).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      cleanup();
      target.dispatchEvent(new Event("vite:preloadError"));
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
