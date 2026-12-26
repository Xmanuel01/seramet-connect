/**
 * Each page's code is a separate file named after its content. After a deploy, a tab opened
 * earlier may still ask for previous files. Similar errors can also be caused by a network
 * outage or a broken deployment. These helpers distinguish a confirmed release change
 * from an unknown asset failure without automatically refreshing a working terminal.
 */
const staleBuildPatterns = [
  /failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /importing a module script failed/i,
  /unable to preload css/i,
  /chunkloaderror/i,
  /loading (css )?chunk \S+ failed/i,
  /'text\/html' is not a valid javascript mime type/i,
];

export function isStaleBuildError(error: unknown): boolean {
  if (!error) return false;
  const text =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : typeof error === "string"
        ? error
        : String((error as { message?: unknown }).message ?? "");
  return staleBuildPatterns.some((pattern) => pattern.test(text));
}

export type BuildStatus = "updated" | "current" | "unknown";

export function compareBuildIds(current: string | null, latest: unknown): BuildStatus {
  if (
    !current ||
    !/^[a-f0-9]{40}$/.test(current) ||
    typeof latest !== "string" ||
    !/^[a-f0-9]{40}$/.test(latest)
  )
    return "unknown";
  return current === latest ? "current" : "updated";
}

/** Asks which version is live. Callers may check now and then, but never reload by themselves. */
export async function checkBuildStatus(signal: AbortSignal): Promise<BuildStatus> {
  try {
    const current = document
      .querySelector('meta[name="seramet-build-id"]')
      ?.getAttribute("content");
    if (!current) return "unknown";
    const response = await fetch("/__seramet/build", {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      signal,
    });
    if (!response.ok) return "unknown";
    const payload: { buildId?: unknown } = await response.json();
    return compareBuildIds(current, payload.buildId);
  } catch {
    return "unknown";
  }
}

export function recoveryUrl(href: string, now: number): string {
  const url = new URL(href);
  // Replace the marker on each explicit retry rather than accumulating query parameters.
  url.searchParams.set("_seramet_recovery", String(now));
  return url.href;
}

/** Reload only on an explicit user action. Never clear session or offline-order storage. */
export function reloadForNewBuild(): void {
  window.location.replace(recoveryUrl(window.location.href, Date.now()));
}

/** Observe prefetch failures without interrupting a cashier's current order. */
export function installStaleBuildRecovery(): () => void {
  const onPreloadError = () => console.warn("[seramet] Frontend asset preload failed");
  window.addEventListener("vite:preloadError", onPreloadError);
  return () => window.removeEventListener("vite:preloadError", onPreloadError);
}
