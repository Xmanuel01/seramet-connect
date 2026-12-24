import { Link, useRouter, useRouterState, type ErrorComponentProps } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { isOutsideApp } from "@/lib/page-frame";
import { isStaleBuildError } from "@/lib/stale-build-recovery";

// Loaded only when a page fails, so guest and sign-in pages don't download the navigation.
// Signed-in pages have already loaded it, so it shows at once there.
const AppShell = lazy(() =>
  import("@/components/app/AppShell").then((module) => ({ default: module.AppShell })),
);

/** What a failed page says, and the two ways out of it. */
export function PageErrorMessage({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert" className="mx-auto max-w-md px-4 py-16 text-center">
      <h2 className="text-xl font-semibold tracking-tight text-foreground">
        This page didn&apos;t load
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">
        {
          "Something went wrong on this page. The rest of Seramet still works: try again, or open another page from the menu."
        }
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
        >
          Try again
        </button>
        <Link
          to="/"
          className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
        >
          Go home
        </Link>
      </div>
    </div>
  );
}

/** A page whose code was never loaded on this device, opened without internet. */
export function OfflinePageMessage({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert" className="mx-auto max-w-md px-4 py-16 text-center">
      <h2 className="text-xl font-semibold tracking-tight text-foreground">You're offline</h2>
      <p className="mt-2 text-sm text-muted-foreground">
        This page needs the internet to open. Go back to where you were, or try again when the
        connection returns. Don't refresh: Seramet may not reopen without internet.
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        <button
          type="button"
          onClick={() => window.history.back()}
          className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
        >
          Go back
        </button>
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
        >
          Try again
        </button>
      </div>
    </div>
  );
}

/**
 * The router's default error component, so each page gets its own error boundary. Before
 * this, only the root route had one: an error on one page (for example the printers page in
 * KI-330-PRINTERS-PAGE-CRASH) replaced the whole app, navigation included. Now the error
 * shows inside the app's navigation and the signed-in session stays as it was. Both ways
 * out stay inside the app, so nothing kept in memory, such as an open order, is reloaded away.
 *
 * A page whose code is from an older deploy is passed on to the root route's boundary, which
 * checks for a new version and asks before refreshing. If the navigation itself fails to
 * render, the error reaches the root route's boundary too.
 */
export function PageError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const outsideApp = useRouterState({
    select: (state) => isOutsideApp(state.location.pathname),
  });
  // Without internet a page that was never opened fails exactly like one from an older deploy.
  // Handing it to the root boundary would unmount the app, and with it the cashier's POS.
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  const pageMissing = isStaleBuildError(error);
  if (pageMissing && !offline) throw error;
  console.error(error);
  const retry = () => {
    void router.invalidate();
    reset();
  };
  const message =
    pageMissing && offline ? (
      <OfflinePageMessage onRetry={retry} />
    ) : (
      <PageErrorMessage onRetry={retry} />
    );
  const standalone = <div className="flex min-h-screen items-center bg-background">{message}</div>;
  if (outsideApp) return standalone;
  return (
    <Suspense fallback={standalone}>
      <AppShell title="Page unavailable">{message}</AppShell>
    </Suspense>
  );
}
