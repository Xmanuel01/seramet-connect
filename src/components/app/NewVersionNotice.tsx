import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { checkBuildStatus, reloadForNewBuild } from "@/lib/stale-build-recovery";

/** How often an open page asks whether a newer version of Seramet is live. */
export const NEW_VERSION_CHECK_MS = 10 * 60_000;

/**
 * A till can stay open all day, so after an update it keeps running the version it opened
 * with. This asks the server which version is live when the page comes back into view and
 * every few minutes, and offers a refresh when it changed. It never reloads by itself, so an
 * order being typed is never thrown away; the cart's items come back after the refresh.
 */
export function NewVersionNotice() {
  const [updated, setUpdated] = useState(false);
  useEffect(() => {
    if (updated) return;
    let controller: AbortController | null = null;
    const check = () => {
      if (document.visibilityState === "hidden" || navigator.onLine === false) return;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      const timeout = window.setTimeout(() => current.abort(), 5_000);
      void checkBuildStatus(current.signal).then((status) => {
        window.clearTimeout(timeout);
        if (!current.signal.aborted && status === "updated") setUpdated(true);
      });
    };
    check();
    const interval = window.setInterval(check, NEW_VERSION_CHECK_MS);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      controller?.abort();
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [updated]);
  if (!updated) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 border-b border-info/30 bg-info-soft px-4 py-2 text-sm text-info"
    >
      <span className="min-w-0 flex-1 font-semibold">A new version of Seramet is ready.</span>
      <button
        type="button"
        onClick={reloadForNewBuild}
        className="inline-flex items-center gap-1.5 rounded-md border border-info/40 px-3 py-1.5 font-semibold"
      >
        <RefreshCw className="h-3.5 w-3.5" />
        Refresh
      </button>
    </div>
  );
}
