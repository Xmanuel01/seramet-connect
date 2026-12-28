/*
 * Seramet offline POS page (docs/hybrid/phase-6/POS_HUB_ROUTING.md#offline-page).
 *
 * Registered only on tills whose branch sells through its hub (src/lib/pos-offline-shell.ts), and
 * removed again when the branch goes back to the cloud. It keeps a copy of the selling pages and
 * the files they load, so a till can reload during an internet outage and keep selling through
 * the hub. It never stores or answers API requests: business data always comes from the hub or
 * the cloud, never from this copy.
 *
 * - Selling pages (navigations): network first, the copy only when the network fails (or, while
 *   the browser reports no connection, does not answer within NAVIGATION_TIMEOUT_MS).
 * - Built files (/assets/*, hashed): copy first, saved the first time they load, each marked with
 *   the Seramet version current when it was saved. A version's files are kept while any saved
 *   page still comes from that version.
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
  "/invoices",
  "/receipts",
  "/delivery",
  "/refunds",
];
/** Used only while the browser reports no connection; online, a slow network is waited for. */
const NAVIGATION_TIMEOUT_MS = 15000;
const BUILD_HEADER = "x-seramet-pos-shell-build";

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
const BUILD_PATTERN = /<meta name="seramet-build-id" content="([a-f0-9]{40})"/;

const buildOf = (html) => (BUILD_PATTERN.exec(html) || [])[1] || "";
const isAsset = (href) => new URL(href).pathname.startsWith("/assets/");

async function currentBuild(cache) {
  const saved = await cache.match(new URL(BUILD_KEY, self.location.origin).href);
  return saved ? await saved.text() : "";
}

/** Saves a built file, marked with the version of the page last saved. */
async function saveFile(cache, key, response) {
  if (!isAsset(typeof key === "string" ? key : key.url)) return cache.put(key, response);
  const build = await currentBuild(cache);
  const headers = [...response.headers].filter(([name]) => name !== BUILD_HEADER);
  if (build) headers.push([BUILD_HEADER, build]);
  await cache.put(
    key,
    new Response(await response.arrayBuffer(), {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
  );
}

/**
 * Drops the built files of versions no saved page comes from any more. Files saved before files
 * were marked count as the previous version's.
 */
async function dropUnusedFiles(cache, previousBuild) {
  const keys = await cache.keys();
  const inUse = new Set();
  for (const request of keys) {
    if (!isSellingPage(new URL(request.url).pathname)) continue;
    const saved = await cache.match(request);
    const build = saved ? buildOf(await saved.text()) : "";
    if (build) inUse.add(build);
  }
  for (const request of keys) {
    if (!isAsset(request.url)) continue;
    const saved = await cache.match(request);
    const build = (saved && saved.headers.get(BUILD_HEADER)) || previousBuild;
    if (!inUse.has(build)) await cache.delete(request);
  }
}

/**
 * Saves a selling page. When the page comes from a new Seramet version, built files that no saved
 * page needs any more are dropped: the copy never grows without bound, and a saved page of the
 * previous version still opens offline until it is saved again.
 */
async function savePage(cache, url, response) {
  const build = buildOf(await response.clone().text());
  const replaced = await cache.match(pageKey(url));
  const replacedBuild = replaced ? buildOf(await replaced.text()) : "";
  const previousBuild = await currentBuild(cache);
  if (build) await cache.put(new URL(BUILD_KEY, url.origin).href, new Response(build));
  await cache.put(pageKey(url), response);
  if (
    build &&
    ((previousBuild && previousBuild !== build) || (replacedBuild && replacedBuild !== build))
  )
    await dropUnusedFiles(cache, previousBuild);
}

async function navigation(request, url) {
  const cache = await caches.open(CACHE);
  try {
    const offline = self.navigator && self.navigator.onLine === false;
    const response = await (offline
      ? withTimeout(fetch(request), NAVIGATION_TIMEOUT_MS)
      : fetch(request));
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
    if (response.ok && response.type === "basic") await saveFile(cache, request, response.clone());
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
        if (response.ok && response.type === "basic") await saveFile(cache, url.href, response);
      }
    } catch {
      /* Offline or refused: saved the next time it loads. */
    }
  }
}

/**
 * Saves the other selling pages and the files each one names, so a till can open them in an
 * outage even if nobody opened them before it. A page already saved from this version is kept.
 */
async function saveSellingPages() {
  const cache = await caches.open(CACHE);
  const build = await currentBuild(cache);
  for (const pathname of SELLING_PAGES) {
    const key = new URL(pathname, self.location.origin).href;
    try {
      const saved = await cache.match(key);
      if (saved && build && buildOf(await saved.text()) === build) continue;
      const response = await fetch(new Request(key, { credentials: "same-origin" }));
      if (!savable(response)) continue;
      const html = await response.clone().text();
      await savePage(cache, new URL(key), response);
      for (const file of new Set(html.match(/\/assets\/[\w.-]+\.(?:js|css)/g) || [])) {
        const href = new URL(file, self.location.origin).href;
        if (await cache.match(href)) continue;
        const asset = await fetch(href);
        if (asset.ok && asset.type === "basic") await saveFile(cache, href, asset);
      }
    } catch {
      /* Offline or refused: tried again the next time the till starts. */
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
  if (data.type === "save-current") event.waitUntil(saveCurrent(data.urls).then(saveSellingPages));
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
