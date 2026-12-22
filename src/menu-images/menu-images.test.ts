import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoFixtureDatabase } from "@/server/database/local-development-database";
import type { SqliteD1TestDatabase } from "@/server/database/sqlite-test-adapter";
import type { SerametEnv, ServerActor } from "@/lib/seramet-auth";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import { MenuImageService, runMenuImageSearch } from "./service";
import { handleWorkerQueue, scheduleDurableWork } from "@/server/workers";
import { buildPhotoQuery, rankPhotos } from "./matching";
import { pexelsPhotos, commonsPhotos, openversePhotos, searchPhotoProvider } from "./providers";
import { providerSettings, searchLibrary, serveSharedPhoto } from "./library";
import {
  assertPhotoUrl,
  boundedResponse,
  downloadPhoto,
  validatePhoto,
  sameCommonsOriginal,
} from "./provider-safety";
import { effectiveMenuImage } from "./image-state";
import type { PhotoCandidate } from "./types";

const tenant = "tenant-demo-mona",
  branch = "branch-demo-westlands";
const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=",
  ),
  (c) => c.charCodeAt(0),
);
const providerPhoto = {
  id: 123,
  width: 1200,
  height: 900,
  alt: "Chicken biryani rice on a plate",
  photographer: "Test photographer",
  photographer_url: "https://www.pexels.com/@test",
  url: "https://www.pexels.com/photo/test-123/",
  src: { original: "https://images.pexels.com/photos/123/photo.jpeg" },
};
const openversePhoto = {
  id: "ffd7973b-c0d7-4d09-ab47-480f7113bd40",
  title: "Chicken biryani rice",
  url: "https://upload.wikimedia.org/wikipedia/commons/a/a1/Chicken_biryani.jpg",
  foreign_landing_url: "https://commons.wikimedia.org/w/index.php?curid=1",
  creator: "Photographer",
  license: "by",
  license_version: "4.0",
  license_url: "https://creativecommons.org/licenses/by/4.0/",
  source: "wikimedia",
  mature: false,
  width: 1200,
  height: 900,
};
function commons(
  license = "CC BY 4.0",
  licenseUrl = "https://creativecommons.org/licenses/by/4.0/",
) {
  return {
    query: {
      pages: {
        "1": {
          pageid: 1,
          title: "File:Chicken biryani.jpg",
          imageinfo: [
            {
              width: 1200,
              height: 900,
              mime: "image/jpeg",
              url: "https://upload.wikimedia.org/wikipedia/commons/a/a1/Chicken_biryani.jpg",
              thumburl:
                "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a1/Chicken_biryani.jpg/800px-Chicken_biryani.jpg",
              descriptionurl: "https://commons.wikimedia.org/wiki/File:Chicken_biryani.jpg",
              extmetadata: {
                Artist: { value: "<a>Photographer</a>" },
                LicenseShortName: { value: license },
                LicenseUrl: { value: licenseUrl },
                ImageDescription: { value: "Chicken biryani rice" },
              },
            },
          ],
        },
      },
    },
  };
}
describe("photo provider parsing and deterministic matching", () => {
  it("compares original source identity without mistaking Wikimedia analytics for a different file", () => {
    const original = openversePhoto.url;
    expect(
      sameCommonsOriginal(
        original,
        original + "?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=original",
      ),
    ).toBe(true);
    expect(sameCommonsOriginal(original, original + "?other=resource")).toBe(false);
    expect(
      sameCommonsOriginal(original, original.replace("Chicken_biryani", "Different_file")),
    ).toBe(false);
    expect(sameCommonsOriginal(original, "https://evil.test/file.jpg")).toBe(false);
  });
  it("calls Openverse anonymously with commercial/modification filters and optional authentication", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ results: [openversePhoto] }));
    const result = await searchPhotoProvider("openverse", "Chicken biryani", { fetcher });
    expect(result.photos).toHaveLength(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(new URL(String(url)).searchParams.get("license_type")).toBe("commercial,modification");
    expect(init?.headers).not.toHaveProperty("Authorization");
    expect(init?.redirect).toBe("manual");
    expect(result.photos[0]?.attribution).toContain("Openverse");
    await searchPhotoProvider("openverse", "coffee", { fetcher, accessToken: "test-only-token" });
    expect(fetcher.mock.calls[1]![1]?.headers).toHaveProperty(
      "Authorization",
      "Bearer test-only-token",
    );
  });
  it.each([
    { license: "by-nc" },
    { license: "by-nd" },
    { license: "unknown" },
    { license_url: "https://evil.test/by/4.0/" },
    { source: "unverified" },
    { url: "https://127.0.0.1/private.png" },
    { mature: true },
    { foreign_landing_url: "https://commons.wikimedia.org.evil.test/w/index.php?curid=1" },
    { title: "AI generated illustration" },
  ])("excludes unverifiable Openverse metadata %j", (change) => {
    expect(openversePhotos({ results: [{ ...openversePhoto, ...change }] })).toHaveLength(0);
  });
  it.each([
    ["Beef Pilau", "Kenyan Swahili beef pilau rice"],
    ["Samaki wa Kupaka", "Swahili coconut grilled fish"],
    ["Ugali", "Kenyan ugali maize meal"],
    ["Flat White", "flat white coffee ceramic cup"],
    ["Passion Mojito", "passion fruit mint mojito"],
  ])("expands %s without AI", (name, expected) => expect(buildPhotoQuery({ name })).toBe(expected));
  it("supports configured international terminology and descriptive inputs", () => {
    expect(buildPhotoQuery({ name: "Harira" }, { harira: "Moroccan tomato lentil soup" })).toBe(
      "Moroccan tomato lentil soup",
    );
    expect(
      buildPhotoQuery({
        name: "House special",
        ingredients: "lentils",
        cuisine: "Indian",
        preparation: "stewed",
      }),
    ).toContain("Indian stewed lentils");
  });
  it("requires metadata relevance and suppresses duplicates", () => {
    const photo = pexelsPhotos({ photos: [providerPhoto] })[0]!;
    expect(rankPhotos({ name: "Chicken Biryani" }, "Chicken biryani", [photo, photo])).toHaveLength(
      1,
    );
    expect(rankPhotos({ name: "Ugali" }, "Kenyan ugali maize meal", [photo])).toHaveLength(0);
    expect(photo.attribution).toContain("Representative");
  });
  it.each([
    ["CC BY-NC 4.0", "https://creativecommons.org/licenses/by-nc/4.0/"],
    ["CC BY-ND 4.0", "https://creativecommons.org/licenses/by-nd/4.0/"],
    ["unknown", ""],
    ["CC BY 4.0", "https://evil.example/license"],
  ])("rejects incompatible or unverified licence %s", (name, url) =>
    expect(commonsPhotos(commons(name, url))).toHaveLength(0),
  );
  it("accepts verified attribution licences and strips provider HTML", () => {
    expect(commonsPhotos(commons())[0]).toMatchObject({
      photographer: "Photographer",
      license: "CC BY 4.0",
    });
    expect(
      commonsPhotos(commons("CC0", "https://creativecommons.org/publicdomain/zero/1.0/")),
    ).toHaveLength(1);
  });
  it.each([
    "https://127.0.0.1/photos/x",
    "http://images.pexels.com/photos/x",
    "https://images.pexels.com.evil.test/photos/x",
    "https://user:pass@images.pexels.com/photos/x",
    "https://images.pexels.com:4431/photos/x",
  ])("blocks remote target %s", (url) => expect(() => assertPhotoUrl(url, "pexels")).toThrow());
  it("rejects redirects, oversized responses and non-image contents", async () => {
    expect(
      assertPhotoUrl(
        "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/48/Ugali.jpg/330px-Ugali.jpg",
        "commons",
      ).hostname,
    ).toBe("thumb.wikimedia.org");
    expect(() =>
      assertPhotoUrl("https://thumb.wikimedia.org/wikipedia/commons/4/48/Ugali.jpg", "commons"),
    ).toThrow();
    expect(() =>
      assertPhotoUrl("https://thumb.wikimedia.org.evil.test/wikipedia/commons/thumb/x", "commons"),
    ).toThrow();
    await expect(
      downloadPhoto(
        "https://images.pexels.com/photos/1/test.jpg",
        "pexels",
        vi.fn(
          async () =>
            new Response(null, { status: 302, headers: { location: "http://localhost" } }),
        ) as typeof fetch,
      ),
    ).rejects.toThrow();
    await expect(boundedResponse(new Response(new Uint8Array(20)), 10)).rejects.toThrow(
      /size limit/,
    );
    expect(() => validatePhoto(new TextEncoder().encode("<svg>bad</svg>"), "image/png")).toThrow();
    expect(validatePhoto(png, "image/png")).toEqual({ width: 1, height: 1 });
  });
});

