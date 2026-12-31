import type { ZodType } from "zod";
import { ItemCountService } from "@/item-counts/item-count-service";
import {
  countSettingsSchema,
  recordCountSchema,
  removeCountSchema,
  saveCountSchema,
} from "@/item-counts/schemas";
import { authenticateSerametRequest, SerametHttpError, type SerametEnv } from "@/lib/seramet-auth";
import { ServerOperationError } from "@/server/errors";
import { publishRealtimeEvent } from "@/server/realtime";

/** Portions and bought goods counted per branch: `/api/seramet/item-counts`. */
export async function handleItemCountsApi(
  request: Request,
  env: SerametEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/seramet/item-counts")) return null;
  const actor = await authenticateSerametRequest(request, env);
  const db = env.SERAMET_DB;
  if (!db)
    throw new ServerOperationError(
      "DATABASE_UNAVAILABLE",
      503,
      "Counts are unavailable right now.",
    );
  const service = new ItemCountService(db, actor);
  const branchId = url.searchParams.get("branchId") ?? actor.branchId;

  if (request.method === "GET") {
    const history = /^\/api\/seramet\/item-counts\/([^/]+)\/history$/.exec(url.pathname);
    if (history)
      return json({
        ok: true,
        movements: await service.history(branchId, decodeURIComponent(history[1]!)),
      });
    if (url.pathname === "/api/seramet/item-counts/menu")
      return json({ ok: true, items: await service.menu(branchId) });
    if (url.pathname === "/api/seramet/item-counts")
      return json({ ok: true, ...(await service.list(branchId)) });
    return null;
  }
  if (request.method !== "POST") return null;

  let changedBranch: string;
  if (url.pathname === "/api/seramet/item-counts/record") {
    const input = await parse(request, recordCountSchema);
    await service.record(input);
    changedBranch = input.branchId;
  } else if (url.pathname === "/api/seramet/item-counts/save") {
    const input = await parse(request, saveCountSchema);
    await service.save(input);
    changedBranch = input.branchId;
  } else if (url.pathname === "/api/seramet/item-counts/remove") {
    const input = await parse(request, removeCountSchema);
    await service.remove(input);
    changedBranch = input.branchId;
  } else if (url.pathname === "/api/seramet/item-counts/settings") {
    const input = await parse(request, countSettingsSchema);
    await service.saveSettings(input);
    changedBranch = input.branchId;
  } else return null;

  // The other tills and the kitchen show the new number at once. They also ask again regularly,
  // so a failed announcement only makes them a little late.
  await publishRealtimeEvent(
    db,
    {
      tenantId: actor.tenantId,
      branchId: changedBranch,
      topic: "item-counts",
      entityType: "ITEM_COUNT",
      entityId: changedBranch,
      eventType: "ITEM_COUNTS_CHANGED",
      correlationId: request.headers.get("x-correlation-id") ?? crypto.randomUUID(),
    },
    env.SERAMET_REALTIME_HUB,
  ).catch(() => undefined);
  return json({ ok: true, ...(await service.list(changedBranch)) });
}

async function parse<T>(request: Request, schema: ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new SerametHttpError(
    400,
    issue?.code === "custom" ? issue.message : "Check the numbers and try again.",
  );
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
