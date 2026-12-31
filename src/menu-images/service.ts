import type { SerametEnv, ServerActor } from "@/lib/seramet-auth";
import { authorizeBranchRead } from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import type { D1Database } from "@/server/database/d1";
import { DatabaseSerializationError, ServerOperationError } from "@/server/errors";
import { TenantObjectStorage } from "@/server/object-storage";
import { DatabaseRateLimiter } from "@/server/rate-limit";
import { invalidateAuthoritativeConfiguration } from "@/server/database/authoritative-configuration";
import { buildPhotoQuery, culinaryTerms, rankPhotos } from "./matching";
import { searchPhotoProvider, PhotoProviderError } from "./providers";
import { downloadPhoto, validatePhoto, sameCommonsOriginal } from "./provider-safety";
import { effectiveMenuImage, type ImageAssignment } from "./image-state";
import {
  isPhotoAdmin,
  providerSettings,
  searchLibrary,
  libraryEntry,
  libraryCandidate,
  sharedPhotoUrl,
} from "./library";
import type {
  ImageCredit,
  ImageMenuItem,
  ImageSearch,
  PhotoCandidate,
  PhotoProvider,
  ProviderFilter,
  CulinaryItem,
  ProviderSetting,
} from "./types";

type ItemRow = {
  id: string;
  name: string;
  category_code: string;
  description: string | null;
  payload_json: string;
};
type SearchRow = {
  id: string;
  tenant_id: string;
  item_id: string;
  branch_id: string;
  query: string;
  provider: ProviderFilter;
  status: string;
  candidates_json: string;
  created_at: string;
  expires_at: string;
  created_by: string;
};
const stamp = () => new Date().toISOString();
const after = (ms: number) => new Date(Date.now() + ms).toISOString();
const json = JSON.stringify;
function culinaryItem(row: ItemRow): CulinaryItem {
  const payload = JSON.parse(row.payload_json || "{}") as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 300) : undefined);
  return {
    name: row.name,
    category: row.category_code,
    description: row.description,
    cuisine: text(payload.cuisine),
    preparation: text(payload.preparationMethod ?? payload.preparation),
    ingredients: Array.isArray(payload.ingredients)
      ? payload.ingredients
          .filter((value) => typeof value === "string")
          .join(" ")
          .slice(0, 300)
      : text(payload.ingredients),
  };
}
function fail(message: string, status = 400): never {
  throw new ServerOperationError("VALIDATION_FAILED", status, message);
}
function limit(value: string | undefined, fallback: number, maximum = fallback) {
  return Math.max(1, Math.min(maximum, Number(value) || fallback));
}
async function hash(value: string | Uint8Array) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)))]
    .map((part) => part.toString(16).padStart(2, "0"))
    .join("");
}
export class MenuImageService {
  readonly db: D1Database;
  constructor(
    readonly env: SerametEnv,
    readonly actor: ServerActor,
    readonly fetcher: typeof fetch = fetch,
  ) {
    if (!env.SERAMET_DB) fail("Image database unavailable", 503);
    this.db = env.SERAMET_DB;
  }
  require(permission: string) {
    if (!this.actor.permissions.includes(permission)) fail("Menu image permission required", 403);
  }
  async configureProviders(settings: ProviderSetting[]) {
    if (!isPhotoAdmin(this.env, this.actor)) fail("Platform administrator required", 403);
    if (
      settings.length !== 5 ||
      new Set(settings.map((s) => s.provider)).size !== 5 ||
      new Set(settings.map((s) => s.priority)).size !== 5 ||
      settings.some(
        (s) =>
          !["openverse", "commons", "pexels", "unsplash", "ai"].includes(s.provider) ||
          !Number.isInteger(s.priority) ||
          s.priority < 1 ||
          s.priority > 5 ||
          typeof s.enabled !== "boolean",
      )
    )
      fail("Provide every provider with a unique priority");
    if (settings.some((s) => s.enabled && ["unsplash", "ai"].includes(s.provider)))
      fail("Unsupported and AI providers cannot be enabled");
    if (settings.some((s) => s.provider === "pexels" && s.enabled) && !this.env.PEXELS_API_KEY)
      fail("Pexels has no server credential; use the keyless providers");
    await this.db.batch([
      ...settings.map((s) =>
        this.db
          .prepare(
            "UPDATE menu_image_provider_settings SET enabled=?,priority=?,updated_at=? WHERE provider=?",
          )
          .bind(s.enabled ? 1 : 0, s.priority, stamp(), s.provider),
      ),
      this.audit("MENU_IMAGE_PROVIDERS_CHANGED", "providers", "", { settings }),
    ]);
    return { settings: await providerSettings(this.db) };
  }
  scope(branchId: string) {
    if (branchId) authorizeBranchRead(this.actor, this.actor.tenantId, branchId);
    else if (
      this.actor.branchScope.type !== "ALL" ||
      !this.actor.permissions.includes(permissions.tenantScopeAllBranches)
    )
      fail("Shared menu photos require all-branch access", 403);
  }
  async item(id: string, branchId: string) {
    this.scope(branchId);
    const row = await this.db
      .prepare(
        `SELECT id,name,category_code,description,payload_json FROM menu_catalog_items WHERE tenant_id=? AND id=? AND active=1 AND (?='' OR EXISTS(SELECT 1 FROM menu_item_branch_settings b WHERE b.tenant_id=menu_catalog_items.tenant_id AND b.menu_item_id=menu_catalog_items.id AND b.branch_id=?))`,
      )
      .bind(this.actor.tenantId, id, branchId, branchId)
      .first<ItemRow>();
    if (!row) fail("Menu item unavailable in this scope", 404);
    return row;
  }
  audit(action: string, itemId: string, branchId: string, metadata: unknown = {}) {
    return this.db
      .prepare(
        `INSERT INTO audit_events(tenant_id,id,branch_id,actor_id,action,entity_type,entity_id,reason,correlation_id,metadata_json,created_at) VALUES(?,?,?,?,?,'MENU_IMAGE',?,'Menu image management',?,?,?)`,
      )
      .bind(
        this.actor.tenantId,
        crypto.randomUUID(),
        branchId || null,
        this.actor.id,
        action,
        itemId,
        crypto.randomUUID(),
        json(metadata),
        stamp(),
      );
  }
  async list(branchId: string) {
    this.require(permissions.menuImagesView);
    this.scope(branchId);
    const rows = await this.db
      .prepare(
        `SELECT id,name,category_code,description,payload_json FROM menu_catalog_items WHERE tenant_id=? AND active=1 AND (?='' OR EXISTS(SELECT 1 FROM menu_item_branch_settings b WHERE b.tenant_id=menu_catalog_items.tenant_id AND b.menu_item_id=menu_catalog_items.id AND b.branch_id=?)) ORDER BY category_code,name LIMIT 10000`,
      )
      .bind(this.actor.tenantId, branchId, branchId)
      .all<ItemRow>();
    const branches = await this.db
      .prepare(
        `SELECT bs.menu_item_id,b.id,b.name FROM menu_item_branch_settings bs JOIN branches b ON b.tenant_id=bs.tenant_id AND b.id=bs.branch_id WHERE bs.tenant_id=? AND b.active=1`,
      )
      .bind(this.actor.tenantId)
      .all<{ menu_item_id: string; id: string; name: string }>();
    const items: ImageMenuItem[] = (rows.results ?? []).map((row) => ({
      id: row.id,
      ...culinaryItem(row),
      ...effectiveMenuImage(JSON.parse(row.payload_json || "{}"), branchId),
      imageUrl: effectiveMenuImage(JSON.parse(row.payload_json || "{}"), branchId).imageUrl ?? null,
      branches: (branches.results ?? [])
        .filter(
          (b) =>
            b.menu_item_id === row.id &&
            (this.actor.branchScope.type === "ALL" || this.actor.assignedBranchIds.includes(b.id)),
        )
        .map(({ id, name }) => ({ id, name })),
    }));
    const searches = await this.db
      .prepare(
        `SELECT s.id,s.item_id,s.branch_id,s.query,s.status,s.candidates_json,s.error,s.created_at,
          CASE WHEN s.status='QUEUED' AND s.error IS NOT NULL THEN j.scheduled_at END AS retry_at
         FROM menu_image_searches s LEFT JOIN worker_jobs j ON j.tenant_id=s.tenant_id AND j.id=s.id
         WHERE s.tenant_id=? AND s.branch_id=? AND s.expires_at>? ORDER BY s.created_at DESC LIMIT 1000`,
      )
      .bind(this.actor.tenantId, branchId, stamp())
      .all<Omit<ImageSearch, "candidates"> & { candidates_json: string }>();
    const storage = await this.db
      .prepare(
        `SELECT COALESCE(SUM(size_bytes),0) AS bytes FROM stored_objects WHERE tenant_id=? AND status='ACTIVE' AND content_type LIKE 'image/%'`,
      )
      .bind(this.actor.tenantId)
      .first<{ bytes: number }>();
    const activity = await this.db
      .prepare(
        `SELECT a.id,a.action,a.entity_id,a.created_at,COALESCE(u.name,a.actor_id) AS actor_name FROM audit_events a LEFT JOIN users u ON u.tenant_id=a.tenant_id AND u.id=a.actor_id WHERE a.tenant_id=? AND a.entity_type='MENU_IMAGE' AND (a.branch_id=? OR (?='' AND a.branch_id IS NULL)) ORDER BY a.created_at DESC LIMIT 40`,
      )
      .bind(this.actor.tenantId, branchId, branchId)
      .all();
    const usage = await this.db
      .prepare(
        "SELECT status,COUNT(*) AS count FROM menu_image_searches WHERE tenant_id=? AND branch_id=? GROUP BY status",
      )
      .bind(this.actor.tenantId, branchId)
      .all();
    const platformAdmin = isPhotoAdmin(this.env, this.actor);
    const settings = await providerSettings(this.db);
    const providerUsage = platformAdmin
      ? await this.db
          .prepare(
            "SELECT CASE WHEN provider_key LIKE 'pexels:%' THEN 'pexels' ELSE provider_key END AS provider,period,request_count,blocked_until,remaining FROM menu_image_provider_usage WHERE period<>'lease' ORDER BY period DESC LIMIT 100",
          )
          .all()
      : undefined;
    const sharedStorage = platformAdmin
      ? await this.db
          .prepare(
            `SELECT COALESCE(SUM(size_bytes),0) AS bytes FROM stored_objects o WHERE EXISTS(
      SELECT 1 FROM menu_image_library l WHERE l.active=1 AND l.owner_tenant_id=o.tenant_id AND (l.object_id=o.id OR l.thumbnail_id=o.id))`,
          )
          .first<{ bytes: number }>()
      : undefined;
    return {
      items,
      searches: (searches.results ?? []).map(({ candidates_json, ...row }) => ({
        ...row,
        candidates: JSON.parse(String(candidates_json)),
      })),
      storageBytes: storage?.bytes ?? 0,
      activity: activity.results ?? [],
      usage: usage.results ?? [],
      ...(platformAdmin
        ? {
            providerUsage: providerUsage?.results ?? [],
            providerSettings: settings,
            sharedStorageBytes: sharedStorage?.bytes ?? 0,
          }
        : {}),
      providers: Object.fromEntries(
        settings.map((s) => [
          s.provider,
          s.enabled && (s.provider !== "pexels" || Boolean(this.env.PEXELS_API_KEY)),
        ]),
      ),
      enabled: this.env.SERAMET_MENU_IMAGES_ENABLED === "true",
      bulkLimit: limit(this.env.SERAMET_MENU_IMAGE_BULK_LIMIT, 200, 500),
    };
  }
  async queue(
    ids: string[],
    branchId: string,
    provider: ProviderFilter,
    query?: string,
    retryFailed = false,
  ) {
    this.require(permissions.menuImagesSearch);
    this.scope(branchId);
    if (ids.length > 1) this.require(permissions.menuImagesBulk);
    if (
      provider !== "auto" &&
      !(await providerSettings(this.db)).some((s) => s.provider === provider && s.enabled)
    )
      fail("This photo provider is disabled");
    if (this.env.SERAMET_MENU_IMAGES_ENABLED !== "true")
      fail("Photo sourcing is not enabled; complete the provider terms review first", 503);
    if (!this.env.SERAMET_WORK_QUEUE) fail("Background image processing is unavailable", 503);
    const unique = [...new Set(ids)];
    if (!unique.length || unique.length > limit(this.env.SERAMET_MENU_IMAGE_BULK_LIMIT, 200, 500))
      fail("Choose fewer menu items for this batch");
    await new DatabaseRateLimiter(this.db).consume(`menu-images:${this.actor.tenantId}`, {
      bucket: "image-batches",
      limit: 10,
      windowSeconds: 60,
    });
    const dictionary = { ...culinaryTerms };
    if (this.env.SERAMET_MENU_IMAGE_DICTIONARY) {
      const configured = JSON.parse(this.env.SERAMET_MENU_IMAGE_DICTIONARY) as Record<
        string,
        unknown
      >;
      for (const [key, value] of Object.entries(configured))
        if (typeof value === "string") dictionary[key.toLowerCase()] = value.slice(0, 200);
    }
    const accepted: string[] = [];
    // Validate the complete scope before enqueueing any member of the batch.
    const items: ItemRow[] = [];
    for (const id of unique) items.push(await this.item(id, branchId));
    for (const item of items) {
      await this.db
        .prepare(
          "UPDATE menu_image_searches SET status='FAILED',error='Search expired; retry the item',updated_at=? WHERE tenant_id=? AND item_id=? AND branch_id=? AND expires_at<=? AND status IN ('QUEUED','SEARCHING')",
        )
        .bind(stamp(), this.actor.tenantId, item.id, branchId, stamp())
        .run();
      const existing = await this.db
        .prepare(
          `SELECT id,query,provider,status FROM menu_image_searches WHERE tenant_id=? AND item_id=? AND branch_id=? AND expires_at>? ORDER BY created_at DESC LIMIT 1`,
        )
        .bind(this.actor.tenantId, item.id, branchId, stamp())
        .first<Pick<SearchRow, "id" | "query" | "provider" | "status">>();
      if (retryFailed && existing?.status !== "FAILED") continue;
      if (existing && ["QUEUED", "SEARCHING"].includes(existing.status)) {
        accepted.push(existing.id);
        continue;
      }
      const id = crypto.randomUUID(),
        time = stamp();
      const searchQuery =
        retryFailed && existing
          ? existing.query
          : query?.trim() || buildPhotoQuery(culinaryItem(item), dictionary);
      const selectedProvider = retryFailed && existing ? existing.provider : provider;
      // The free providers allow about five searches a minute, and other work shares this queue.
      const delaySeconds = accepted.length * 10;
      const scheduled = after(delaySeconds * 1000);
      await this.db.batch([
        this.db
          .prepare(
            `INSERT INTO menu_image_searches(tenant_id,id,item_id,branch_id,query,provider,status,created_by,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,'QUEUED',?,?,?,?)`,
          )
          .bind(
            this.actor.tenantId,
            id,
            item.id,
            branchId,
            searchQuery,
            selectedProvider,
            this.actor.id,
            time,
            time,
            after(86400000),
          ),
        this.db
          .prepare(
            `INSERT INTO worker_jobs(tenant_id,id,branch_id,job_type,payload_json,idempotency_key,correlation_id,status,attempt_count,max_attempts,scheduled_at,created_at,updated_at) VALUES(?,?,?,'MENU_IMAGE_SEARCH',?,?,?,'PENDING',0,5,?,?,?)`,
          )
          .bind(
            this.actor.tenantId,
            id,
            branchId || null,
            json({ searchId: id }),
            `menu-image:${id}`,
            id,
            scheduled,
            time,
            time,
          ),
        this.audit("MENU_IMAGE_SEARCH_QUEUED", item.id, branchId, {
          searchId: id,
          query: searchQuery,
          provider: selectedProvider,
        }),
      ]);
      // A failed send leaves a durable PENDING worker for the existing scheduler to recover.
      await this.env.SERAMET_WORK_QUEUE.send(
        { kind: "worker-job", tenantId: this.actor.tenantId, jobId: id, correlationId: id },
        { contentType: "json", delaySeconds },
      ).catch(() => undefined);
      accepted.push(id);
    }
    return { ids: accepted };
  }
  async decision(id: string, branchId: string, status: "CANCELLED" | "REJECTED") {
    this.require(permissions.menuImagesSearch);
    this.scope(branchId);
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE menu_image_searches SET status=?,updated_at=? WHERE tenant_id=? AND id=? AND branch_id=? AND status<>'APPROVED'`,
        )
        .bind(status, stamp(), this.actor.tenantId, id, branchId),
      this.audit(`MENU_IMAGE_${status}`, id, branchId),
    ]);
  }
  async cancelPending(branchId: string) {
    this.require(permissions.menuImagesSearch);
    this.require(permissions.menuImagesBulk);
    this.scope(branchId);
    const result = await this.db.batch([
      this.db
        .prepare(
          "UPDATE menu_image_searches SET status='CANCELLED',updated_at=? WHERE tenant_id=? AND branch_id=? AND status IN ('QUEUED','SEARCHING')",
        )
        .bind(stamp(), this.actor.tenantId, branchId),
      this.audit("MENU_IMAGE_BATCH_CANCELLED", crypto.randomUUID(), branchId),
    ]);
    return { cancelled: result[0]?.meta?.changes ?? 0 };
  }
  async history(itemId: string, branchId: string) {
    this.require(permissions.menuImagesView);
    await this.item(itemId, branchId);
    const rows = await this.db
      .prepare(
        `SELECT id,item_id,branch_id,metadata_json,approved_by,created_at,action FROM menu_image_history WHERE tenant_id=? AND item_id=? AND branch_id=? ORDER BY created_at DESC LIMIT 100`,
      )
      .bind(this.actor.tenantId, itemId, branchId)
      .all<Record<string, unknown>>();
    return (rows.results ?? []).map(({ metadata_json, ...row }) => ({
      ...row,
      ...JSON.parse(String(metadata_json)),
    }));
  }
  async store(bytes: Uint8Array, contentType: string) {
    if (!this.env.SERAMET_OBJECTS) fail("Photo storage is unavailable", 503);
    validatePhoto(bytes, contentType);
    const release = await leaseResource(this.env, `storage:${this.actor.tenantId}`, 120000);
    try {
      const checksum = await hash(bytes);
      const duplicate = await this.db
        .prepare(
          `SELECT id FROM stored_objects WHERE tenant_id=? AND checksum_sha256=? AND object_class='PUBLIC_ASSET' AND status='ACTIVE'`,
        )
        .bind(this.actor.tenantId, checksum)
        .first<{ id: string }>();
      if (duplicate) return duplicate.id;
      const used = await this.db
        .prepare(
          `SELECT COALESCE(SUM(size_bytes),0) AS bytes FROM stored_objects WHERE tenant_id=? AND status='ACTIVE' AND content_type LIKE 'image/%'`,
        )
        .bind(this.actor.tenantId)
        .first<{ bytes: number }>();
      if (
        (used?.bytes ?? 0) + bytes.byteLength >
        limit(this.env.SERAMET_MENU_IMAGE_STORAGE_MB, 100, 1000) * 1024 * 1024
      )
        fail("Menu photo storage allowance reached", 429);
      const extension =
        contentType === "image/jpeg" ? "jpg" : contentType === "image/png" ? "png" : "webp";
      const object = await new TenantObjectStorage(this.db, this.env.SERAMET_OBJECTS).store({
        tenantId: this.actor.tenantId,
        actorId: this.actor.id,
        objectClass: "PUBLIC_ASSET",
        fileName: `menu-photo.${extension}`,
        contentType,
        bytes: new Uint8Array(bytes).buffer,
      });
      return object.id;
    } finally {
      await release();
    }
  }
  async approve(
    searchId: string,
    candidateId: string,
    branchId: string,
    expectedImage: string | null,
    replace: boolean,
  ) {
    this.require(permissions.menuImagesApprove);
    this.scope(branchId);
    const search = await this.db
      .prepare(`SELECT * FROM menu_image_searches WHERE tenant_id=? AND id=? AND branch_id=?`)
      .bind(this.actor.tenantId, searchId, branchId)
      .first<SearchRow>();
    if (!search || search.status !== "REVIEW" || search.expires_at <= stamp())
      fail("Search expired or no longer awaiting approval", 409);
    let candidate = (JSON.parse(search.candidates_json) as PhotoCandidate[]).find(
      (photo) => photo.id === candidateId,
    );
    if (!candidate) fail("Choose a candidate from this search");
    const item = await this.item(search.item_id, branchId);
    const current = effectiveMenuImage(JSON.parse(item.payload_json), branchId);
    if ((current.imageUrl ?? null) !== expectedImage)
      fail("Photo changed since review. Reload before applying", 409);
    if (current.imageUrl) {
      this.require(permissions.menuImagesReplace);
      if (!replace) fail("Explicit replacement approval is required", 409);
    }
    // Shared records contain only verified external photos. Never read another
    // tenant's upload/history to resolve a candidate supplied by a browser.
    if (candidate.libraryId) {
      const shared = await libraryEntry(this.db, candidate.libraryId);
      if (!shared) fail("Shared photograph is unavailable; search again", 409);
      const verified = libraryCandidate(shared);
      return this.assign(
        search.item_id,
        branchId,
        null,
        null,
        {
          ...verified,
          representative: true,
        },
        expectedImage,
        replace,
        "APPROVED",
        { candidate: verified, searchId, libraryId: shared.id },
      );
    }
    if (
      !(await providerSettings(this.db)).some(
        (s) => s.provider === candidate!.provider && s.enabled,
      )
    )
      fail("This photo provider was disabled; search again", 409);
    // Serialize a canonical source across businesses, including download and publication.
    const sourceKey = candidate.commonsPageId ? `commons:${candidate.commonsPageId}` : candidate.id;
    const releaseSource = await leaseResource(this.env, `photo-source:${sourceKey}`, 120000);
    try {
      const shared = await this.db
        .prepare("SELECT id FROM menu_image_library WHERE source_key=? AND active=1")
        .bind(sourceKey)
        .first<{ id: string }>();
      if (shared) {
        const entry = await libraryEntry(this.db, shared.id);
        if (entry) {
          const verified = libraryCandidate(entry);
          return this.assign(
            search.item_id,
            branchId,
            null,
            null,
            { ...verified, representative: true },
            expectedImage,
            replace,
            "APPROVED",
            { candidate: verified, searchId, libraryId: entry.id },
          );
        }
      }
      const reused = await this.db
        .prepare(
          `SELECT h.object_id,h.thumbnail_id FROM menu_image_history h JOIN stored_objects o ON o.tenant_id=h.tenant_id AND o.id=h.object_id WHERE h.tenant_id=? AND json_extract(h.metadata_json,'$.provenance.candidate.id')=? AND o.status='ACTIVE' ORDER BY h.created_at DESC LIMIT 1`,
        )
        .bind(this.actor.tenantId, candidate.id)
        .first<{ object_id: string; thumbnail_id: string | null }>();
      let thumbnailUrl = candidate.thumbnailUrl;
      if (candidate.provider === "commons" || candidate.provider === "openverse") {
        const release = await leaseProvider(this.env, "commons");
        try {
          await reserveProvider(this.env, "commons");
          const metadata = await searchPhotoProvider("commons", "", {
            fetcher: this.fetcher,
            contact: this.env.SERAMET_WIKIMEDIA_CONTACT,
            commonsPageId: candidate.commonsPageId ?? candidate.providerId,
          });
          const verified = metadata.photos[0];
          if (
            !verified ||
            !sameCommonsOriginal(verified.originalImageUrl, candidate.originalImageUrl) ||
            verified.licenseUrl.replace(/\/$/, "") !== candidate.licenseUrl.replace(/\/$/, "")
          )
            fail("Photo licence or source changed; search again before approving", 409);
          candidate = {
            ...verified,
            id: candidate.id,
            provider: candidate.provider,
            providerId: candidate.providerId,
            discoveredVia: candidate.discoveredVia,
            attribution:
              verified.attribution +
              (candidate.provider === "openverse" ? " Discovered through Openverse." : ""),
          };
          await reserveProvider(this.env, "commons");
          const small = await searchPhotoProvider("commons", "", {
            fetcher: this.fetcher,
            contact: this.env.SERAMET_WIKIMEDIA_CONTACT,
            commonsPageId: verified.providerId,
            thumbnailSize: 300,
          });
          const thumb = small.photos[0];
          if (
            !thumb ||
            thumb.licenseUrl !== verified.licenseUrl ||
            !sameCommonsOriginal(thumb.originalImageUrl, verified.originalImageUrl)
          )
            fail("Photo licence changed during verification", 409);
          thumbnailUrl = thumb.imageUrl;
        } finally {
          await release();
        }
      }
      const credit: ImageCredit = {
        sourceUrl: candidate.sourceUrl,
        photographer: candidate.photographer,
        license: candidate.license,
        licenseUrl: candidate.licenseUrl,
        attribution: candidate.attribution,
        provider: candidate.provider,
        representative: true,
      };
      if (reused)
        return this.assign(
          search.item_id,
          branchId,
          reused.object_id,
          reused.thumbnail_id,
          credit,
          expectedImage,
          replace,
          "APPROVED",
          { candidate, query: search.query, searchId },
        );
      // The download target comes exclusively from saved, validated provider metadata.
      const photo = await downloadPhoto(candidate.imageUrl, candidate.provider, this.fetcher);
      const objectId = await this.store(photo.bytes, photo.contentType);
      const thumbnail =
        thumbnailUrl === candidate.imageUrl
          ? photo
          : await downloadPhoto(thumbnailUrl, candidate.provider, this.fetcher);
      const thumbnailId =
        thumbnailUrl === candidate.imageUrl
          ? objectId
          : await this.store(thumbnail.bytes, thumbnail.contentType);
      const result = await this.assign(
        search.item_id,
        branchId,
        objectId,
        thumbnailId,
        credit,
        expectedImage,
        replace,
        "APPROVED",
        { candidate, query: search.query, searchId },
      );
      if (candidate.provider !== "pexels") {
        const libraryId = crypto.randomUUID();
        await this.db
          .prepare(
            `INSERT INTO menu_image_library(id,source_key,candidate_json,owner_tenant_id,object_id,thumbnail_id,verified_at,created_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source_key) DO NOTHING`,
          )
          .bind(
            libraryId,
            sourceKey,
            json(candidate),
            this.actor.tenantId,
            objectId,
            thumbnailId,
            stamp(),
            stamp(),
          )
          .run();
      }
      return result;
    } finally {
      await releaseSource();
    }
  }
  async upload(
    itemId: string,
    branchId: string,
    bytes: Uint8Array,
    type: string,
    thumb: Uint8Array,
    thumbType: string,
    expected: string | null,
    replace: boolean,
  ) {
    this.require(permissions.menuImagesUpload);
    this.require(permissions.menuImagesApprove);
    const current = effectiveMenuImage(
      JSON.parse((await this.item(itemId, branchId)).payload_json || "{}"),
      branchId,
    );
    if ((current.imageUrl ?? null) !== expected)
      fail("Photo changed since review. Reload before uploading", 409);
    if (current.imageUrl) {
      this.require(permissions.menuImagesReplace);
      if (!replace) fail("Explicit replacement approval is required", 409);
    }
    const object = await this.store(bytes, type),
      thumbnail = await this.store(thumb, thumbType);
    return this.assign(
      itemId,
      branchId,
      object,
      thumbnail,
      undefined,
      expected,
      replace,
      "UPLOADED",
    );
  }
  async remove(itemId: string, branchId: string, expected: string | null) {
    this.require(permissions.menuImagesDelete);
    return this.assign(itemId, branchId, null, null, undefined, expected, true, "REMOVED");
  }
  async restore(itemId: string, branchId: string, historyId: string, expected: string | null) {
    this.require(permissions.menuImagesReplace);
    this.require(permissions.menuImagesApprove);
    const row = await this.db
      .prepare(
        `SELECT object_id,thumbnail_id,metadata_json FROM menu_image_history WHERE tenant_id=? AND id=? AND item_id=? AND branch_id=?`,
      )
      .bind(this.actor.tenantId, historyId, itemId, branchId)
      .first<{ object_id: string | null; thumbnail_id: string | null; metadata_json: string }>();
    const metadata = row ? JSON.parse(row.metadata_json) : {};
    if (!row || (!row.object_id && !metadata.libraryId))
      fail("This history entry has no restorable stored photograph");
    return this.assign(
      itemId,
      branchId,
      row.object_id,
      row.thumbnail_id,
      JSON.parse(row.metadata_json).credit as ImageCredit | undefined,
      expected,
      true,
      "RESTORED",
      { historyId, libraryId: metadata.libraryId },
    );
  }
  private async assign(
    itemId: string,
    branchId: string,
    objectId: string | null,
    thumbnailId: string | null,
    credit: ImageCredit | undefined,
    expected: string | null,
    replace: boolean,
    action: string,
    provenance: Record<string, unknown> = {},
  ) {
    const item = await this.item(itemId, branchId);
    const payload = JSON.parse(item.payload_json || "{}") as Record<string, unknown>;
    const old = effectiveMenuImage(payload, branchId);
    if ((old.imageUrl ?? null) !== expected)
      fail("Photo changed since review. Reload before applying", 409);
    if (old.imageUrl && action !== "REMOVED") {
      this.require(permissions.menuImagesReplace);
      if (!replace) fail("Explicit replacement approval is required", 409);
    }
    const tenant = await this.db
      .prepare("SELECT slug FROM tenants WHERE id=?")
      .bind(this.actor.tenantId)
      .first<{ slug: string }>();
    if (!tenant) fail("Restaurant is unavailable", 404);
    for (const id of [objectId, thumbnailId].filter(Boolean)) {
      const valid = await this.db
        .prepare(
          `SELECT id FROM stored_objects WHERE tenant_id=? AND id=? AND object_class='PUBLIC_ASSET' AND status='ACTIVE' AND content_type LIKE 'image/%'`,
        )
        .bind(this.actor.tenantId, id)
        .first();
      if (!valid) fail("Photo is no longer available", 409);
    }
    const url = (id: string) =>
      `/api/seramet/public/assets/${encodeURIComponent(tenant.slug)}/${encodeURIComponent(id)}`;
    const sharedId =
      typeof provenance["libraryId"] === "string" ? provenance["libraryId"] : undefined;
    if (sharedId && !(await libraryEntry(this.db, sharedId)))
      fail("Shared photograph is unavailable", 409);
    const next: ImageAssignment = sharedId
      ? {
          libraryId: sharedId,
          imageUrl: sharedPhotoUrl(sharedId),
          thumbnailUrl: sharedPhotoUrl(sharedId, true),
          imageCredit: credit,
        }
      : objectId
        ? {
            imageUrl: url(objectId),
            imageObjectId: objectId,
            ...(thumbnailId
              ? { thumbnailUrl: url(thumbnailId), thumbnailObjectId: thumbnailId }
              : {}),
            ...(credit ? { imageCredit: credit } : {}),
          }
        : {};
    if (branchId)
      payload["branchImages"] = {
        ...((payload["branchImages"] as Record<string, unknown>) ?? {}),
        [branchId]: next,
      };
    else {
      delete payload["imageUrl"];
      delete payload["imageObjectId"];
      delete payload["thumbnailUrl"];
      delete payload["thumbnailObjectId"];
      delete payload["imageCredit"];
      delete payload["libraryId"];
      Object.assign(payload, next);
    }
    const time = stamp(),
      historyId = crypto.randomUUID();
    const history = (id: string, assignment: ImageAssignment, what: string, source: unknown) =>
      this.db
        .prepare(
          `INSERT INTO menu_image_history(tenant_id,id,item_id,branch_id,object_id,thumbnail_id,metadata_json,approved_by,created_at,action) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM menu_catalog_items WHERE tenant_id=? AND id=? AND payload_json=?) AND (?='' OR EXISTS(SELECT 1 FROM menu_image_searches WHERE tenant_id=? AND id=? AND status='REVIEW' AND expires_at>?))`,
        )
        .bind(
          this.actor.tenantId,
          id,
          itemId,
          branchId,
          assignment.imageObjectId ?? null,
          assignment.thumbnailObjectId ?? null,
          json({
            imageUrl: assignment.imageUrl ?? null,
            thumbnailUrl: assignment.thumbnailUrl,
            credit: assignment.imageCredit,
            libraryId: assignment.libraryId,
            provenance: source,
          }),
          this.actor.id,
          time,
          what,
          this.actor.tenantId,
          itemId,
          item.payload_json,
          provenance["searchId"] ?? "",
          this.actor.tenantId,
          provenance["searchId"] ?? "",
          time,
        );
    const batch = [
      history(crypto.randomUUID(), old, "PREVIOUS", {}),
      history(historyId, next, action, provenance),
      this.db
        .prepare(
          "UPDATE menu_catalog_items SET payload_json=?,updated_at=? WHERE tenant_id=? AND id=? AND payload_json=? AND EXISTS(SELECT 1 FROM menu_image_history WHERE tenant_id=? AND id=?)",
        )
        .bind(
          json(payload),
          time,
          this.actor.tenantId,
          itemId,
          item.payload_json,
          this.actor.tenantId,
          historyId,
        ),
      this.db
        .prepare(
          `INSERT INTO audit_events(tenant_id,id,branch_id,actor_id,action,entity_type,entity_id,reason,correlation_id,metadata_json,created_at) SELECT ?,?,?,?,?,'MENU_IMAGE',?,'Menu photo assignment',?,?,? WHERE EXISTS(SELECT 1 FROM menu_image_history WHERE tenant_id=? AND id=?)`,
        )
        .bind(
          this.actor.tenantId,
          crypto.randomUUID(),
          branchId || null,
          this.actor.id,
          `MENU_IMAGE_${action}`,
          itemId,
          historyId,
          json({ historyId, objectId }),
          time,
          this.actor.tenantId,
          historyId,
        ),
    ];
    if (provenance["searchId"])
      batch.push(
        this.db
          .prepare(
            `UPDATE menu_image_searches SET status='APPROVED',updated_at=? WHERE tenant_id=? AND id=? AND EXISTS(SELECT 1 FROM menu_image_history WHERE tenant_id=? AND id=?)`,
          )
          .bind(time, this.actor.tenantId, provenance["searchId"], this.actor.tenantId, historyId),
      );
    const result = await this.db.batch(batch);
    if (!result[2]?.meta?.changes) fail("Menu changed during approval. Reload and try again", 409);
    await invalidateAuthoritativeConfiguration(this.db, this.actor.tenantId);
    return { imageUrl: next.imageUrl ?? null, historyId };
  }
}

async function providerIdentity(env: SerametEnv, provider: PhotoProvider) {
  return provider === "pexels" ? `pexels:${await hash(env.PEXELS_API_KEY ?? "missing")}` : provider;
}
async function leaseProvider(env: SerametEnv, provider: PhotoProvider) {
  return leaseResource(env, await providerIdentity(env, provider), 30000);
}
async function leaseResource(env: SerametEnv, key: string, duration: number) {
  const token = crypto.randomUUID();
  const acquired = await env
    .SERAMET_DB!.prepare(
      `INSERT INTO menu_image_provider_usage(provider_key,period,request_count,remaining,blocked_until) VALUES(?,'lease',0,?,?) ON CONFLICT(provider_key,period) DO UPDATE SET remaining=excluded.remaining,blocked_until=excluded.blocked_until WHERE menu_image_provider_usage.blocked_until<=? RETURNING remaining`,
    )
    .bind(key, token, after(duration), stamp())
    .first<{ remaining: string }>();
  if (acquired?.remaining !== token)
    throw new PhotoProviderError("Another image operation is in progress; retry shortly", 503, 15);
  return () =>
    env
      .SERAMET_DB!.prepare(
        "UPDATE menu_image_provider_usage SET blocked_until=? WHERE provider_key=? AND period='lease' AND remaining=?",
      )
      .bind(stamp(), key, token)
      .run();
}
async function reserveProvider(env: SerametEnv, provider: PhotoProvider, tenantId?: string) {
  const key = await providerIdentity(env, provider);
  const db = env.SERAMET_DB!;
  const reserve = async (connection: D1Database) => {
    await reservePhotoRequest(connection, env, provider, key, tenantId);
  };
  // Roll back every window together if any limit rejects the request.
  if (db.transaction) await db.transaction(reserve);
  else await reserve(db);
  return key;
}
class DailyPhotoLimit extends PhotoProviderError {}
async function reservePhotoRequest(
  db: D1Database,
  env: SerametEnv,
  provider: PhotoProvider,
  key: string,
  tenantId?: string,
) {
  const time = stamp();
  const state = await db
    .prepare(
      "SELECT blocked_until FROM menu_image_provider_usage WHERE provider_key=? AND period='state'",
    )
    .bind(key)
    .first<{ blocked_until: string | null }>();
  if (state?.blocked_until && state.blocked_until > time)
    throw new PhotoProviderError(
      "Provider is cooling down",
      429,
      secondsUntil(Date.parse(state.blocked_until)),
    );
  const periods =
    provider === "pexels"
      ? [
          { period: time.slice(0, 13), cap: limit(env.SERAMET_PEXELS_HOURLY_LIMIT, 200, 100000) },
          {
            period: time.slice(0, 7),
            cap: limit(env.SERAMET_PEXELS_MONTHLY_LIMIT, 20000, 1000000),
          },
        ]
      : provider === "openverse"
        ? [
            { period: time.slice(0, 16), cap: limit(env.SERAMET_OPENVERSE_MINUTE_LIMIT, 5, 100) },
            { period: time.slice(0, 10), cap: limit(env.SERAMET_OPENVERSE_DAILY_LIMIT, 100, 1000) },
          ]
        : [{ period: time.slice(0, 16), cap: 30 }];
  for (const { period, cap } of periods) {
    const row = await db
      .prepare(
        `INSERT INTO menu_image_provider_usage(provider_key,period,request_count) VALUES(?,?,1) ON CONFLICT(provider_key,period) DO UPDATE SET request_count=menu_image_provider_usage.request_count+1 WHERE menu_image_provider_usage.request_count<? RETURNING request_count`,
      )
      .bind(key, period, cap)
      .first<{ request_count: number }>();
    if (!row) {
      const now = new Date(time);
      const reset =
        period.length === 7
          ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)
          : period.length === 10
            ? now.setUTCHours(24, 0, 0, 0)
            : period.length === 13
              ? now.setUTCMinutes(60, 0, 0)
              : now.setUTCSeconds(60, 0);
      throw new PhotoProviderError("Shared photo limit reached", 429, secondsUntil(reset));
    }
  }
  if (!tenantId) return;
  try {
    await new DatabaseRateLimiter(db).consume(`menu-image:${tenantId}`, {
      bucket: "daily-photos",
      limit: limit(env.SERAMET_MENU_IMAGE_BUSINESS_DAILY_LIMIT, 250, 5000),
      windowSeconds: 86400,
    });
  } catch (error) {
    if (!(error instanceof ServerOperationError) || error.status !== 429) throw error;
    throw new DailyPhotoLimit(
      "Daily photo search limit reached",
      429,
      secondsUntil(new Date(time).setUTCHours(24, 0, 0, 0)),
    );
  }
}
function secondsUntil(reset: number) {
  return Math.max(1, Math.ceil((reset - Date.now()) / 1000));
}
export async function runMenuImageSearch(
  env: SerametEnv,
  tenantId: string,
  searchId: string,
  fetcher: typeof fetch = fetch,
) {
  const db = env.SERAMET_DB!;
  const search = await db
    .prepare("SELECT * FROM menu_image_searches WHERE tenant_id=? AND id=?")
    .bind(tenantId, searchId)
    .first<SearchRow>();
  if (
    !search ||
    ["CANCELLED", "REJECTED", "APPROVED", "REVIEW", "NO_MATCH"].includes(search.status)
  )
    return;
  if (env.SERAMET_MENU_IMAGES_ENABLED !== "true") throw new Error("Photo sourcing is disabled");
  if (search.expires_at <= stamp()) {
    await db
      .prepare(
        "UPDATE menu_image_searches SET status='FAILED',error='Search expired; retry the item',updated_at=? WHERE tenant_id=? AND id=?",
      )
      .bind(stamp(), tenantId, searchId)
      .run();
    return;
  }
  const claim = await db
    .prepare(
      `UPDATE menu_image_searches SET status='SEARCHING',error=NULL,updated_at=? WHERE tenant_id=? AND id=?
       AND status IN ('QUEUED','FAILED','SEARCHING') AND NOT EXISTS (
        SELECT 1 FROM menu_image_searches newer WHERE newer.tenant_id=menu_image_searches.tenant_id
        AND newer.branch_id=menu_image_searches.branch_id AND newer.item_id=menu_image_searches.item_id
        AND newer.created_at>menu_image_searches.created_at)`,
    )
    .bind(stamp(), tenantId, searchId)
    .run();
  if (!claim.meta?.changes) return;
  const item = await db
    .prepare(
      "SELECT name,category_code,description,payload_json FROM menu_catalog_items WHERE tenant_id=? AND id=? AND active=1",
    )
    .bind(tenantId, search.item_id)
    .first<ItemRow>();
  if (!item) throw new Error("Menu item no longer exists");
  let photos: PhotoCandidate[] = [],
    succeeded = false;
  let error = "No suitable photographs found";
  let retryable = false;
  let providerFailed = false;
  let dailyLimitReached = false;
  let wait: { seconds: number; reason: string } | undefined;
  try {
    photos = (await searchLibrary(db, culinaryItem(item), search.query)).filter(
      (photo) => search.provider === "auto" || photo.provider === search.provider,
    );
    succeeded = photos.length > 0;
    const providers = (await providerSettings(db))
      .filter(
        (s) =>
          s.enabled &&
          (search.provider === "auto" || search.provider === s.provider) &&
          ["openverse", "commons", "pexels"].includes(s.provider),
      )
      .map((s) => s.provider as PhotoProvider);
    for (const provider of providers) {
      if (
        search.provider === "auto" &&
        (photos.some((photo) => photo.libraryId) || photos.length >= 3)
      )
        break;
      if (provider === "pexels" && !env.PEXELS_API_KEY) {
        error = "Pexels API key is not configured";
        continue;
      }
      // Both indexes can exclude a dish when every regional/ingredient term
      // must match. Keep those for ranking and preserve edited provider queries.
      const providerQuery =
        (provider === "openverse" || provider === "commons") &&
        search.provider === "auto" &&
        search.query === buildPhotoQuery(culinaryItem(item)) &&
        item.name.trim()
          ? item.name.trim().slice(0, 200)
          : search.query;
      const key = `${provider}:${await hash(providerQuery.toLowerCase().trim())}`;
      const cached = await db
        .prepare(
          "SELECT candidates_json FROM menu_image_cache WHERE tenant_id=? AND cache_key=? AND expires_at>?",
        )
        .bind(tenantId, key, stamp())
        .first<{ candidates_json: string }>();
      if (cached) {
        photos = rankPhotos(culinaryItem(item), search.query, [
          ...photos,
          ...(JSON.parse(cached.candidates_json) as PhotoCandidate[]),
        ]);
        succeeded = true;
      } else {
        // The daily limit applies to every provider, but cached alternatives remain usable.
        if (dailyLimitReached) continue;
        let providerKey = "";
        let release: (() => Promise<unknown>) | undefined;
        try {
          release = await leaseProvider(env, provider);
          const completed = await db
            .prepare(
              "SELECT candidates_json FROM menu_image_cache WHERE tenant_id=? AND cache_key=? AND expires_at>?",
            )
            .bind(tenantId, key, stamp())
            .first<{ candidates_json: string }>();
          if (completed) {
            photos = rankPhotos(culinaryItem(item), search.query, [
              ...photos,
              ...(JSON.parse(completed.candidates_json) as PhotoCandidate[]),
            ]);
            succeeded = true;
            if (photos.length >= 3) break;
            continue;
          }
          providerKey = await reserveProvider(env, provider, tenantId);
          const result = await searchPhotoProvider(provider, providerQuery, {
            apiKey: env.PEXELS_API_KEY,
            accessToken: env.OPENVERSE_ACCESS_TOKEN,
            fetcher,
            contact: env.SERAMET_WIKIMEDIA_CONTACT,
          });
          await db
            .prepare(
              `INSERT INTO menu_image_cache(tenant_id,cache_key,candidates_json,expires_at) VALUES(?,?,?,?) ON CONFLICT(tenant_id,cache_key) DO UPDATE SET candidates_json=excluded.candidates_json,expires_at=excluded.expires_at`,
            )
            .bind(tenantId, key, json(result.photos), after(86400000))
            .run();
          photos = rankPhotos(culinaryItem(item), search.query, [...photos, ...result.photos]);
          succeeded = true;
          await db
            .prepare(
              `INSERT INTO menu_image_provider_usage(provider_key,period,request_count,remaining) VALUES(?,'state',0,?) ON CONFLICT(provider_key,period) DO UPDATE SET remaining=excluded.remaining`,
            )
            .bind(providerKey, result.remaining)
            .run();
        } catch (cause) {
          providerFailed = true;
          retryable ||= !(cause instanceof PhotoProviderError) || cause.status >= 500;
          error = cause instanceof Error ? cause.message : "Photo search failed";
          const delay =
            cause instanceof PhotoProviderError && [429, 503].includes(cause.status)
              ? cause.retryAfterSeconds
              : cause instanceof DatabaseSerializationError
                ? 15
                : 0;
          dailyLimitReached = cause instanceof DailyPhotoLimit;
          if (delay && (dailyLimitReached || !wait || delay < wait.seconds)) {
            wait = {
              seconds: delay,
              reason: cause instanceof DatabaseSerializationError ? "Photo search is busy" : error,
            };
          }
          if (
            providerKey &&
            cause instanceof PhotoProviderError &&
            [401, 403, 429, 503].includes(cause.status)
          )
            await db
              .prepare(
                `INSERT INTO menu_image_provider_usage(provider_key,period,request_count,blocked_until) VALUES(?,'state',0,?) ON CONFLICT(provider_key,period) DO UPDATE SET blocked_until=excluded.blocked_until`,
              )
              .bind(
                providerKey,
                after(
                  (cause.status === 401 || cause.status === 403 ? 3600 : cause.retryAfterSeconds) *
                    1000,
                ),
              )
              .run();
        } finally {
          await release?.();
        }
      }
      if (photos.length >= 3) break;
    }
    if (!photos.length && wait) {
      // Scatter wake-ups after a shared reset. Waiting for capacity is not a failed attempt.
      const spread = Math.min(900, Math.max(60, wait.seconds));
      const retryAt = Date.now() + (wait.seconds + Math.floor(Math.random() * spread)) * 1000;
      const deadline = Date.parse(search.created_at) + 7 * 86400000;
      if (retryAt < deadline) {
        const scheduled = new Date(retryAt).toISOString();
        const expires = new Date(retryAt + 86400000).toISOString();
        await db.batch([
          db
            .prepare(
              `UPDATE menu_image_searches SET status='QUEUED',error=?,updated_at=?,expires_at=?
              WHERE tenant_id=? AND id=? AND status='SEARCHING'`,
            )
            .bind(wait.reason, stamp(), expires, tenantId, searchId),
          db
            .prepare(
              `UPDATE worker_jobs SET attempt_count=CASE WHEN status='RUNNING' AND attempt_count>0 THEN attempt_count-1 ELSE attempt_count END,
              status='RETRY_PENDING',scheduled_at=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=?
              WHERE tenant_id=? AND id=? AND job_type='MENU_IMAGE_SEARCH' AND status IN ('RUNNING','PENDING','RETRY_PENDING')`,
            )
            .bind(scheduled, stamp(), tenantId, searchId),
        ]);
        return { deferredUntil: scheduled };
      }
      retryable = false;
      error = "Photo search paused too long; retry later or upload a photo";
    }
    await db
      .prepare(
        "UPDATE menu_image_searches SET status=?,candidates_json=?,error=?,updated_at=? WHERE tenant_id=? AND id=? AND status='SEARCHING'",
      )
      .bind(
        photos.length ? "REVIEW" : succeeded && !providerFailed ? "NO_MATCH" : "FAILED",
        json(photos),
        photos.length
          ? null
          : succeeded && !providerFailed
            ? "No suitable photographs; try another query or upload"
            : error,
        stamp(),
        tenantId,
        searchId,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO audit_events(tenant_id,id,branch_id,actor_id,action,entity_type,entity_id,reason,correlation_id,metadata_json,created_at) VALUES(?,?,?,?,'MENU_IMAGE_SEARCH_FINISHED','MENU_IMAGE',?,'Provider search',?,?,?)`,
      )
      .bind(
        tenantId,
        crypto.randomUUID(),
        search.branch_id || null,
        search.created_by,
        search.item_id,
        searchId,
        json({ searchId, matches: photos.length, succeeded }),
        stamp(),
      )
      .run();
    // Metadata only; approved image history and referenced files are never removed here.
    await db
      .prepare("DELETE FROM menu_image_cache WHERE tenant_id=? AND expires_at<?")
      .bind(tenantId, stamp())
      .run();
    if (!photos.length && retryable)
      throw new Error("Photo providers temporarily unavailable; queued retry");
    await db
      .prepare(
        "UPDATE menu_image_searches SET candidates_json='[]' WHERE tenant_id=? AND expires_at<? AND candidates_json<>'[]' AND status NOT IN ('QUEUED','SEARCHING')",
      )
      .bind(tenantId, stamp())
      .run();
    return;
  } catch (cause) {
    await db
      .prepare(
        "UPDATE menu_image_searches SET status='FAILED',error='Search interrupted; retry this item',updated_at=? WHERE tenant_id=? AND id=? AND status='SEARCHING'",
      )
      .bind(stamp(), tenantId, searchId)
      .run();
    throw cause;
  }
}