describe("menu photo lifecycle in the existing database and object store", () => {
  let db: SqliteD1TestDatabase,
    env: SerametEnv,
    actor: ServerActor,
    service: MenuImageService,
    itemId: string;
  let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;
  const objects = new Map<string, { bytes: ArrayBuffer; options: unknown }>();
  beforeEach(() => {
    db = createDemoFixtureDatabase();
    // Legacy Pexels coverage remains explicit opt-in; production defaults are keyless.
    db.sqlite.exec(
      "UPDATE menu_image_provider_settings SET enabled=0 WHERE provider='openverse'; UPDATE menu_image_provider_settings SET enabled=1,priority=1 WHERE provider='pexels'",
    );
    objects.clear();
    const row = db.sqlite
      .prepare("SELECT id FROM menu_catalog_items WHERE tenant_id=? LIMIT 1")
      .get(tenant)!;
    itemId = String(row["id"]);
    db.sqlite
      .prepare(
        "UPDATE menu_catalog_items SET name='Chicken Biryani',payload_json='{}' WHERE tenant_id=? AND id=?",
      )
      .run(tenant, itemId);
    db.sqlite
      .prepare(
        "INSERT INTO menu_item_branch_settings(tenant_id,branch_id,menu_item_id,available,channel_availability_json,updated_at,payload_json) VALUES(?,?,?,1,'{}',?,'{}') ON CONFLICT DO NOTHING",
      )
      .run(tenant, branch, itemId, new Date().toISOString());
    actor = {
      id: "user-demo-owner",
      tenantId: tenant,
      name: "Manager",
      role: "Manager",
      roleIds: [],
      permissions: [...allPermissionCodes],
      branchScope: { type: "ALL" },
      branchId: branch,
      branch: "Westlands",
      assignedBranchIds: [branch],
      assignedBranches: [{ id: branch, name: "Westlands" }],
      authLevel: "FULL",
    };
    fetcher = vi.fn<typeof fetch>(async (url) =>
      String(url).includes("api.pexels.com")
        ? Response.json({ photos: [providerPhoto] })
        : String(url).includes("w/api.php")
          ? Response.json(commons())
          : new Response(png, { headers: { "content-type": "image/png" } }),
    );
    env = {
      SERAMET_DB: db,
      SERAMET_MENU_IMAGES_ENABLED: "true",
      PEXELS_API_KEY: "test-only-key",
      SERAMET_WORK_QUEUE: { send: vi.fn(async () => undefined) },
      SERAMET_OBJECTS: {
        head: async () => null,
        get: async (key) => {
          const stored = objects.get(key);
          if (!stored) return null;
          const options = stored.options as {
            httpMetadata: { contentType: string };
            customMetadata: Record<string, string>;
          };
          return { arrayBuffer: async () => stored.bytes, ...options };
        },
        put: async (key, bytes, options) => {
          objects.set(key, { bytes: bytes as ArrayBuffer, options });
          return {};
        },
        delete: async () => undefined,
      },
    };
    service = new MenuImageService(env, actor, fetcher);
  });
  afterEach(() => db.close());
  function keylessDefaults() {
    delete env.PEXELS_API_KEY;
    db.sqlite.exec(
      "UPDATE menu_image_provider_settings SET enabled=CASE WHEN provider IN ('openverse','commons') THEN 1 ELSE 0 END,priority=CASE provider WHEN 'openverse' THEN 1 WHEN 'commons' THEN 2 WHEN 'pexels' THEN 3 WHEN 'unsplash' THEN 4 ELSE 5 END",
    );
    fetcher.mockImplementation(async (url) =>
      String(url).includes("api.openverse.org")
        ? Response.json({ results: [openversePhoto] })
        : String(url).includes("w/api.php")
          ? Response.json(commons())
          : new Response(png, { headers: { "content-type": "image/png" } }),
    );
  }
  it("defaults to keyless providers and permits only allowlisted platform administrators to configure them", async () => {
    keylessDefaults();
    const settings = await providerSettings(db);
    expect(settings.filter((s) => s.enabled).map((s) => s.provider)).toEqual([
      "openverse",
      "commons",
    ]);
    await expect(service.configureProviders(settings)).rejects.toThrow(/administrator/);
    env.SERAMET_PLATFORM_ADMINS = `${tenant}:${actor.id}`;
    await expect(
      new MenuImageService(env, { ...actor, permissions: [] }).configureProviders(settings),
    ).rejects.toThrow(/administrator/);
    await expect(
      service.configureProviders(settings.map((s) => ({ ...s, enabled: s.provider === "ai" }))),
    ).rejects.toThrow(/cannot be enabled/);
    await expect(
      service.configureProviders(settings.map((s) => ({ ...s, enabled: s.provider === "pexels" }))),
    ).rejects.toThrow(/no server credential/);
    await service.configureProviders(settings.map((s) => ({ ...s, enabled: false })));
    await search();
    expect(fetcher).not.toHaveBeenCalled();
    await expect(service.queue([itemId], "", "openverse")).rejects.toThrow(/disabled/);
  });
  it("verifies Openverse against its original source before downloading and never calls paid or AI providers", async () => {
    keylessDefaults();
    const { id, result } = await search();
    expect((result.candidates as PhotoCandidate[])[0]?.provider).toBe("openverse");
    await service.approve(id, `openverse:${openversePhoto.id}`, "", null, false);
    const calls = fetcher.mock.calls.map(([url]) => new URL(String(url)));
    expect(
      calls.every((url) =>
        ["api.openverse.org", "commons.wikimedia.org", "upload.wikimedia.org"].includes(
          url.hostname,
        ),
      ),
    ).toBe(true);
    expect(calls.findIndex((url) => url.searchParams.has("pageids"))).toBeLessThan(
      calls.findIndex((url) => url.hostname === "upload.wikimedia.org"),
    );
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM menu_image_library").get()!["n"]).toBe(1);
    const library = await searchLibrary(db, { name: "Chicken Biryani" }, "chicken biryani");
    expect(library).toHaveLength(1);
    expect(library[0]?.attribution).toContain("Openverse");
  });
  it("rejects changed source licences before storage", async () => {
    keylessDefaults();
    const { id } = await search("", "openverse");
    fetcher.mockImplementation(async () =>
      Response.json(commons("CC BY-NC 4.0", "https://creativecommons.org/licenses/by-nc/4.0/")),
    );
    await expect(
      service.approve(id, `openverse:${openversePhoto.id}`, "", null, false),
    ).rejects.toThrow(/licence/);
    expect(objects.size).toBe(0);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM menu_image_library").get()!["n"]).toBe(0);
  });
  it("uses the dish name for automatic discovery while retaining ranking terms and custom queries", async () => {
    keylessDefaults();
    const { result } = await search();
    expect(result.query).toBe("East African chicken biryani");
    const job = await service.queue([itemId], "", "auto", "Biryani rice platter");
    await runMenuImageSearch(env, tenant, job.ids[0]!, fetcher);
    const queries = fetcher.mock.calls
      .map(([url]) => new URL(String(url)))
      .filter((url) => url.hostname === "api.openverse.org")
      .map((url) => url.searchParams.get("q"));
    expect(queries).toEqual(["Chicken Biryani", "Biryani rice platter"]);
    expect(
      fetcher.mock.calls
        .map(([url]) => new URL(String(url)))
        .filter((url) => url.hostname === "commons.wikimedia.org")
        .map((url) => url.searchParams.get("gsrsearch")),
    ).toEqual(["Chicken Biryani filetype:bitmap", "Biryani rice platter filetype:bitmap"]);
  });
  it("keeps Beef Pilau queued until the first available source and skips the longer cooldown", async () => {
    keylessDefaults();
    db.sqlite
      .prepare("UPDATE menu_catalog_items SET name='Beef Pilau' WHERE tenant_id=? AND id=?")
      .run(tenant, itemId);
    const earliest = Math.floor(Date.now() / 1000) * 1000 + 7200000;
    fetcher.mockImplementation(
      async (url) =>
        new Response(null, {
          status: 429,
          headers: {
            "Retry-After": String(url).includes("api.openverse.org")
              ? "14400"
              : new Date(earliest).toUTCString(),
          },
        }),
    );
    const { id, result } = await search();
    expect(result).toMatchObject({
      status: "QUEUED",
      error: "Wikimedia Commons is limiting photo searches",
      candidates: [],
    });
    expect(Date.parse(result.retry_at!)).toBeGreaterThanOrEqual(earliest);
    expect(Date.parse(result.retry_at!)).toBeLessThan(earliest + 910000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const state = db.sqlite
      .prepare(
        "SELECT blocked_until FROM menu_image_provider_usage WHERE provider_key='openverse' AND period='state'",
      )
      .get();
    expect(Date.parse(String(state?.blocked_until))).toBeGreaterThanOrEqual(earliest + 7200000);
    db.sqlite.exec(
      "UPDATE menu_image_provider_usage SET blocked_until='2000-01-01' WHERE provider_key='commons'",
    );
    const photo = commons();
    photo.query.pages["1"].title = "File:Beef Pilau.jpg";
    photo.query.pages["1"].imageinfo[0]!.extmetadata.ImageDescription.value = "Beef Pilau rice";
    fetcher.mockImplementation(async () => Response.json(photo));
    await runMenuImageSearch(env, tenant, id, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(3);
    const fallback = new URL(String(fetcher.mock.calls[2]![0]));
    expect(fallback.hostname).toBe("commons.wikimedia.org");
    expect(fallback.searchParams.get("gsrsearch")).toBe("Beef Pilau filetype:bitmap");
    expect((await service.list("")).searches[0]).toMatchObject({ status: "REVIEW", error: null });
    expect(objects.size).toBe(0);
  });
  it("treats Commons rate limits in successful HTTP responses as a wait, not an empty result", async () => {
    keylessDefaults();
    fetcher.mockImplementation(async () => Response.json({ error: { code: "ratelimited" } }));
    const before = Date.now();
    const { result } = await search("", "commons");
    expect(result.status).toBe("QUEUED");
    expect(Date.parse(result.retry_at!)).toBeGreaterThanOrEqual(before + 300000);
  });
  it.each([429, 503])(
    "falls back from Openverse HTTP %s with no keys and monitors cooldown",
    async (status) => {
      keylessDefaults();
      fetcher.mockImplementation(async (url) =>
        String(url).includes("api.openverse.org")
          ? new Response(null, { status, headers: { "retry-after": "120" } })
          : Response.json(commons()),
      );
      expect((await search()).result.candidates[0]?.provider).toBe("commons");
      await search();
      expect(
        fetcher.mock.calls.filter(([url]) => String(url).includes("api.openverse.org")),
      ).toHaveLength(1);
    },
  );
  it("suspends external Openverse searches at the configured shared quota", async () => {
    keylessDefaults();
    env.SERAMET_OPENVERSE_DAILY_LIMIT = "1";
    await search("", "openverse");
    const job = await service.queue([itemId], "", "openverse", "Biryani rice different query");
    await runMenuImageSearch(env, tenant, job.ids[0]!, fetcher);
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).includes("api.openverse.org")),
    ).toHaveLength(1);
    expect((await service.list("")).searches.find((s) => s.id === job.ids[0])).toMatchObject({
      status: "QUEUED",
      error: "Shared photo limit reached",
      retry_at: expect.any(String),
    });
    expect(
      db.sqlite.prepare("SELECT count FROM rate_limit_buckets WHERE bucket='daily-photos'").get()
        ?.count,
    ).toBe(1);
    expect(
      db.sqlite
        .prepare(
          "SELECT SUM(request_count) AS requests FROM menu_image_provider_usage WHERE provider_key='openverse'",
        )
        .get()?.requests,
    ).toBe(2);
  });
  it("parks a busy provider without charging quota or exhausting attempts and resumes through the scheduler", async () => {
    keylessDefaults();
    const {
      ids: [id],
    } = await service.queue([itemId], "", "commons");
    db.sqlite.exec(
      "INSERT INTO menu_image_provider_usage(provider_key,period,request_count,blocked_until) VALUES('commons','lease',0,'2099-01-01')",
    );
    const message = {
      id: id!,
      attempts: 1,
      timestamp: new Date(),
      ack: vi.fn(),
      retry: vi.fn(),
      body: { kind: "worker-job" as const, tenantId: tenant, jobId: id!, correlationId: id! },
    };
    const deliver = () => handleWorkerQueue({ queue: "test", messages: [message] }, env);
    const job = () =>
      db.sqlite
        .prepare("SELECT status,attempt_count,scheduled_at FROM worker_jobs WHERE id=?")
        .get(id!);
    const original = globalThis.fetch;
    globalThis.fetch = fetcher;
    try {
      await deliver();
      expect(job()).toMatchObject({ status: "RETRY_PENDING", attempt_count: 0 });
      expect((await service.list("")).searches[0]).toMatchObject({
        status: "QUEUED",
        retry_at: job()?.scheduled_at,
      });
      await deliver();
      expect(message.ack).toHaveBeenCalledTimes(2);
      expect(message.retry).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
      expect(
        db.sqlite.prepare("SELECT count FROM rate_limit_buckets WHERE bucket='daily-photos'").get(),
      ).toBeUndefined();
      db.sqlite.exec(
        "UPDATE menu_image_provider_usage SET blocked_until='2000-01-01' WHERE provider_key='commons'; UPDATE worker_jobs SET scheduled_at='2000-01-01' WHERE job_type='MENU_IMAGE_SEARCH'",
      );
      vi.mocked(env.SERAMET_WORK_QUEUE!.send).mockClear();
      await scheduleDurableWork(env);
      expect(env.SERAMET_WORK_QUEUE!.send).toHaveBeenCalledWith(message.body, expect.anything());
      await deliver();
      expect(job()).toMatchObject({ status: "SUCCEEDED", attempt_count: 1 });
      expect((await service.list("")).searches[0]?.status).toBe("REVIEW");
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = original;
    }
  });
  it("keeps the daily budget for real requests and waits until UTC reset when exhausted", async () => {
    keylessDefaults();
    env.SERAMET_MENU_IMAGE_BUSINESS_DAILY_LIMIT = "1";
    db.sqlite.exec(
      "INSERT INTO menu_image_provider_usage(provider_key,period,request_count,blocked_until) VALUES('openverse','state',0,'2099-01-01')",
    );
    expect((await search()).result.status).toBe("REVIEW");
    const {
      ids: [id],
    } = await service.queue([itemId], "", "auto", "Alternative query");
    await runMenuImageSearch(env, tenant, id!, fetcher);
    const deferred = (await service.list("")).searches.find((row) => row.id === id);
    expect(deferred).toMatchObject({ status: "QUEUED", error: "Daily photo search limit reached" });
    expect(Date.parse(deferred!.retry_at!)).toBeGreaterThanOrEqual(
      new Date().setUTCHours(24, 0, 0, 0),
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(
      db.sqlite.prepare("SELECT count FROM rate_limit_buckets WHERE bucket='daily-photos'").get()
        ?.count,
    ).toBe(1);
    expect(
      db.sqlite
        .prepare("SELECT SUM(request_count) AS requests FROM menu_image_provider_usage")
        .get()?.requests,
    ).toBe(1);
    await service.cancelPending("");
    await runMenuImageSearch(env, tenant, id!, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("retries only failed items and preserves their query and selected provider", async () => {
    keylessDefaults();
    fetcher.mockImplementation(async () => new Response(null, { status: 400 }));
    const first = await service.queue([itemId], "", "commons", "Kenyan rice");
    await runMenuImageSearch(env, tenant, first.ids[0]!, fetcher);
    const retry = await service.queue([itemId], "", "auto", undefined, true);
    expect(retry.ids).toHaveLength(1);
    expect(
      db.sqlite
        .prepare("SELECT query,provider FROM menu_image_searches WHERE id=?")
        .get(retry.ids[0]!),
    ).toMatchObject({ query: "Kenyan rice", provider: "commons" });
    expect((await service.queue([itemId], "", "auto", undefined, true)).ids).toHaveLength(0);
  });
  it("retries a failed fallback rather than claiming no matches after an empty primary response", async () => {
    keylessDefaults();
    fetcher.mockImplementation(async (url) =>
      String(url).includes("api.openverse.org")
        ? Response.json({ results: [] })
        : new Response(null, { status: 503 }),
    );
    const job = await service.queue([itemId], "", "auto");
    const result = await runMenuImageSearch(env, tenant, job.ids[0]!, fetcher);
    expect(result?.deferredUntil).toBeTruthy();
    expect((await service.list("")).searches.find((s) => s.id === job.ids[0])).toMatchObject({
      status: "QUEUED",
      retry_at: result?.deferredUntil,
      error: "Photo provider unavailable (503)",
    });
    db.sqlite.exec(
      "UPDATE menu_image_provider_usage SET blocked_until='2000-01-01' WHERE provider_key='commons'",
    );
    fetcher.mockImplementation(async () => Response.json(commons()));
    await runMenuImageSearch(env, tenant, job.ids[0]!, fetcher);
    expect((await service.list("")).searches.find((s) => s.id === job.ids[0])?.status).toBe(
      "REVIEW",
    );
  });
  it("does not add private uploads to the shared catalogue or serve arbitrary object IDs", async () => {
    keylessDefaults();
    await service.upload(itemId, "", png, "image/png", png, "image/png", null, false);
    expect(await searchLibrary(db, { name: "Chicken Biryani" }, "chicken biryani")).toHaveLength(0);
    const object = db.sqlite
      .prepare("SELECT id FROM stored_objects WHERE tenant_id=?")
      .get(tenant)!;
    expect(
      (
        await serveSharedPhoto(
          new Request(`https://local/api/seramet/menu-images/shared/${object["id"]}`),
          env,
        )
      )?.status,
    ).toBe(404);
  });
  it("reuses only the public catalogue across tenants without external calls or additional stored files, and restores shared history", async () => {
    keylessDefaults();
    const first = await search("", "commons");
    await service.approve(first.id, "commons:1", "", null, false);
    const other = "image-test-other";
    db.sqlite
      .prepare(
        `INSERT INTO tenants(id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at)
      SELECT ?,?,'Other','Other',default_currency,timezone,locale,1,'{}',created_at,updated_at FROM tenants WHERE id=?`,
      )
      .run(other, other, tenant);
    db.sqlite
      .prepare(
        `INSERT INTO menu_catalog_items(tenant_id,id,code,name,category_code,selling_price_minor,currency,payload_json,created_at,updated_at)
      SELECT ?,id,code,name,category_code,selling_price_minor,currency,'{}',created_at,updated_at FROM menu_catalog_items WHERE tenant_id=? AND id=?`,
      )
      .run(other, tenant, itemId);
    const second = new MenuImageService(env, { ...actor, tenantId: other }, fetcher);
    fetcher.mockClear();
    const job = await second.queue([itemId], "", "auto");
    await runMenuImageSearch(env, other, job.ids[0]!, fetcher);
    const candidate = (await second.list("")).searches[0]!.candidates[0]!;
    expect(candidate.libraryId).toBeTruthy();
    const saved = await second.approve(job.ids[0]!, candidate.id, "", null, false);
    expect(saved.imageUrl).toContain("/menu-images/shared/");
    const asset = await serveSharedPhoto(new Request(`https://local${saved.imageUrl}`), env);
    expect(asset?.status).toBe(200);
    expect(new Uint8Array(await asset!.arrayBuffer())).toEqual(png);
    const cached = await serveSharedPhoto(
      new Request(`https://local${saved.imageUrl}`, {
        headers: { "if-none-match": asset!.headers.get("etag")! },
      }),
      env,
    );
    expect(cached?.status).toBe(304);
    expect(
      db.sqlite
        .prepare(
          "SELECT request_count FROM menu_image_provider_usage WHERE provider_key='shared-bandwidth-bytes'",
        )
        .get()!["request_count"],
    ).toBe(png.length);
    expect(fetcher).not.toHaveBeenCalled();
    expect(objects.size).toBe(1);
    expect(
      db.sqlite.prepare("SELECT COUNT(*) AS n FROM stored_objects WHERE tenant_id=?").get(other)![
        "n"
      ],
    ).toBe(0);
    await second.remove(itemId, "", saved.imageUrl);
    await second.restore(itemId, "", saved.historyId, null);
    expect((await second.list("")).items[0]?.imageUrl).toBe(saved.imageUrl);
    await expect(second.history("unowned-item", "")).rejects.toThrow(/unavailable/);
  });
  async function search(
    scope = "",
    provider: "auto" | "openverse" | "pexels" | "commons" = "auto",
  ) {
    const { ids } = await service.queue([itemId], scope, provider);
    await runMenuImageSearch(env, tenant, ids[0]!, fetcher);
    return {
      id: ids[0]!,
      result: (await service.list(scope)).searches.find((entry) => entry["id"] === ids[0])!,
    };
  }
  it("queues without downloading, reviews alternatives, approves and updates the POS payload", async () => {
    const { id, result } = await search();
    expect(result["status"]).toBe("REVIEW");
    expect(objects.size).toBe(0);
    const candidate = (result["candidates"] as PhotoCandidate[])[0]!;
    const saved = await service.approve(id, candidate.id, "", null, false);
    expect(saved.imageUrl).toMatch(/^\/api\/seramet\/public\/assets\//);
    expect(objects.size).toBe(1); // identical standard/thumbnail bytes share storage
    const listed = (await service.list("")).items.find((entry) => entry.id === itemId)!;
    expect(listed.imageCredit?.representative).toBe(true);
    expect(listed.imageUrl).toBe(saved.imageUrl);
    expect((await service.history(itemId, ""))[0]).toHaveProperty("approved_by", actor.id);
  });
  it("falls back when Pexels is missing, fails or reaches its quota", async () => {
    env.SERAMET_PEXELS_HOURLY_LIMIT = "1";
    fetcher.mockImplementation(async (url) =>
      String(url).includes("api.pexels.com")
        ? new Response(null, { status: 429 })
        : Response.json(commons()),
    );
    const { result } = await search();
    expect(result["status"]).toBe("REVIEW");
    expect((result["candidates"] as PhotoCandidate[])[0]!.provider).toBe("commons");
    delete env.PEXELS_API_KEY;
    expect((await search()).result["status"]).toBe("REVIEW");
  });
  it("deduplicates in-flight work and caches searches for 24 hours", async () => {
    const a = await service.queue([itemId], "", "auto"),
      b = await service.queue([itemId], "", "auto");
    expect(a.ids).toEqual(b.ids);
    await runMenuImageSearch(env, tenant, a.ids[0]!, fetcher);
    await search();
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).includes("api.pexels.com")),
    ).toHaveLength(1);
  });
  it("does not assign unrelated candidates or fabricate success on provider failure", async () => {
    fetcher.mockImplementation(async () =>
      Response.json({ photos: [{ ...providerPhoto, alt: "A mountain panorama" }] }),
    );
    expect((await search("", "pexels")).result["status"]).toBe("NO_MATCH");
    db.sqlite.exec("DELETE FROM menu_image_cache");
    fetcher.mockImplementation(async () => new Response(null, { status: 401 }));
    expect((await search("", "pexels")).result["status"]).toBe("FAILED");
    expect((await service.list("")).items.find((item) => item.id === itemId)!.imageUrl).toBeNull();
  });
  it("cancels without external calls and rejects unapproved or expired candidates", async () => {
    const job = await service.queue([itemId], "", "auto");
    await service.decision(job.ids[0]!, "", "CANCELLED");
    await runMenuImageSearch(env, tenant, job.ids[0]!, fetcher);
    expect(fetcher).not.toHaveBeenCalled();
    await expect(service.approve(job.ids[0]!, "pexels:123", "", null, false)).rejects.toThrow(
      /expired|approval/,
    );
    const fresh = await search();
    await service.decision(fresh.id, "", "REJECTED");
    await expect(service.approve(fresh.id, "pexels:123", "", null, false)).rejects.toThrow();
  });
  it("preserves images on search, requires explicit replacement and checks stale expected state", async () => {
    const a = await search();
    const saved = await service.approve(a.id, "pexels:123", "", null, false);
    const b = await search();
    expect((await service.list("")).items.find((item) => item.id === itemId)!.imageUrl).toBe(
      saved.imageUrl,
    );
    await expect(service.approve(b.id, "pexels:123", "", saved.imageUrl, false)).rejects.toThrow(
      /replacement/,
    );
    await expect(service.approve(b.id, "pexels:123", "", null, true)).rejects.toThrow(/changed/);
    await service.remove(itemId, "", saved.imageUrl);
    await service.restore(itemId, "", saved.historyId, null);
    expect((await service.list("")).items.find((item) => item.id === itemId)!.imageUrl).toBe(
      saved.imageUrl,
    );
    expect(objects.size).toBe(1);
  });
  it("keeps branch overrides separate and denies another business or unauthorized scope", async () => {
    const scoped = await search(branch);
    await service.approve(scoped.id, "pexels:123", branch, null, false);
    expect((await service.list("")).items.find((item) => item.id === itemId)!.imageUrl).toBeNull();
    expect(
      (await service.list(branch)).items.find((item) => item.id === itemId)!.imageUrl,
    ).toBeTruthy();
    const restricted = new MenuImageService(
      env,
      { ...actor, branchScope: { type: "BRANCH", branchId: branch } },
      fetcher,
    );
    await expect(restricted.list("")).rejects.toThrow(/all-branch/);
    await expect(
      new MenuImageService(env, { ...actor, tenantId: "other" }, fetcher).history(itemId, ""),
    ).rejects.toThrow(/unavailable/);
    await expect(
      new MenuImageService(env, { ...actor, permissions: [] }, fetcher).list(branch),
    ).rejects.toThrow(/permission/);
  });
  it("supports custom upload, separate removal permission and historical restoration", async () => {
    const saved = await service.upload(itemId, "", png, "image/png", png, "image/png", null, false);
    expect(saved.imageUrl).toBeTruthy();
    const noDelete = new MenuImageService(
      env,
      {
        ...actor,
        permissions: actor.permissions.filter((p) => p !== permissions.menuImagesDelete),
      },
      fetcher,
    );
    await expect(noDelete.remove(itemId, "", saved.imageUrl)).rejects.toThrow(/permission/);
    expect(
      (await service.list("")).items.find((item) => item.id === itemId)!.imageCredit,
    ).toBeUndefined();
  });
  it("handles over 100 products with independent durable jobs and no photo downloads", async () => {
    for (let i = 0; i < 110; i++)
      db.sqlite
        .prepare(
          `INSERT INTO menu_catalog_items(tenant_id,id,code,name,category_code,selling_price_minor,currency,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,100,'KES','{}',?,?)`,
        )
        .run(
          tenant,
          `bulk-${i}`,
          `bulk-${i}`,
          `Chicken Biryani ${i}`,
          "FOOD",
          new Date().toISOString(),
          new Date().toISOString(),
        );
    const queued = await service.queue(
      Array.from({ length: 110 }, (_, i) => `bulk-${i}`),
      "",
      "auto",
    );
    expect(queued.ids).toHaveLength(110);
    expect(objects.size).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
    expect(
      db.sqlite
        .prepare("SELECT COUNT(*) AS count FROM worker_jobs WHERE job_type='MENU_IMAGE_SEARCH'")
        .get()!["count"],
    ).toBe(110);
    for (const id of queued.ids) await runMenuImageSearch(env, tenant, id, fetcher);
    expect(
      (await service.list("")).searches.filter((entry) => entry.status === "REVIEW"),
    ).toHaveLength(110);
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).includes("api.pexels.com")),
    ).toHaveLength(1);
    expect(objects.size).toBe(0);
    const more = await service.queue(
      Array.from({ length: 110 }, (_, i) => `bulk-${i}`),
      "",
      "auto",
    );
    expect((await service.cancelPending("")).cancelled).toBe(110);
    for (const id of more.ids) await runMenuImageSearch(env, tenant, id, fetcher);
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).includes("api.pexels.com")),
    ).toHaveLength(1);
  });
  it("resolves inherited and explicit empty branch photos without changing pricing", () => {
    const payload = {
      imageUrl: "shared",
      onlinePriceMinor: 12000,
      branchImages: { a: {}, b: { imageUrl: "branch" } },
    };
    expect(effectiveMenuImage(payload, "a").imageUrl).toBeUndefined();
    expect(effectiveMenuImage(payload, "b").imageUrl).toBe("branch");
    expect(effectiveMenuImage(payload, "c").imageUrl).toBe("shared");
    expect(payload.onlinePriceMinor).toBe(12000);
    expect(effectiveMenuImage(payload, "c")).not.toHaveProperty("branchImages");
    expect(effectiveMenuImage(payload, "c")).not.toHaveProperty("onlinePriceMinor");
  });
  it("enforces the shared provider quota without issuing another API request", async () => {
    env.SERAMET_PEXELS_HOURLY_LIMIT = "1";
    await search("", "pexels");
    const queued = await service.queue([itemId], "", "pexels", "Chicken biryani plate");
    await runMenuImageSearch(env, tenant, queued.ids[0]!, fetcher);
    expect(
      fetcher.mock.calls.filter(([url]) => String(url).includes("api.pexels.com")),
    ).toHaveLength(1);
    expect((await service.list("")).searches.find((row) => row.id === queued.ids[0])).toMatchObject(
      {
        status: "QUEUED",
        error: "Shared photo limit reached",
        retry_at: expect.any(String),
      },
    );
  });
  it("does not change the menu or claim approval when object storage fails", async () => {
    const { id } = await search();
    env.SERAMET_OBJECTS!.put = async () => {
      throw new Error("Storage unavailable");
    };
    await expect(service.approve(id, "pexels:123", "", null, false)).rejects.toThrow(
      /Storage unavailable/,
    );
    expect(await service.history(itemId, "")).toHaveLength(0);
    expect((await service.list("")).items.find((row) => row.id === itemId)!.imageUrl).toBeNull();
  });
  it("does not apply a suggestion rejected while its photograph was downloading", async () => {
    const { id } = await search();
    let resume!: () => void;
    const pause = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let started!: () => void;
    const downloading = new Promise<void>((resolve) => {
      started = resolve;
    });
    fetcher.mockImplementation(async () => {
      started();
      await pause;
      return new Response(png, { headers: { "content-type": "image/png" } });
    });
    const pending = service.approve(id, "pexels:123", "", null, false);
    await downloading;
    await service.decision(id, "", "REJECTED");
    resume();
    await expect(pending).rejects.toThrow(/changed/);
    expect(await service.history(itemId, "")).toHaveLength(0);
    expect((await service.list("")).items.find((row) => row.id === itemId)!.imageUrl).toBeNull();
  });
  it("refuses forged candidates, expired approvals, disabled sourcing and missing permissions", async () => {
    const { id } = await search();
    await expect(service.approve(id, "https://localhost/private", "", null, false)).rejects.toThrow(
      /candidate/,
    );
    db.sqlite.prepare("UPDATE menu_image_searches SET expires_at='2000-01-01' WHERE id=?").run(id);
    await expect(service.approve(id, "pexels:123", "", null, false)).rejects.toThrow(/expired/);
    env.SERAMET_MENU_IMAGES_ENABLED = "false";
    await expect(service.queue([itemId], "", "auto")).rejects.toThrow(/not enabled/);
    const restricted = new MenuImageService(
      env,
      { ...actor, permissions: [permissions.menuImagesView] },
      fetcher,
    );
    await expect(restricted.approve(id, "pexels:123", branch, null, false)).rejects.toThrow(
      /permission/,
    );
  });
});
