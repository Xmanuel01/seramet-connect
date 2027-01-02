import { useEffect } from "react";

const EVERY_MS = 60_000;

/**
 * Keeps a page's records current while someone is looking at it: each minute, on coming back to
 * the page, and when another part of the app asks for it. Lists that seldom change and cost the
 * server a lot to read skip the clock.
 */
export function useQuietRefresh(
  refresh: (options: { quiet: boolean }) => Promise<unknown>,
  enabled: boolean,
  { eachMinute = true } = {},
) {
  useEffect(() => {
    if (!enabled) return;
    const run = () => {
      if (!document.hidden) void refresh({ quiet: true });
    };
    const timer = eachMinute ? window.setInterval(run, EVERY_MS) : undefined;
    document.addEventListener("visibilitychange", run);
    window.addEventListener("seramet:refresh", run);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", run);
      window.removeEventListener("seramet:refresh", run);
    };
  }, [refresh, enabled, eachMinute]);
}
