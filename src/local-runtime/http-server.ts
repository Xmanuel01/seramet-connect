import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { TransactionEngine } from "@/lib/transaction-engine";
import { permissions } from "@/platform/permissions";
import { readOperationalMenuCatalog } from "@/server/menu-catalog-read";
import { LocalAuthError } from "@/local-runtime/auth";
import { AuthorityError } from "@/local-runtime/authority";
import { BackupError, createBackup, listBackups } from "@/local-runtime/backup";
import { BootstrapError } from "@/local-runtime/bootstrap";
import { CloudRequestError } from "@/local-runtime/cloud-client";
import { LOCAL_API_VERSION, LOCAL_RUNTIME_VERSION } from "@/local-runtime/config";
import { CREDENTIAL_SECRET, type LocalCore } from "@/local-runtime/core";
import { diagnostics } from "@/local-runtime/diagnostics";
import type { LocalPrintService } from "@/local-runtime/print-service";
import { QueueFullError } from "@/local-runtime/serial-queue";
import type { SyncClient } from "@/local-runtime/sync-client";
import type { UploadClient } from "@/local-runtime/upload-client";
import { LocalCommandError } from "@/local-runtime/transaction-service";

/**
 * Local API v1 (docs/hybrid/phase-3/LOCAL_API.md).
 *
 * Loopback only. Every request must name this runtime in its Host header (defeats DNS
 * rebinding); browser requests must come from an allowed origin (exact match, CORS answered
 * only for those), every POST must be JSON from an allowed origin (forces a CORS preflight, so
 * a hostile web page cannot make a "simple" cross-site write), and business endpoints need a
 * bearer session token from PIN sign-in (no cookies, so no ambient credentials to forge). Bodies
 * are bounded, requests time out, errors are structured and never include stack traces.
 */
const PREFIX = `/local/v${LOCAL_API_VERSION}/`;
const MAX_BODY = 64 * 1024;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type Context = {
  core: LocalCore;
  print?: LocalPrintService;
  sync?: () => SyncClient | null;
  upload?: () => UploadClient | null;
  bootstrap: () => Promise<unknown>;
  onCommitted: () => void;
  subscribers: Set<ServerResponse>;
};

type Route = (
  request: IncomingMessage,
  url: URL,
  body: unknown,
  context: Context,
) => Promise<unknown>;

const json = (
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) => {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  response.end(text);
};

function bearer(request: IncomingMessage) {
  const header = request.headers["authorization"];
  return typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : null;
}

async function readBody(request: IncomingMessage) {
  if (request.method !== "POST") return undefined;
  const type = String(request.headers["content-type"] ?? "");
  if (!type.toLowerCase().startsWith("application/json"))
    throw new HttpError(415, "JSON_REQUIRED", "Send JSON");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Request body must be JSON");
  }
}

function object(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new HttpError(400, "INVALID_REQUEST", "Expected a JSON object");
  return body as Record<string, unknown>;
}

function requirePermission(actor: { permissions: string[] }, permission: string) {
  if (!actor.permissions.includes(permission))
    throw new HttpError(403, "PERMISSION_DENIED", `Permission ${permission} is required`);
}

