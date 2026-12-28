import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useStatusBarThemeSync } from "@/lib/status-bar";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  useRouterState,
  HeadContent,
  Scripts,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";

import appCss from "../styles.css?url";
import { AppProvider } from "@/lib/app-context";
import { RouteAccessBoundary } from "@/components/app/RouteAccessBoundary";
import {
  checkBuildStatus,
  installStaleBuildRecovery,
  type BuildStatus,
  isStaleBuildError,
  reloadForNewBuild,
} from "@/lib/stale-build-recovery";

function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">Page not found</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          The page you're looking for doesn't exist or has been moved.
        </p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Go home
          </Link>
        </div>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: ErrorComponentProps) {
  console.error(error);
  const router = useRouter();
  const staleBuild = isStaleBuildError(error);
  const [buildStatus, setBuildStatus] = useState<BuildStatus>("unknown");
  useEffect(() => {
    if (!staleBuild) return;
    const controller = new AbortController();
    setBuildStatus("unknown");
    const timeout = window.setTimeout(() => controller.abort(), 5_000);
    void checkBuildStatus(controller.signal).then((status) => {
      if (!controller.signal.aborted) setBuildStatus(status);
      window.clearTimeout(timeout);
    });
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [staleBuild, error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          {staleBuild
            ? buildStatus === "updated"
              ? "A new Seramet version is available"
              : "Seramet could not load this page"
            : "This page didn't load"}
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {staleBuild
            ? "Check your connection and retry when safe. Refreshing may discard an unsaved order. Do not repeat a payment until you verify its status."
            : "Something went wrong on our end. You can try refreshing or head back home."}
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              // Retrying in place can't fetch code that was replaced; a reload can.
              if (staleBuild) {
                if (window.confirm("Refresh Seramet? Unsaved changes may be lost.")) {
                  reloadForNewBuild();
                }
                return;
              }
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Try again
          </button>
          <a
            href="/"
            onClick={(event) => {
              if (staleBuild && !window.confirm("Leave this page? Unsaved changes may be lost.")) {
                event.preventDefault();
              }
            }}
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Go home
          </a>
        </div>
      </div>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { title: "Seramet" },
      { name: "robots", content: "noindex, nofollow" },
      {
        name: "description",
        content: "Seramet POS for restaurant sales, kitchen, inventory and staff management.",
      },
      { property: "og:title", content: "Seramet POS" },
      {
        property: "og:description",
        content: "Restaurant sales, kitchen, inventory and staff management.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap",
      },
      {
        rel: "icon",
        href: "/brand/seramet-icon-light.png",
        type: "image/png",
        media: "(prefers-color-scheme: light)",
      },
      {
        rel: "icon",
        href: "/brand/seramet-icon-dark.png",
        type: "image/png",
        media: "(prefers-color-scheme: dark)",
      },
      { rel: "icon", href: "/favicon.ico", sizes: "any" },
      { rel: "apple-touch-icon", href: "/brand/apple-touch-icon.png", sizes: "180x180" },
    ],
  }),
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: ReactNode }) {
  const isGuestRoute = useRouterState({
    select: (state) => state.location.pathname.startsWith("/guest/"),
  });
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta
          name="viewport"
          content={
            isGuestRoute
              ? "width=device-width, initial-scale=1"
              : "width=device-width, initial-scale=1, viewport-fit=cover"
          }
        />
        {/* Status bar colour; src/lib/status-bar.ts keeps it in step with the screen and theme. */}
        <meta name="theme-color" content="#ffffff" suppressHydrationWarning />
        <link rel="manifest" href={isGuestRoute ? "/manifest.webmanifest" : "/pos.webmanifest"} />
        <HeadContent />
        <script src="/theme-init.js" />
      </head>
      <body suppressHydrationWarning>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  useEffect(() => installStaleBuildRecovery(), []);
  useStatusBarThemeSync();
  const isGuestRoute = useRouterState({
    select: (state: { location: { pathname: string } }) =>
      state.location.pathname.startsWith("/guest/"),
  });
  const isPublicAuthRoute = useRouterState({
    select: (state: { location: { pathname: string } }) =>
      state.location.pathname === "/login" ||
      state.location.pathname === "/staff-login" ||
      state.location.pathname === "/register" ||
      state.location.pathname === "/reset-password" ||
      state.location.pathname === "/pos-login",
  });

  return (
    <QueryClientProvider client={queryClient}>
      {isGuestRoute || isPublicAuthRoute ? (
        <Outlet />
      ) : (
        <AppProvider>
          <RouteAccessBoundary>
            {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
            <Outlet />
          </RouteAccessBoundary>
        </AppProvider>
      )}
    </QueryClientProvider>
  );
}
