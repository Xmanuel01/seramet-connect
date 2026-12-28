/**
 * The offline POS page's service worker (public/pos-offline-sw.js), run in a sandbox with a
 * fake network and cache, as the browser would run it.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://pos.seramet.co.ke";
const BUILD_A = "a".repeat(40);
const BUILD_B = "b".repeat(40);
const source = readFileSync(resolve(process.cwd(), "public/pos-offline-sw.js"), "utf8");

type Handler = (event: Record<string, unknown>) => void;

function worker(network: (request: Request) => Response | Promise<Response>) {
  const stores = new Map<string, Map<string, Response>>();
  const keyOf = (input: Request | string) =>
    (typeof input === "string" ? input : input.url).split("?")[0]!;
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name)!;
    return {
      match: async (input: Request | string) => store.get(keyOf(input))?.clone(),
      put: async (input: Request | string, response: Response) =>
        void store.set(keyOf(input), response),
      delete: async (input: Request | string) => store.delete(keyOf(input)),
      keys: async () => [...store.keys()].map((url) => new Request(url)),
    };
  };
  const handlers = new Map<string, Handler>();
  let online = true;
  const fetches: string[] = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
    skipWaiting: () => undefined,
    clients: { claim: async () => undefined },
  };
  runInNewContext(source, {
    self,
    caches: {
      open,
      keys: async () => [...stores.keys()],
      delete: async (name: string) => stores.delete(name),
    },
    fetch: async (input: Request | string) => {
      const request = typeof input === "string" ? new Request(input) : input;
      fetches.push(request.url);
      if (!online) throw new TypeError("Failed to fetch");
      return network(request);
    },
    Request,
    Response,
    URL,
    setTimeout,
    clearTimeout,
  });
  /** Dispatches a fetch event; undefined when the worker leaves the request alone. */
  const request = async (url: string, init: { navigate?: boolean; method?: string } = {}) => {
    let answer: Promise<Response> | undefined;
    const base = new Request(url, { method: init.method ?? "GET" });
    const event = {
      request: init.navigate
        ? (Object.defineProperty(base, "mode", { value: "navigate" }) as Request)
        : base,
      respondWith: (value: Promise<Response>) => (answer = value),
    };
    handlers.get("fetch")!(event);
    return answer ? await answer : undefined;
  };
  const message = async (data: unknown) => {
    let pending: Promise<unknown> = Promise.resolve();
    handlers.get("message")!({
      data,
      waitUntil: (promise: Promise<unknown>) => (pending = promise),
    });
    await pending;
  };
  return {
    request,
    message,
    stores,
    fetches,
    setOnline: (value: boolean) => (online = value),
  };
}

const page = (build: string, body = "POS") =>
  new Response(
    `<html><head><meta name="seramet-build-id" content="${build}"></head><body>${body}</body></html>`,
    { headers: { "content-type": "text/html" } },
  );
const basic = (response: Response) => {
  Object.defineProperty(response, "type", { value: "basic" });
  return response;
};

