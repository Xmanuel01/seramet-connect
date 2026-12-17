import { authenticateSerametRequest, SerametHttpError, type SerametEnv } from "@/lib/seramet-auth";
import { PeriodCloseService } from "@/finance/period-close-service";
import { PayrollLedgerService } from "@/finance/payroll-ledger-service";
import { ServerOperationError } from "@/server/errors";

const ROUTES = new Set([
  "/api/seramet/finance/month-close",
  "/api/seramet/finance/month-close/reopen",
  "/api/seramet/payroll/run",
  "/api/seramet/payroll/run/pay",
  "/api/seramet/payroll/advances",
]);

function reply(body: unknown) {
  return new Response(JSON.stringify({ ok: true, ...(body as object) }), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function body(request: Request) {
  const value = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!value || typeof value !== "object") throw new SerametHttpError(400, "Send a JSON body");
  return value;
}

/** Month close (Period Close) and payroll in the books (Payroll). */
export async function handleBooksApi(request: Request, env: SerametEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (!ROUTES.has(url.pathname)) return null;
  const actor = await authenticateSerametRequest(request, env);
  if (!env.SERAMET_DB)
    throw new ServerOperationError("DATABASE_UNAVAILABLE", 503, "Finance database unavailable");
  const correlationId = request.headers.get("x-correlation-id") ?? crypto.randomUUID();
  const read = request.method === "GET";
  if (!read && request.method !== "POST") throw new SerametHttpError(405, "Use GET or POST");
  const input = read ? {} : await body(request);
  const branchId =
    (read ? url.searchParams.get("branchId") : (input["branchId"] as string | undefined)) ||
    actor.branchId;
  const month = String((read ? url.searchParams.get("month") : input["month"]) ?? "");
  if (url.pathname.startsWith("/api/seramet/finance/month-close")) {
    const service = new PeriodCloseService(env.SERAMET_DB, actor);
    if (read) return reply({ review: await service.review(branchId, month) });
    if (url.pathname.endsWith("/reopen"))
      return reply({ review: await service.reopen(branchId, month, input["reason"]) });
    return reply({ review: await service.close(branchId, month, input["confirmed"]) });
  }
  const service = new PayrollLedgerService(env.SERAMET_DB, actor);
  if (url.pathname === "/api/seramet/payroll/advances") {
    if (read) throw new SerametHttpError(405, "Advances are listed with the month's payroll");
    return reply({ payroll: await service.advance(branchId, input as never, correlationId) });
  }
  if (read) return reply({ payroll: await service.month(branchId, month) });
  if (url.pathname.endsWith("/pay"))
    return reply({
      payroll: await service.pay(
        branchId,
        month,
        { source: input["source"], reference: input["reference"] },
        correlationId,
      ),
    });
  return reply({ payroll: await service.approve(branchId, month, correlationId) });
}
