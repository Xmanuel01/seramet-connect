// Platform load/latency controls, not store business policy. Hidden tabs do no periodic work.
export function startMarketplaceRefresh(
  sync: () => void,
  clock: () => void,
  visibility: { readonly hidden: boolean },
) {
  const syncTimer = setInterval(() => {
    if (!visibility.hidden) sync();
  }, 15_000);
  const clockTimer = setInterval(() => {
    if (!visibility.hidden) clock();
  }, 30_000);
  return () => {
    clearInterval(syncTimer);
    clearInterval(clockTimer);
  };
}
