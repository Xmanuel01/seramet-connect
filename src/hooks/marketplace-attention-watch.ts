/** Backstop poll for marketplace orders waiting for a decision; live events cover the rest. */
export const MARKETPLACE_ATTENTION_BACKSTOP_MS = 60_000;

type AttentionHost = {
  events: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  page: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
};

/**
 * Re-reads the waiting marketplace orders now, on a live transaction event (a new order is
 * one), on the app's fallback refresh when live events are down (every 30 seconds), when the
 * tab is shown, and every minute as a backstop. It used to poll every 15 seconds, each poll
 * several database queries. A hidden tab reads nothing, except on a till,
 * where live events still count: a minimised till must hear a new order. Returns the function that stops it.
 */
export function watchMarketplaceAttention(
  load: () => unknown,
  host: AttentionHost = { events: window, page: document },
  { liveWhileHidden = false } = {},
) {
  const visible = () => host.page.visibilityState !== "hidden";
  let soon: ReturnType<typeof setTimeout> | undefined;
  const mayLoad = () => liveWhileHidden || visible();
  const loadSoon = () => {
    if (!mayLoad()) return;
    clearTimeout(soon);
    // One read per burst of events, not one per event.
    soon = setTimeout(() => {
      if (mayLoad()) void load();
    }, 1_000);
  };
  const onLive = (event: Event) => {
    if ((event as CustomEvent<{ topic?: unknown } | undefined>).detail?.topic === "transactions")
      loadSoon();
  };
  const onVisible = () => {
    clearTimeout(soon);
    if (host.page.visibilityState === "visible") void load();
  };
  if (visible()) void load();
  const timer = setInterval(() => {
    if (visible()) void load();
  }, MARKETPLACE_ATTENTION_BACKSTOP_MS);
  host.page.addEventListener("visibilitychange", onVisible);
  host.events.addEventListener("seramet:realtime", onLive);
  host.events.addEventListener("seramet:refresh", loadSoon);
  return () => {
    clearInterval(timer);
    clearTimeout(soon);
    host.page.removeEventListener("visibilitychange", onVisible);
    host.events.removeEventListener("seramet:realtime", onLive);
    host.events.removeEventListener("seramet:refresh", loadSoon);
  };
}
