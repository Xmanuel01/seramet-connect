import type { SerametEnv, ServerActor } from "@/lib/seramet-auth";
import type { D1Database } from "@/server/database/d1";
import { permissions } from "@/platform/permissions";
import { TenantObjectStorage } from "@/server/object-storage";
import { rankPhotos } from "./matching";
import type { CulinaryItem, PhotoCandidate, ProviderSetting } from "./types";

export const sharedPhotoUrl = (id: string, thumbnail = false) =>
  `/api/seramet/menu-images/shared/${encodeURIComponent(id)}${thumbnail ? "?thumbnail=1" : ""}`;
export function isPhotoAdmin(env: SerametEnv, actor: ServerActor) {
  return (
    actor.permissions.includes(permissions.menuImagesPlatform) &&
    (env.SERAMET_PLATFORM_ADMINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .includes(`${actor.tenantId}:${actor.id}`)
  );
}
export async function providerSettings(db: D1Database): Promise<ProviderSetting[]> {
  const rows = await db
    .prepare(
      "SELECT provider,enabled,priority FROM menu_image_provider_settings ORDER BY priority,provider",
    )
    .all<{ provider: ProviderSetting["provider"]; enabled: number; priority: number }>();
  return (rows.results ?? []).map((r) => ({ ...r, enabled: r.enabled === 1 }));
}
export type LibraryRow = {
  id: string;
  candidate_json: string;
  owner_tenant_id: string;
  object_id: string;
  thumbnail_id: string;
  verified_at: string;
};
export async function libraryEntry(db: D1Database, id: string) {
  return db
    .prepare(
      `SELECT l.* FROM menu_image_library l
    JOIN stored_objects o ON o.tenant_id=l.owner_tenant_id AND o.id=l.object_id
    JOIN stored_objects t ON t.tenant_id=l.owner_tenant_id AND t.id=l.thumbnail_id
    WHERE l.id=? AND l.active=1 AND o.status='ACTIVE' AND t.status='ACTIVE'`,
    )
    .bind(id)
    .first<LibraryRow>();
}
export function libraryCandidate(row: LibraryRow): PhotoCandidate {
  const candidate = JSON.parse(row.candidate_json) as PhotoCandidate;
  return {
    ...candidate,
    libraryId: row.id,
    imageUrl: sharedPhotoUrl(row.id),
    thumbnailUrl: sharedPhotoUrl(row.id, true),
  };
}
export async function searchLibrary(db: D1Database, item: CulinaryItem, query: string) {
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].slice(0, 16);
  if (!terms.length) return [];
  const rows = await db
    .prepare(
      `SELECT l.* FROM menu_image_library l
    JOIN stored_objects o ON o.tenant_id=l.owner_tenant_id AND o.id=l.object_id
    JOIN stored_objects t ON t.tenant_id=l.owner_tenant_id AND t.id=l.thumbnail_id
    WHERE l.active=1 AND o.status='ACTIVE' AND t.status='ACTIVE' AND (${terms.map(() => "LOWER(l.candidate_json) LIKE ?").join(" OR ")})
    ORDER BY l.created_at DESC LIMIT 500`,
    )
    .bind(...terms.map((term) => `%${term}%`))
    .all<LibraryRow>();
  return rankPhotos(item, query, (rows.results ?? []).map(libraryCandidate));
}
// Only this verified catalogue is public. Tenant uploads are not discoverable here.
export async function serveSharedPhoto(
  request: Request,
  env: SerametEnv,
): Promise<Response | null> {
  const url = new URL(request.url),
    prefix = "/api/seramet/menu-images/shared/";
  if (!url.pathname.startsWith(prefix)) return null;
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405 });
  if (!env.SERAMET_DB || !env.SERAMET_OBJECTS) return new Response(null, { status: 503 });
  const id = url.pathname.slice(prefix.length);
  if (!/^[\da-f-]{36}$/.test(id)) return new Response(null, { status: 404 });
  const row = await libraryEntry(env.SERAMET_DB, id);
  if (!row) return new Response(null, { status: 404 });
  const storage = new TenantObjectStorage(env.SERAMET_DB, env.SERAMET_OBJECTS);
  const object = await storage.findPrivate(
    row.owner_tenant_id,
    url.searchParams.get("thumbnail") === "1" ? row.thumbnail_id : row.object_id,
  );
  if (
    !object ||
    object.object_class !== "PUBLIC_ASSET" ||
    !object.content_type.startsWith("image/")
  )
    return new Response(null, { status: 404 });
  const headers = {
    "content-type": object.content_type,
    "cache-control": "public, max-age=3600",
    "x-content-type-options": "nosniff",
    etag: `"${object.checksum_sha256}"`,
  };
  if (request.headers.get("if-none-match") === headers.etag)
    return new Response(null, { status: 304, headers });
  if (request.method === "HEAD") return new Response(null, { headers });
  const data = await storage.read(object);
  // Best-effort origin egress; telemetry contention must not block approved photos.
  // Edge/browser cached deliveries remain in hosting analytics.
  await env.SERAMET_DB.prepare(
    `INSERT INTO menu_image_provider_usage(provider_key,period,request_count) VALUES('shared-bandwidth-bytes',?,?)
    ON CONFLICT(provider_key,period) DO UPDATE SET request_count=menu_image_provider_usage.request_count+excluded.request_count`,
  )
    .bind(new Date().toISOString().slice(0, 10), object.size_bytes)
    .run()
    .catch(() => undefined);
  return new Response(data.body, { headers });
}
