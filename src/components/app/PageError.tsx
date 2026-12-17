import { useRouter, useRouterState, type ErrorComponentProps } from "@tanstack/react-router";
import { lazy, Suspense, useEffect } from "react";
import { isOutsideApp } from "@/lib/page-frame";
import { isStaleBuildError, reloadForNewBuild } from "@/lib/stale-build-recovery";

// Loaded only when a page fails, so guest and sign-in pages don't download the navigation.
// Signed-in pages have already loaded it, so it shows at once there.
const AppShell = lazy(() =>
  import("@/components/app/AppShell").then((module) => ({ default: module.AppShell })),
);

/** What a failed page says, and the two ways out of it. */
export function PageErrorMessage({
  staleBuild,
  onRetry,
}: {
  staleBuild: boolean;
  onRetry: () => void;
}) {
  return (
    <div role="alert" className="mx-auto max-w-md px-4 py-16 text-center">
      <h2 className="text-xl font-semibold tracking-tight text-foreground">
        {staleBuild ? "Seramet was updated" : "This page didn't load"}
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">
        {staleBuild
          ? "Loading the latest version. If this page stays here, choose Try again."
          : "Something went wrong on this page. The rest of Seramet still works: try again, or open another page from the menu."}
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
        >
          Try again
        </button>
        <a
          href="/"
          className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
        >
          Go home
        </a>
      </div>
    </div>
  );
}

/**
 * The router's default error component, so each page gets its own error boundary. Before
 * this, only the root route had one: an error on one page (for example the printers page in
 * KI-330-PRINTERS-PAGE-CRASH) replaced the whole app, navigation included. Now the error
 * shows inside the app's navigation and the signed-in session stays as it was. If the
 * navigation itself fails to render, the error reaches the root route's boundary as before.
 */
export function PageError({ error, reset }: ErrorComponentProps) {
  console.error(error);
  const router = useRouter();
  const outsideApp = useRouterState({
    select: (state) => isOutsideApp(state.location.pathname),
  });
  // A page whose code changed in a deploy since this tab opened: load the current version.
  const staleBuild = isStaleBuildError(error);
  useEffect(() => {
    if (staleBuild) reloadForNewBuild();
  }, [staleBuild]);

  const retry = () => {
    // Retrying in place can't fetch code that was replaced; a reload can.
    if (staleBuild) {
      window.location.reload();
      return;
    }
    void router.invalidate();
    reset();
  };
  const message = <PageErrorMessage staleBuild={staleBuild} onRetry={retry} />;
  const standalone = (
    <div className="flex min-h-screen items-center bg-background">{message}</div>
  );
  if (outsideApp || staleBuild) return standalone;
  return (
    <Suspense fallback={standalone}>
      <AppShell title="Page unavailable">{message}</AppShell>
    </Suspense>
  );
}