describe("offline POS page service worker", () => {
  it("opens the saved selling page and its built files when the internet is down", async () => {
    let build = BUILD_A;
    const sw = worker((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/pos" || path === "/kitchen") return basic(page(build, path));
      return basic(
        new Response(`file ${path}`, { headers: { "content-type": "text/javascript" } }),
      );
    });
    expect((await sw.request(`${ORIGIN}/pos`, { navigate: true }))!.status).toBe(200);
    expect(await (await sw.request(`${ORIGIN}/assets/pos-abc123.js`))!.text()).toBe(
      "file /assets/pos-abc123.js",
    );
    sw.setOnline(false);
    const offline = await sw.request(`${ORIGIN}/pos?table=4`, { navigate: true });
    expect(await offline!.text()).toContain("/pos");
    expect(await (await sw.request(`${ORIGIN}/assets/pos-abc123.js`))!.text()).toContain("file");
    // A selling page never opened before falls back to the POS page.
    expect(await (await sw.request(`${ORIGIN}/kitchen`, { navigate: true }))!.text()).toContain(
      "/pos",
    );
    sw.setOnline(true);
    build = BUILD_B;
    // A new version drops the old version's built files.
    await sw.request(`${ORIGIN}/pos`, { navigate: true });
    const cache = [...sw.stores.values()][0]!;
    expect([...cache.keys()].some((key) => key.includes("/assets/pos-abc123.js"))).toBe(false);
  });

  it("keeps the previous version's files while another saved page still comes from it", async () => {
    let build = BUILD_A;
    const sw = worker((request) => {
      const path = new URL(request.url).pathname;
      if (path === "/pos" || path === "/kitchen") return basic(page(build, path));
      return basic(
        new Response(`file ${path}`, { headers: { "content-type": "text/javascript" } }),
      );
    });
    const saved = () => [...[...sw.stores.values()][0]!.keys()].map((key) => new URL(key).pathname);
    await sw.request(`${ORIGIN}/kitchen`, { navigate: true });
    await sw.request(`${ORIGIN}/assets/kitchen-a.js`);
    build = BUILD_B;
    await sw.request(`${ORIGIN}/pos`, { navigate: true });
    await sw.request(`${ORIGIN}/assets/pos-b.js`);
    // The saved kitchen page is still version A: it opens offline with its own files.
    sw.setOnline(false);
    expect(await (await sw.request(`${ORIGIN}/kitchen`, { navigate: true }))!.text()).toContain(
      BUILD_A,
    );
    expect(await (await sw.request(`${ORIGIN}/assets/kitchen-a.js`))!.text()).toBe(
      "file /assets/kitchen-a.js",
    );
    // Once the kitchen page is saved again from version B, version A's files go.
    sw.setOnline(true);
    await sw.request(`${ORIGIN}/kitchen`, { navigate: true });
    expect(saved()).toContain("/assets/pos-b.js");
    expect(saved()).not.toContain("/assets/kitchen-a.js");
  });

  it("never touches API requests, other sites, writes or pages that are not for selling", async () => {
    const sw = worker(() => basic(page(BUILD_A)));
    expect(await sw.request(`${ORIGIN}/api/seramet/transactions`)).toBeUndefined();
    expect(await sw.request(`${ORIGIN}/api/seramet/health`, { navigate: true })).toBeUndefined();
    expect(await sw.request("http://127.0.0.1:47821/local/v1/transactions")).toBeUndefined();
    expect(await sw.request(`${ORIGIN}/assets/x.js`, { method: "POST" })).toBeUndefined();
    expect(await sw.request(`${ORIGIN}/settings`, { navigate: true })).toBeUndefined();
    expect(await sw.request(`${ORIGIN}/pos-login`, { navigate: true })).toBeUndefined();
    expect(sw.fetches).toEqual([]);
  });

  it("does not save redirects, errors or other sites' answers as the page", async () => {
    let answer = () => basic(new Response("error", { status: 500 }));
    const sw = worker(() => answer());
    await sw.request(`${ORIGIN}/pos`, { navigate: true });
    answer = () =>
      basic(Object.defineProperty(page(BUILD_A), "redirected", { value: true }) as Response);
    await sw.request(`${ORIGIN}/pos`, { navigate: true });
    sw.setOnline(false);
    const offline = await sw.request(`${ORIGIN}/pos`, { navigate: true });
    expect(offline!.status).toBe(503);
    expect(await offline!.text()).toContain("isn't saved on this till");
  });

  it("saves the page and files the till already loaded, and forgets them on request", async () => {
    const sw = worker((request) =>
      new URL(request.url).pathname === "/pos"
        ? basic(page(BUILD_A))
        : basic(new Response("js", { headers: { "content-type": "text/javascript" } })),
    );
    await sw.message({
      type: "save-current",
      urls: [
        "/pos",
        `${ORIGIN}/assets/a.js`,
        `${ORIGIN}/api/seramet/configuration`,
        "https://fonts.googleapis.com/css2",
      ],
    });
    const fetched = sw.fetches.map((url) => new URL(url).pathname);
    expect(fetched.slice(0, 2).sort()).toEqual(["/assets/a.js", "/pos"]);
    expect(fetched.some((path) => path.startsWith("/api/"))).toBe(false);
    expect(sw.fetches.every((url) => url.startsWith(ORIGIN))).toBe(true);
    sw.setOnline(false);
    expect((await sw.request(`${ORIGIN}/pos`, { navigate: true }))!.status).toBe(200);
    await sw.message({ type: "forget" });
    expect(sw.stores.size).toBe(0);
  });

  it("saves the selling pages nobody opened yet, with their files, once per version", async () => {
    const sw = worker((request) => {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith("/assets/"))
        return basic(new Response("js", { headers: { "content-type": "text/javascript" } }));
      return basic(
        page(BUILD_A, `<script src="/assets/route${pathname.slice(1)}-x1.js"></script>`),
      );
    });
    await sw.message({ type: "save-current", urls: ["/pos"] });
    const before = sw.fetches.length;
    await sw.message({ type: "save-current", urls: [] });
    expect(sw.fetches).toHaveLength(before); // nothing downloaded twice
    sw.setOnline(false);
    for (const path of ["/invoices", "/receipts", "/refunds"]) {
      const saved = await sw.request(`${ORIGIN}${path}`, { navigate: true });
      expect(await saved!.text()).toContain(`route${path.slice(1)}`);
    }
    expect((await sw.request(`${ORIGIN}/assets/routeinvoices-x1.js`))!.status).toBe(200);
  });
});
