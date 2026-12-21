import { z } from "zod";
import { authenticateSerametRequest, type SerametEnv } from "@/lib/seramet-auth";
import { requireFullAuthentication } from "@/server/pos-auth-service";
import { MenuImageService } from "@/menu-images/service";
import { ServerOperationError } from "@/server/errors";
import { DatabaseRateLimiter } from "@/server/rate-limit";
import { PhotoProviderError } from "@/menu-images/providers";
import { serveSharedPhoto } from "@/menu-images/library";
const id = z.string().trim().min(1).max(160);
const command = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("providers"),
    settings: z
      .array(
        z.object({
          provider: z.enum(["openverse", "commons", "pexels", "unsplash", "ai"]),
          enabled: z.boolean(),
          priority: z.number().int().min(1).max(5),
        }),
      )
      .length(5),
  }),
  z.object({ action: z.literal("cancelPending"), branchId: z.string().max(160) }),
  z.object({
    action: z.literal("search"),
    ids: z.array(id).min(1).max(500),
    branchId: z.string().max(160),
    provider: z.enum(["auto", "openverse", "pexels", "commons"]),
    query: z.string().trim().min(2).max(200).optional(),
    retryFailed: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("approve"),
    searchId: id,
    candidateId: id,
    branchId: z.string().max(160),
    expectedImage: z.string().max(1000).nullable(),
    replace: z.boolean(),
  }),
  z.object({ action: z.enum(["cancel", "reject"]), searchId: id, branchId: z.string().max(160) }),
  z.object({
    action: z.literal("remove"),
    itemId: id,
    branchId: z.string().max(160),
    expectedImage: z.string().max(1000).nullable(),
  }),
  z.object({
    action: z.literal("restore"),
    itemId: id,
    branchId: z.string().max(160),
    historyId: id,
    expectedImage: z.string().max(1000).nullable(),
  }),
]);
export async function handleMenuImagesApi(request: Request, env: SerametEnv) {
  try {
    return await menuImagesApi(request, env);
  } catch (cause) {
    if (cause instanceof PhotoProviderError)
      throw new ServerOperationError(
        "EXTERNAL_SERVICE_UNAVAILABLE",
        cause.status === 429 ? 429 : 503,
        cause.message,
      );
    throw cause;
  }
}
async function menuImagesApi(request: Request, env: SerametEnv) {
  const url = new URL(request.url);
  const shared = await serveSharedPhoto(request, env);
  if (shared) return shared;
  if (url.pathname !== "/api/seramet/menu-images") return null;
  const actor = await authenticateSerametRequest(request, env);
  const service = new MenuImageService(env, actor);
  if (request.method === "GET") {
    const branchId = url.searchParams.get("branchId") ?? actor.branchId;
    const itemId = url.searchParams.get("history");
    return Response.json(
      itemId ? { history: await service.history(itemId, branchId) } : await service.list(branchId),
      { headers: { "cache-control": "private, no-store" } },
    );
  }
  if (request.method !== "POST") return new Response(null, { status: 405 });
  requireFullAuthentication(actor);
  await new DatabaseRateLimiter(service.db).consume(`menu-images:${actor.tenantId}:${actor.id}`, {
    bucket: "image-operations",
    limit: 60,
    windowSeconds: 60,
  });
  const multipart = request.headers.get("content-type")?.startsWith("multipart/form-data");
  // Bound the body even when Content-Length is omitted or dishonest.
  const reader = request.body?.getReader();
  if (!reader) throw new ServerOperationError("VALIDATION_FAILED", 400, "Request body required");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > (multipart ? 6 * 1024 * 1024 : 100000))
        throw new ServerOperationError("VALIDATION_FAILED", 413, "Image request is too large");
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    body.set(part, offset);
    offset += part.length;
  }
  if (multipart) {
    const form = await new Response(body, {
      headers: { "content-type": request.headers.get("content-type")! },
    }).formData();
    const image = form.get("image"),
      thumbnail = form.get("thumbnail");
    if (!(image instanceof File) || !(thumbnail instanceof File))
      throw new ServerOperationError("VALIDATION_FAILED", 400, "Both image sizes are required");
    return Response.json(
      await service.upload(
        String(form.get("itemId") ?? ""),
        String(form.get("branchId") ?? ""),
        new Uint8Array(await image.arrayBuffer()),
        image.type,
        new Uint8Array(await thumbnail.arrayBuffer()),
        thumbnail.type,
        String(form.get("expectedImage") ?? "") || null,
        form.get("replace") === "true",
      ),
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new ServerOperationError("VALIDATION_FAILED", 400, "Invalid image request");
  }
  const parsed = command.safeParse(value);
  if (!parsed.success)
    throw new ServerOperationError("VALIDATION_FAILED", 400, "Invalid image action or fields");
  const input = parsed.data;
  switch (input.action) {
    case "providers":
      return Response.json(await service.configureProviders(input.settings));
    case "cancelPending":
      return Response.json(await service.cancelPending(input.branchId));
    case "search":
      return Response.json(
        await service.queue(
          input.ids,
          input.branchId,
          input.provider,
          input.query,
          input.retryFailed,
        ),
        { status: 202 },
      );
    case "approve":
      return Response.json(
        await service.approve(
          input.searchId,
          input.candidateId,
          input.branchId,
          input.expectedImage,
          input.replace,
        ),
      );
    case "cancel":
    case "reject":
      await service.decision(
        input.searchId,
        input.branchId,
        input.action === "cancel" ? "CANCELLED" : "REJECTED",
      );
      break;
    case "remove":
      return Response.json(await service.remove(input.itemId, input.branchId, input.expectedImage));
    case "restore":
      return Response.json(
        await service.restore(input.itemId, input.branchId, input.historyId, input.expectedImage),
      );
  }
  return Response.json({ ok: true });
}
