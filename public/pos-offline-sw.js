/*
 * Seramet offline POS page (docs/hybrid/phase-6/POS_HUB_ROUTING.md#offline-page).
 *
 * Registered only on tills whose branch sells through its hub (src/lib/pos-offline-shell.ts), and
 * removed again when the branch goes back to the cloud. It keeps a copy of the selling pages and
 * the files they load, so a till can reload during an internet outage and keep selling through
 * the hub. It never stores or answers API requests: business data always comes from the hub or
 * the cloud, never from this copy.
 *
 * - Selling pages (navigations): network first, the copy only when the network does not answer.
 * - Built files (/assets/*, hashed): copy first, saved the first time they load.
 * - Everything else, other sites and /api/*: not touched.
 */
const VERSION = "v1";
const CACHE = `seramet-pos-shell-${VERSION}`;
const CACHE_PREFIX = "seramet-pos-shell-";
/** Pages a till sells from. Others (settings, reports) need the cloud anyway. */
const SELLING_PAGES = [
  "/pos",
  "/orders",
  "/kitchen",
  "/bar",
  "/pending",
  "/receipts",
  "/delivery",
  "/refunds",
];
const NAVIGATION_TIMEOUT_MS = 4000;

const isSellingPage = (pathname) => SELLING_PAGES.includes(pathname.replace(/\/+$/, "") || "/");
const isBuiltFile = (pathname) =>
  pathname.startsWith("/assets/") ||
  pathname.startsWith("/brand/") ||
  pathname === "/theme-init.js" ||
  pathname === "/favicon.ico" ||
  pathname === "/pos.webmanifest" ||
  pathname === "/manifest.webmanifest";
const pageKey = (url) => new URL(url.pathname.replace(/\/+$/, "") || "/", url.origin).href;

const OFFLINE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Seramet</title></head>
<body style="font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;background:#f8fafb;color:#151a1f">
<main style="max-width:420px;padding:24px;text-align:center"><h1 style="font-size:20px">This page isn't saved on this till</h1>
<p style="font-size:14px;color:#5b6672">There is no internet connection. Open the POS page, which works through the branch hub, or try again when the internet is back.</p>
<p><a href="/pos" style="color:#0f766e;font-weight:600">Open the POS</a></p></main></body></html>`;

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const savable = (response) =>
  response &&
  response.ok &&
  response.type === "basic" &&
  !response.redirected &&
  (response.headers.get("content-type") || "").includes("text/html");

const BUILD_KEY = "/__seramet-pos-shell-build";

/**
 * Saves a selling page. When the page comes from a new Seramet version, the old version's built
 * files are dropped first: the new page loads its own, so the copy never grows without bound.
 */
async function savePage(cache, url, response) {
  const html = await response.clone().text();
  const build = (/<meta name="seramet-build-id" content="([a-f0-9]{40})"/.exec(html) || [])[1];
  if (build) {
    const previous = await cache.match(new URL(BUILD_KEY, url.origin).href);
    const previousBuild = previous ? await previous.text() : "";
    if (previousBuild && previousBuild !== build) {
      for (const request of await cache.keys())
        if (new URL(request.url).pathname.startsWith("/assets/")) await cache.delete(request);
    }
    await cache.put(new URL(BUILD_KEY, url.origin).href, new Response(build));
  }
  await cache.put(pageKey(url), response);
}

async function navigation(request, url) {
  const cache = await caches.open(CACHE);
  try {
    const response = await withTimeout(fetch(request), NAVIGATION_TIMEOUT_MS);
    if (savable(response)) await savePage(cache, url, response.clone());
    return response;
  } catch {
    const saved =
      (await cache.match(pageKey(url))) || (await cache.match(new URL("/pos", url.origin).href));
    if (saved) return saved;
    return new Response(OFFLINE_PAGE, {
      status: 503,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
}

async function builtFile(request, url) {
  const cache = await caches.open(CACHE);
  // Hashed build files never change: the copy first. Others (icons, manifests): network first.
  if (url.pathname.startsWith("/assets/")) {
    const saved = await cache.match(request, { ignoreSearch: true });
    if (saved) return saved;
  }
  try {
    const response = await fetch(request);
    if (response.ok && response.type === "basic") await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const saved = await cache.match(request, { ignoreSearch: true });
    if (saved) return saved;
    throw error;
  }
}

/** Saves the page that registered this worker and the files it already loaded. */
async function saveCurrent(urls) {
  const cache = await caches.open(CACHE);
  for (const raw of Array.isArray(urls) ? urls.slice(0, 300) : []) {
    let url;
    try {
      url = new URL(raw, self.location.origin);
    } catch {
      continue;
    }
    if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) continue;
    try {
      if (isSellingPage(url.pathname)) {
        const response = await fetch(new Request(pageKey(url), { credentials: "same-origin" }));
        if (savable(response)) await savePage(cache, url, response);
      } else if (isBuiltFile(url.pathname) && !(await cache.match(url.href))) {
        const response = await fetch(url.href);
        if (response.ok && response.type === "basic") await cache.put(url.href, response);
      }
    } catch {
      /* Offline or refused: saved the next time it loads. */
    }
  }
}

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys())
        if (key.startsWith(CACHE_PREFIX) && key !== CACHE) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "save-current") event.waitUntil(saveCurrent(data.urls));
  if (data.type === "forget") event.waitUntil(caches.delete(CACHE));
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (request.mode === "navigate") {
    if (isSellingPage(url.pathname)) event.respondWith(navigation(request, url));
    return;
  }
  if (isBuiltFile(url.pathname)) event.respondWith(builtFile(request, url));
});
