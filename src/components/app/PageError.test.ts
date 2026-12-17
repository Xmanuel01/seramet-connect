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

describe("page error boundary", () => {
  it("keeps the app around a page whose data fails to load", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const rootRoute = createRootRoute({
        component: () => createElement("main", { id: "app-frame" }, createElement(Outlet)),
      });
      const failingPage = createRoute({
        getParentRoute: () => rootRoute,
        path: "/login",
        loader: () => {
          throw new Error("DISPATCH and CASHIER both print BAR tickets");
        },
        component: () => createElement("p", null, "printers"),
      });
      const router = createRouter({
        routeTree: rootRoute.addChildren([failingPage]),
        history: createMemoryHistory({ initialEntries: ["/login"] }),
        defaultErrorComponent: PageError,
      });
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

  it("explains a failed page and offers a retry and the home page", () => {
    const html = renderToString(
      createElement(PageErrorMessage, { staleBuild: false, onRetry: () => undefined }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("This page didn&#x27;t load");
    expect(html).toContain("Try again");
    expect(html).toContain('href="/"');
  });

  it("says the app was updated when a page's code is from an older deploy", () => {
    const html = renderToString(
      createElement(PageErrorMessage, { staleBuild: true, onRetry: () => undefined }),
    );
    expect(html).toContain("Seramet was updated");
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