const routes: Record<string, Route> = {
  "GET health": async (_request, _url, _body, { core }) => {
    const installation = core.installation();
    return {
      ok: true,
      service: "seramet-local-runtime",
      version: LOCAL_RUNTIME_VERSION,
      apiVersion: LOCAL_API_VERSION,
      installation: installation?.state ?? "NOT_ENROLLED",
      authority: core.authority.current().mode,
      database: "OK",
    };
  },

  "POST installation/enroll": async (_request, _url, body, { core }) => {
    const input = object(body);
    if (core.installation()?.state === "READY")
      throw new HttpError(409, "ALREADY_ENROLLED", "This till is already set up");
    const credential = String(input["credential"] ?? "");
    if (!/^ssd1\.[A-Za-z0-9_-]{20,200}$/.test(credential))
      throw new HttpError(400, "INVALID_CREDENTIAL", "Invalid installation credential");
    if (core.secrets.get(CREDENTIAL_SECRET) && input["replace"] !== true)
      throw new HttpError(409, "CREDENTIAL_PRESENT", "This till already holds a credential");
    core.secrets.set(CREDENTIAL_SECRET, credential);
    return { ok: true };
  },

  "POST installation/bootstrap": async (_request, _url, _body, context) => ({
    ok: true,
    result: await context.bootstrap(),
  }),

  "GET auth/staff": async (_request, _url, _body, { core }) => ({
    ok: true,
    staff: core.auth.listStaff(),
  }),

  "POST auth/pin": async (_request, _url, body, { core }) => {
    const input = object(body);
    return {
      ok: true,
      ...(await core.auth.signInWithPin({
        userId: String(input["userId"] ?? ""),
        pin: String(input["pin"] ?? ""),
      })),
    };
  },

  "POST auth/sign-out": async (request, _url, _body, { core }) => {
    const token = bearer(request);
    if (token) core.auth.signOut(token);
    return { ok: true };
  },

  "GET auth/session": async (request, _url, _body, { core }) => {
    const actor = core.auth.authenticate(bearer(request));
    return {
      ok: true,
      user: {
        id: actor.id,
        name: actor.name,
        role: actor.role,
        permissions: actor.permissions,
        branchId: actor.branchId,
      },
    };
  },

  "GET menu": async (request, _url, _body, { core }) => {
    const actor = core.auth.authenticate(bearer(request));
    if (
      !actor.permissions.includes(permissions.ordersCreate) &&
      !actor.permissions.includes(permissions.kitchenView)
    )
      throw new HttpError(
        403,
        "PERMISSION_DENIED",
        "Sales entry or kitchen view permission is required",
      );
    return {
      ok: true,
      branchId: actor.branchId,
      ...(await readOperationalMenuCatalog(core.database, {
        tenantId: actor.tenantId,
        branchId: actor.branchId,
        canSell: actor.permissions.includes(permissions.ordersCreate),
      })),
    };
  },

  "GET transactions": async (request, url, _body, { core }) => {
    const actor = core.auth.authenticate(bearer(request));
    const { state, revision } = await core.transactions.readState(actor);
    const known = url.searchParams.get("knownRevision");
    if (known !== null && /^\d+$/.test(known) && Number(known) === revision)
      return { ok: true, unchanged: true, revision };
    return { ok: true, state, revision };
  },

  "POST transactions/mutate": async (request, _url, body, context) => {
    const actor = context.core.auth.authenticate(bearer(request));
    const input = object(body);
    const expected = input["expectedRevision"];
    const result = await context.core.transactions.execute({
      actor,
      action: String(input["action"] ?? ""),
      payload: input["payload"],
      idempotencyKey: String(input["idempotencyKey"] ?? request.headers["idempotency-key"] ?? ""),
      ...(typeof expected === "number" ? { expectedRevision: expected } : {}),
      selectedBranchId:
        typeof request.headers["x-seramet-branch-id"] === "string"
          ? request.headers["x-seramet-branch-id"]
          : null,
    });
    context.onCommitted();
    return result;
  },

  "POST payments/references": async (request, _url, body, { core }) => {
    const actor = core.auth.authenticate(bearer(request));
    const input = object(body);
    return core.transactions.recordPaymentReference({
      actor,
      invoiceId: String(input["invoiceId"] ?? ""),
      paymentMethodId: String(input["paymentMethodId"] ?? ""),
      reference: String(input["reference"] ?? ""),
      amountMinor: Number(input["amountMinor"]),
    });
  },

  "GET inventory/availability": async (request, url, _body, { core }) => {
    const actor = core.auth.authenticate(bearer(request));
    const { state } = await core.transactions.readState(actor);
    const productId = url.searchParams.get("productId");
    if (productId)
      return {
        ok: true,
        productId,
        availability: TransactionEngine.getProductAvailability(state, actor.branchId, productId),
      };
    return { ok: true, rows: TransactionEngine.getInventoryRows(state, actor.branchId) };
  },

  "GET kitchen/tickets": async (request, _url, _body, { core }) => {
    const actor = core.auth.authenticate(bearer(request));
    const { state, revision } = await core.transactions.readState(actor);
    return {
      ok: true,
      revision,
      tickets: (state.kitchenPrintObligations ?? []).filter(
        (item) => item.branchId === actor.branchId && item.status !== "BYPASSED",
      ),
      orders: state.orders
        .filter(
          (order) =>
            order.branchId === actor.branchId &&
            !["PAID", "CANCELLED", "VOID"].includes(String(order.status)),
        )
        .map((order) => ({
          id: order.id,
          channel: order.channel,
          table: order.table,
          status: order.status,
          lines: order.lines,
        })),
    };
  },

  "GET printers": async (request, _url, _body, { core, print }) => {
    core.auth.authenticate(bearer(request));
    return {
      ok: true,
      printers: (print?.printers() ?? []).map((printer) => ({
        id: printer.id,
        name: printer.name,
        transport: printer.printing.transport,
        roles: printer.printing.roles,
        paperWidth: printer.printing.paperWidth,
      })),
    };
  },

  "GET print/jobs": async (request, _url, _body, { core, print }) => {
    core.auth.authenticate(bearer(request));
    return { ok: true, jobs: print?.list() ?? [] };
  },

  "POST print/receipt": async (request, _url, body, { core, print }) => {
    const actor = core.auth.authenticate(bearer(request));
    requirePermission(actor, permissions.invoicesManage);
    const input = object(body);
    if (!print)
      throw new HttpError(503, "PRINTING_DISABLED", "Printing is switched off on this till");
    const queued = print.queueReceipt({
      receiptId: String(input["receiptId"] ?? ""),
      actor,
      ...(typeof input["reprintReason"] === "string"
        ? { reprintReason: input["reprintReason"] }
        : {}),
    });
    print.kick();
    return { ok: true, queued };
  },

  "POST print/retry": async (request, _url, body, { core, print }) => {
    const actor = core.auth.authenticate(bearer(request));
    requirePermission(actor, permissions.settingsBranchManage);
    const input = object(body);
    const changed = print?.retry(String(input["jobId"] ?? ""), actor.id) ?? false;
    print?.kick();
    return { ok: true, changed };
  },

  "GET sync/status": async (request, _url, _body, { core }) => {
    core.auth.authenticate(bearer(request));
    const report = diagnostics(core);
    return {
      ok: true,
      sync: report.sync,
      outbound: report.outbound,
      installation: report.installation,
    };
  },

  "GET diagnostics": async (request, _url, _body, { core, sync, upload }) => {
    const actor = core.auth.authenticate(bearer(request));
    requirePermission(actor, permissions.settingsBranchManage);
    const client = sync?.();
    const uploader = upload?.();
    return {
      ok: true,
      ...diagnostics(core, {
        ...(client ? { syncStatistics: client.stats } : {}),
        ...(uploader ? { uploadStatistics: uploader.stats } : {}),
      }),
    };
  },

  // Hybrid Phase 4: upload now (a manager's "synchronise" button) and day reconciliation.
  "POST sync/upload": async (request, _url, _body, { core, upload }) => {
    const actor = core.auth.authenticate(bearer(request));
    requirePermission(actor, permissions.settingsBranchManage);
    const uploader = upload?.();
    if (!uploader)
      throw new HttpError(409, "SYNC_NOT_CONFIGURED", "This till has no cloud connection set up");
    return { ok: true, outcome: await uploader.runOnce(), pending: uploader.pending() };
  },

  "POST reconciliation": async (request, _url, body, { core, upload }) => {
    const actor = core.auth.authenticate(bearer(request));
    requirePermission(actor, permissions.settingsBranchManage);
    const businessDate = String(object(body)["businessDate"] ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate))
      throw new HttpError(400, "INVALID_REQUEST", "Give the business date as YYYY-MM-DD");
    const uploader = upload?.();
    if (!uploader)
      throw new HttpError(409, "SYNC_NOT_CONFIGURED", "This till has no cloud connection set up");
    await uploader.runOnce();
    return { ok: true, reconciliation: await uploader.reconcile(businessDate) };
  },

  "POST authority/grant": async (request, _url, body, { core }) => {
    const actor = core.auth.authenticate(bearer(request));
    requirePermission(actor, permissions.deviceActivate);
    return {
      ok: true,
      authority: core.authority.grant({
        actorId: actor.id,
        reason: String(object(body)["reason"] ?? ""),
      }),
    };
  },

  "POST authority/suspend": async (request, _url, body, { core }) => {
    const actor = core.auth.authenticate(bearer(request));
    requirePermission(actor, permissions.settingsBranchManage);
    return {
      ok: true,
      authority: core.authority.suspend({
        actorId: actor.id,
        reason: String(object(body)["reason"] ?? ""),
      }),
    };
  },

  "GET backups": async (request, _url, _body, { core }) => {
    const actor = core.auth.authenticate(bearer(request));
    requirePermission(actor, permissions.settingsBranchManage);
    return { ok: true, backups: listBackups(core) };
  },

  "POST backups": async (request, _url, _body, { core }) => {
    const actor = core.auth.authenticate(bearer(request));
    requirePermission(actor, permissions.settingsBranchManage);
    return { ok: true, backup: await createBackup(core, `manual:${actor.id}`) };
  },
};

