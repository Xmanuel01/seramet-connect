/**
 * Default HTTP cache policy for every Worker response (production audit 2026-12-13, data classes):
 *
 * 1. Immutable, content-hashed assets (`/assets/*`) are served by Cloudflare static assets with
 *    the long-lived immutable headers Nitro writes to `.output/public/_headers` at build time;
 *    they never reach this function.
 * 2. Configuration that may be shared publicly (for example a guest menu) is cached only where a
 *    handler opts in with its own explicit `cache-control`, which is kept unchanged.
 * 3. Operational live state and 4. financial authority are API responses: unless the handler
 *    chose otherwise, they are `private, no-store`, so neither Cloudflare nor a browser keeps a
 *    copy of orders, payments, sessions or journals.
 *
 * HTML documents carry a per-response CSP nonce and the signed-in shell, so they must never be
 * shared by a cache. They default to `private, no-cache` (revalidate on every use).
 */
export const API_DEFAULT_CACHE_CONTROL = "private, no-store";
export const HTML_DEFAULT_CACHE_CONTROL = "private, no-cache";

export function applyDefaultCachePolicy(headers: Headers, api: boolean): Headers {
  if (headers.has("cache-control")) return headers;
  if (api) {
    headers.set("cache-control", API_DEFAULT_CACHE_CONTROL);
    return headers;
  }
  const contentType = headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/html")) headers.set("cache-control", HTML_DEFAULT_CACHE_CONTROL);
  return headers;
}
