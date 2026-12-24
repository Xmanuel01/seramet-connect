import { createElement } from "react";
import { renderToString } from "react-dom/server";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vitest";
import { PageError, PageErrorMessage } from "./PageError";
import { isOutsideApp } from "@/lib/page-frame";

/** A signed-out page whose data fails to load, inside a root route that renders a frame. */
function failingRouter(error: Error) {
  const rootRoute = createRootRoute({
    component: () => createElement("main", { id: "app-frame" }, createElement(Outlet)),
  });
  const failingPage = createRoute({
    getParentRoute: () => rootRoute,
    path: "/login",
    loader: () => {
      throw error;
    },
    component: () => createElement("p", null, "printers"),
  });
  return createRouter({
    routeTree: rootRoute.addChildren([failingPage]),
    history: createMemoryHistory({ initialEntries: ["/login"] }),
    defaultErrorComponent: PageError,
  });
}

describe("page error boundary", () => {
  it("keeps the app around a page whose data fails to load", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const router = failingRouter(new Error("DISPATCH and CASHIER both print BAR tickets"));
      await router.load();

      const html = renderToString(createElement(RouterProvider, { router }));

      // The root route still renders; only the page is replaced by the message.
      expect(html).toContain('id="app-frame"');
      expect(html).toContain("This page didn&#x27;t load");
      expect(html).not.toContain("printers");
    } finally {
      error.mockRestore();
    }
  });

  it("explains a failed page and offers a retry and the home page", async () => {
    const rootRoute = createRootRoute({
      component: () => createElement(PageErrorMessage, { onRetry: () => undefined }),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    const html = renderToString(createElement(RouterProvider, { router }));
    expect(html).toContain('role="alert"');
    expect(html).toContain("This page didn&#x27;t load");
    expect(html).toContain("Try again");
    expect(html).toContain('href="/"');
  });

  it("passes a page from an older deploy on to the root boundary", async () => {
    const stale = new TypeError("Failed to fetch dynamically imported module: /assets/x.js");
    const router = failingRouter(stale);
    await router.load();
    const html = renderToString(createElement(RouterProvider, { router }));
    // The page boundary rethrows instead of showing its own message. On the server React
    // leaves that part for the browser, where the root route's boundary catches it and
    // checks for a new version before offering a refresh.
    expect(html).toContain('id="app-frame"');
    expect(html).not.toContain("This page didn&#x27;t load");
  });

  it("keeps the app mounted when an unopened page fails because there is no internet", async () => {
    // Regression 2026-12-24: offline, this error unmounted the whole app and the open POS.
    vi.stubGlobal("navigator", { onLine: false });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const router = failingRouter(
        new TypeError("Failed to fetch dynamically imported module: /assets/x.js"),
      );
      await router.load();
      const html = renderToString(createElement(RouterProvider, { router }));
      expect(html).toContain('id="app-frame"');
      expect(html).toContain("You&#x27;re offline");
      expect(html).toContain("Go back");
    } finally {
      error.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["/guest/table-4", true],
    ["/login", true],
    ["/staff-login", true],
    ["/register", true],
    ["/pos-login", true],
    ["/seramet-printers", false],
    ["/", false],
  ])("%s renders outside the signed-in app: %s", (path, outside) => {
    expect(isOutsideApp(path)).toBe(outside);
  });
});