function errorBody(error: unknown): { status: number; body: Record<string, unknown> } {
  if (
    error instanceof HttpError ||
    error instanceof LocalCommandError ||
    error instanceof LocalAuthError ||
    error instanceof AuthorityError
  )
    return {
      status: error.status,
      body: {
        ok: false,
        code: error.code,
        message: error.message,
        ...("details" in error && error.details ? error.details : {}),
      },
    };
  if (error instanceof BootstrapError)
    return { status: 409, body: { ok: false, code: error.code, message: error.message } };
  if (error instanceof BackupError)
    return { status: 409, body: { ok: false, code: error.code, message: error.message } };
  if (error instanceof QueueFullError)
    return { status: 503, body: { ok: false, code: "BUSY", message: error.message } };
  if (error instanceof CloudRequestError)
    return {
      status: 503,
      body: {
        ok: false,
        code: error.kind === "NETWORK" ? "CLOUD_UNREACHABLE" : `CLOUD_${error.kind}`,
        message: "The cloud could not complete this step",
        cloudCode: error.code,
      },
    };
  return {
    status: 500,
    body: {
      ok: false,
      code: "INTERNAL_ERROR",
      message: "The till could not complete this request",
    },
  };
}

const STATIC_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

function serveStatic(root: string, url: URL, response: ServerResponse) {
  const base = resolve(root);
  const target = resolve(join(base, normalize(decodeURIComponent(url.pathname))));
  if (!target.startsWith(base) || !existsSync(target) || !statSync(target).isFile()) return false;
  const type = STATIC_TYPES[extname(target)];
  if (!type) return false;
  const body = readFileSync(target);
  response.writeHead(200, {
    "content-type": type,
    "content-length": body.length,
    "x-content-type-options": "nosniff",
    // Hashed build assets never change; everything else is revalidated.
    "cache-control": url.pathname.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  });
  response.end(body);
  return true;
}

export type LocalHttpServer = {
  server: Server;
  port: number;
  close: () => Promise<void>;
  notify: (event: Record<string, unknown>) => void;
};

export async function startLocalHttpServer(
  context: Omit<Context, "subscribers" | "onCommitted"> & { onCommitted?: () => void },
) {
  const { core } = context;
  const subscribers = new Set<ServerResponse>();
  let port = core.config.port;
  const allowed = new Set(core.config.allowedOrigins.map((origin) => origin.replace(/\/$/, "")));
  const notify = (event: Record<string, unknown>) => {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const subscriber of subscribers) subscriber.write(line);
  };
  const full: Context = {
    ...context,
    subscribers,
    onCommitted: () => {
      context.onCommitted?.();
      notify({ type: "committed", at: new Date().toISOString() });
    },
  };
  const server = createServer(async (request, response): Promise<void> => {
    const started = performance.now();
    const origin =
      typeof request.headers.origin === "string" ? request.headers.origin.replace(/\/$/, "") : null;
    const ownOrigins = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `http://[::1]:${port}`,
    ]);
    const originAllowed = origin === null || allowed.has(origin) || ownOrigins.has(origin);
    const cors: Record<string, string> =
      origin && originAllowed
        ? { "access-control-allow-origin": origin, vary: "Origin" }
        : { vary: "Origin" };
    try {
      const host = String(request.headers.host ?? "");
      if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host))
        throw new HttpError(421, "HOST_NOT_ALLOWED", "Use the local address of this till");
      if (!originAllowed)
        throw new HttpError(
          403,
          "ORIGIN_NOT_ALLOWED",
          "This page may not use the till's local service",
        );
      const url = new URL(request.url ?? "/", `http://${host}`);
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          ...cors,
          "access-control-allow-methods": "GET, POST",
          "access-control-allow-headers":
            "authorization, content-type, idempotency-key, x-seramet-branch-id",
          "access-control-allow-private-network": "true",
          "access-control-max-age": "600",
        });
        response.end();
        return;
      }
      if (!url.pathname.startsWith(PREFIX)) {
        if (
          request.method === "GET" &&
          core.config.staticDirectory &&
          serveStatic(core.config.staticDirectory, url, response)
        )
          return;
        throw new HttpError(404, "NOT_FOUND", "Not found");
      }
      if (request.method === "POST" && origin === null && request.headers["sec-fetch-site"])
        throw new HttpError(403, "ORIGIN_REQUIRED", "Browser writes must send their origin");
      const routeName = `${request.method} ${url.pathname.slice(PREFIX.length)}`;
      if (routeName === "GET events") {
        core.auth.authenticate(bearer(request));
        response.writeHead(200, {
          ...cors,
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        response.write(
          `data: ${JSON.stringify({ type: "hello", version: LOCAL_RUNTIME_VERSION })}\n\n`,
        );
        subscribers.add(response);
        request.on("close", () => subscribers.delete(response));
        return;
      }
      const route = routes[routeName];
      if (!route) throw new HttpError(404, "NOT_FOUND", "Not found");
      const body = await readBody(request);
      const result = await route(request, url, body, full);
      json(response, 200, result, cors);
    } catch (error) {
      const { status, body } = errorBody(error);
      if (status >= 500)
        core.logger.error("http.failed", {
          path: request.url?.split("?")[0],
          code: body["code"],
          message: (error as Error).message,
        });
      json(response, status, body, cors);
    } finally {
      const elapsed = performance.now() - started;
      if (elapsed > 1_000)
        core.logger.warn("http.slow", {
          path: request.url?.split("?")[0],
          ms: Math.round(elapsed),
        });
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(core.config.port, core.config.host, () => resolveListen());
  });
  const address = server.address();
  port = typeof address === "object" && address ? address.port : core.config.port;
  return {
    server,
    port,
    notify,
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const subscriber of subscribers) subscriber.end();
        subscribers.clear();
        server.close(() => resolveClose());
        server.closeIdleConnections();
      }),
  } satisfies LocalHttpServer;
}
