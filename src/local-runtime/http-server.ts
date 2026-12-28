import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { TransactionEngine } from "@/lib/transaction-engine";
import { permissions } from "@/platform/permissions";
import { posDraftActions } from "@/lib/transaction-branch-scope";
import { readOperationalMenuCatalog } from "@/server/menu-catalog-read";
import { LocalAuthError } from "@/local-runtime/auth";
import { AuthorityError } from "@/local-runtime/authority";
import { BackupError, createBackup, listBackups } from "@/local-runtime/backup";
import { BootstrapError } from "@/local-runtime/bootstrap";
import { CloudRequestError } from "@/local-runtime/cloud-client";
import { LOCAL_API_VERSION, LOCAL_RUNTIME_VERSION } from "@/local-runtime/config";
import {
  CREDENTIAL_SECRET,
  LOCAL_ADMIN_HEADER,
  LOCAL_ADMIN_SECRET,
  type LocalCore,
} from "@/local-runtime/core";
import { diagnostics } from "@/local-runtime/diagnostics";
import { assessReadiness } from "@/local-runtime/readiness";
import { latestMigrationVerification } from "@/local-runtime/migration";
import { onboardingState } from "@/local-runtime/onboarding";
import type { CustomerDocumentType, LocalPrintService } from "@/local-runtime/print-service";
import { QueueFullError } from "@/local-runtime/serial-queue";
import type { SyncClient } from "@/local-runtime/sync-client";
import type { UploadClient } from "@/local-runtime/upload-client";
import { LocalCommandError } from "@/local-runtime/transaction-service";
import {
  TerminalError,
  workflowOf,
  type RegisteredTerminal,
  type TerminalRegistry,
} from "@/local-runtime/lan/terminals";
import { pairingCheckOf } from "@/local-runtime/lan/certificate";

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

/** Phase 5: the hub's branch-network side (docs/hybrid/phase-5/LAN_ARCHITECTURE.md). */
export type LanContext = {
  registry: TerminalRegistry;
  hub: () => { fingerprint: string; port: number | null; addresses: string[]; hubId: string };
};

type Context = {
  core: LocalCore;
  lan?: LanContext;
  print?: LocalPrintService;
  sync?: () => SyncClient | null;
  upload?: () => UploadClient | null;
  bootstrap: () => Promise<unknown>;
  /** Phase 6: guided onboarding and migration verification (run on the hub only). */
  onboard?: () => Promise<unknown>;
  verifyMigration?: () => Promise<unknown>;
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

/** The registered branch device a LAN request came from (absent on the loopback API). */
const requestTerminal = new WeakMap<IncomingMessage, RegisteredTerminal>();
const terminalOf = (request: IncomingMessage) => requestTerminal.get(request) ?? null;

function actorOf(core: LocalCore, request: IncomingMessage) {
  return core.auth.authenticate(bearer(request), new Date(), terminalOf(request)?.id ?? null);
}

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

/**
 * Setup steps on a till that is already READY: a manager with device activation, or an
 * administrator's command line holding the local admin token. Before READY no staff exist to
 * sign in, and these routes only answer on loopback.
 */
function requireSetupManager(core: LocalCore, request: IncomingMessage) {
  if (core.installation()?.state !== "READY") return;
  const presented = request.headers[LOCAL_ADMIN_HEADER];
  if (typeof presented === "string" && presented) {
    let expected: string | null = null;
    try {
      expected = core.secrets.get(LOCAL_ADMIN_SECRET);
    } catch {
      expected = null;
    }
    if (
      expected &&
      presented.length === expected.length &&
      timingSafeEqual(Buffer.from(presented), Buffer.from(expected))
    )
      return;
  }
  requirePermission(actorOf(core, request), permissions.deviceActivate);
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

  "POST installation/enroll": async (request, _url, body, { core }) => {
    const input = object(body);
    if (core.installation()?.state === "READY")
      throw new HttpError(409, "ALREADY_ENROLLED", "This till is already set up");
    const credential = String(input["credential"] ?? "");
    if (!/^ssd1\.[A-Za-z0-9_-]{20,200}$/.test(credential))
      throw new HttpError(400, "INVALID_CREDENTIAL", "Invalid installation credential");
    if (core.secrets.get(CREDENTIAL_SECRET) && input["replace"] !== true)
      throw new HttpError(409, "CREDENTIAL_PRESENT", "This till already holds a credential");
    // Once a download has started, swapping the credential would move the till to another
    // business: only a manager signed in here may (or an administrator's `enroll` command).
    if (input["replace"] === true && core.installation())
      requirePermission(actorOf(core, request), permissions.deviceActivate);
    core.secrets.set(CREDENTIAL_SECRET, credential);
    return { ok: true };
  },

  "POST installation/bootstrap": async (_request, _url, _body, context) => ({
    ok: true,
    result: await context.bootstrap(),
  }),

  // The Windows app screen moved the branch's sales: hear about it now rather than at the next
  // idle check, up to 5 minutes away. No sign-in: it returns nothing and only hurries that check.
  "POST installation/check-cloud": async (_request, _url, _body, { upload }) => {
    upload?.()?.kick();
    return { ok: true };
  },

  // Phase 6 (docs/hybrid/phase-6/ONBOARDING.md): every remaining onboarding step, resumable.
  "POST installation/onboard": async (request, _url, _body, context) => {
    if (!context.onboard) throw new HttpError(409, "NOT_AVAILABLE", "Onboarding is not available");
    requireSetupManager(context.core, request);
    return { ok: true, onboarding: await context.onboard() };
  },

  "GET installation/onboarding": async (_request, _url, _body, { core }) => {
    const installation = core.installation();
    return {
      ok: true,
      // Loopback only: lets the set-up screen refuse a PC that belongs to another branch.
      scope: installation
        ? { tenantId: installation.tenant_id, branchId: installation.branch_id }
        : null,
      onboarding: onboardingState(core.database),
      migration: latestMigrationVerification(core.database) ?? null,
    };
  },

  "POST installation/verify-migration": async (request, _url, _body, context) => {
    if (!context.verifyMigration)
      throw new HttpError(409, "NOT_AVAILABLE", "Migration verification is not available");
    requireSetupManager(context.core, request);
    return { ok: true, verification: await context.verifyMigration() };
  },

  "GET auth/staff": async (_request, _url, _body, { core }) => ({
    ok: true,
    staff: core.auth.listStaff(),
  }),

  "POST auth/pin": async (request, _url, body, { core }) => {
    const input = object(body);
    return {
      ok: true,
      ...(await core.auth.signInWithPin({
        userId: String(input["userId"] ?? ""),
        pin: String(input["pin"] ?? ""),
        terminalId: terminalOf(request)?.id ?? null,
      })),
    };
  },

  "POST auth/sign-out": async (request, _url, _body, { core }) => {
    const token = bearer(request);
    if (token) core.auth.signOut(token);
    return { ok: true };
  },

  "GET auth/session": async (request, _url, _body, { core }) => {
    const actor = actorOf(core, request);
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
    const actor = actorOf(core, request);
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
    const actor = actorOf(core, request);
    const commandKey = url.searchParams.get("commandKey");
    if (commandKey !== null) {
      // Did this person's order command reach this hub? Same contract as the cloud's lookup, so
      // a till checks an unconfirmed order where it was sent before anyone re-enters it.
      if (!/^command:[a-f0-9-]{36}$/i.test(commandKey))
        throw new HttpError(400, "INVALID_REQUEST", "A valid command key is required");
      if (
        !actor.permissions.includes(permissions.ordersView) &&
        !actor.permissions.includes(permissions.ordersCreate)
      )
        throw new HttpError(403, "PERMISSION_DENIED", "Order access is required");
      const row = core.database.get<{
        action: string;
        new_revision: number;
        receipt: string | null;
      }>(
        `SELECT m.action, m.new_revision,
                CASE WHEN length(m.response_json) <= 16384 THEN m.response_json ELSE NULL END AS receipt
         FROM mutation_commits m
         WHERE m.tenant_id=? AND m.idempotency_key=? AND m.actor_id=?
           AND COALESCE(m.device_id,'')=?
           AND EXISTS (SELECT 1 FROM audit_events a WHERE a.tenant_id=m.tenant_id
             AND a.correlation_id=m.correlation_id AND a.entity_id=m.idempotency_key
             AND a.branch_id=?)`,
        actor.tenantId,
        commandKey,
        actor.id,
        actor.deviceId ?? "",
        actor.branchId,
      );
      if (!row || !posDraftActions.has(row.action)) return { ok: true, outcome: "UNCONFIRMED" };
      let receipt: { orderId?: unknown; branchId?: unknown } = {};
      try {
        receipt = JSON.parse(row.receipt ?? "{}") as typeof receipt;
      } catch {
        receipt = {};
      }
      return {
        ok: true,
        outcome: "COMMITTED",
        revision: row.new_revision,
        ...(receipt.branchId === actor.branchId && typeof receipt.orderId === "string"
          ? { orderId: receipt.orderId }
          : {}),
      };
    }
    const { state, revision } = await core.transactions.readState(actor);
    const known = url.searchParams.get("knownRevision");
    if (known !== null && /^\d+$/.test(known) && Number(known) === revision)
      return { ok: true, unchanged: true, revision };
    return { ok: true, state, revision };
  },

  "POST transactions/mutate": async (request, _url, body, context) => {
    const actor = actorOf(context.core, request);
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
    const actor = actorOf(core, request);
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
    const actor = actorOf(core, request);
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
    const actor = actorOf(core, request);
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
    actorOf(core, request);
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
    actorOf(core, request);
    return { ok: true, jobs: print?.list() ?? [] };
  },

  "POST print/document": async (request, _url, body, { core, print }) => {
    const actor = actorOf(core, request);
    requirePermission(actor, permissions.invoicesManage);
    const input = object(body);
    if (!print)
      throw new HttpError(503, "PRINTING_DISABLED", "Printing is switched off on this till");
    const documentType = String(input["documentType"] ?? "RECEIPT");
    if (!["BILL", "INVOICE", "RECEIPT"].includes(documentType))
      throw new HttpError(400, "INVALID_REQUEST", "Choose a bill, an invoice or a receipt");
    const { jobIds, queued } = await print.printCustomerDocument({
      documentType: documentType as CustomerDocumentType,
      recordId: String(input["recordId"] ?? input["receiptId"] ?? ""),
      actor,
      ...(typeof input["reprintReason"] === "string"
        ? { reprintReason: input["reprintReason"].slice(0, 300) }
        : {}),
    });
    print.kick();
    return { ok: true, queued, jobIds };
  },

  // The earlier name, for tills that have not updated yet.
  "POST print/receipt": (...call) => routes["POST print/document"]!(...call),

  "POST print/retry": async (request, _url, body, { core, print }) => {
    const actor = actorOf(core, request);
    requirePermission(actor, permissions.settingsBranchManage);
    const input = object(body);
    const changed = (await print?.retry(String(input["jobId"] ?? ""), actor.id)) ?? false;
    print?.kick();
    return { ok: true, changed };
  },

  "GET sync/status": async (request, _url, _body, { core }) => {
    actorOf(core, request);
    const report = diagnostics(core);
    return {
      ok: true,
      sync: report.sync,
      outbound: report.outbound,
      installation: report.installation,
    };
  },

  "GET diagnostics": async (request, _url, _body, { core, sync, upload }) => {
    const actor = actorOf(core, request);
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
    const actor = actorOf(core, request);
    requirePermission(actor, permissions.settingsBranchManage);
    const uploader = upload?.();
    if (!uploader)
      throw new HttpError(409, "SYNC_NOT_CONFIGURED", "This till has no cloud connection set up");
    return { ok: true, outcome: await uploader.runOnce(), pending: uploader.pending() };
  },

  "POST reconciliation": async (request, _url, body, { core, upload }) => {
    const actor = actorOf(core, request);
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

  // Phase 5: whether this till's data is proven whole enough to take authority.
  "GET readiness": async (request, _url, _body, { core }) => {
    const actor = actorOf(core, request);
    requirePermission(actor, permissions.settingsBranchManage);
    return { ok: true, ...assessReadiness(core.database) };
  },

  "POST authority/grant": async (request, _url, body, { core }) => {
    const actor = actorOf(core, request);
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
    const actor = actorOf(core, request);
    requirePermission(actor, permissions.settingsBranchManage);
    const reason = String(object(body)["reason"] ?? "");
    return {
      ok: true,
      authority: await core.queue.run(async () =>
        core.authority.suspend({ actorId: actor.id, reason }),
      ),
    };
  },

  // Hybrid Phase 5: branch devices (docs/hybrid/phase-5/TERMINAL_REGISTRATION.md).
  "POST lan/pair": async (request, _url, body, { lan }) => {
    if (!lan) throw new HttpError(404, "NOT_FOUND", "Not found");
    const redeemed = lan.registry.redeem({
      code: String(object(body)["code"] ?? ""),
      address: request.socket.remoteAddress ?? "unknown",
    });
    const hub = lan.hub();
    return { ok: true, ...redeemed, hub: { hubId: hub.hubId, fingerprint: hub.fingerprint } };
  },

  "GET lan/self": async (request, _url, _body, { lan, core }) => {
    const terminal = terminalOf(request);
    if (!lan || !terminal) throw new HttpError(404, "NOT_FOUND", "Not found");
    return {
      ok: true,
      terminal,
      hub: { hubId: lan.hub().hubId, authority: core.authority.current().mode },
    };
  },

  "GET lan/hub": async (request, _url, _body, { core, lan }) => {
    const actor = actorOf(core, request);
    requirePermission(actor, permissions.settingsBranchManage);
    if (!lan) throw new HttpError(409, "LAN_DISABLED", "Branch network access is switched off");
    const terminals = lan.registry.list();
    return {
      ok: true,
      hub: lan.hub(),
      terminals: {
        active: terminals.filter((terminal) => !terminal.revokedAt).length,
        revoked: terminals.filter((terminal) => terminal.revokedAt).length,
      },
    };
  },

  "GET lan/terminals": async (request, _url, _body, { core, lan }) => {
    const actor = actorOf(core, request);
    requirePermission(actor, permissions.settingsBranchManage);
    if (!lan) throw new HttpError(409, "LAN_DISABLED", "Branch network access is switched off");
    return { ok: true, terminals: lan.registry.list() };
  },

  "POST lan/pairing-codes": async (request, _url, body, { core, lan }) => {
    const actor = actorOf(core, request);
    requirePermission(actor, permissions.deviceActivate);
    if (!lan) throw new HttpError(409, "LAN_DISABLED", "Branch network access is switched off");
    const input = object(body);
    const created = lan.registry.createPairingCode({
      actorId: actor.id,
      terminalType: String(input["terminalType"] ?? ""),
      name: String(input["name"] ?? ""),
      allowedWorkflows: input["allowedWorkflows"],
    });
    const hub = lan.hub();
    return {
      ok: true,
      ...created,
      // The device checks the hub's certificate against this before sending the code.
      fingerprintCheck: pairingCheckOf(hub.fingerprint),
      hub: { addresses: hub.addresses, port: hub.port },
    };
  },

  "POST lan/terminals/revoke": async (request, _url, body, { core, lan }) => {
    const actor = actorOf(core, request);
    requirePermission(actor, permissions.deviceActivate);
    if (!lan) throw new HttpError(409, "LAN_DISABLED", "Branch network access is switched off");
    const input = object(body);
    return {
      ok: true,
      ...lan.registry.revoke({
        terminalId: String(input["terminalId"] ?? ""),
        actorId: actor.id,
        reason: String(input["reason"] ?? ""),
      }),
    };
  },

  "GET backups": async (request, _url, _body, { core }) => {
    const actor = actorOf(core, request);
    requirePermission(actor, permissions.settingsBranchManage);
    return { ok: true, backups: listBackups(core) };
  },

  "POST backups": async (request, _url, _body, { core }) => {
    const actor = actorOf(core, request);
    requirePermission(actor, permissions.settingsBranchManage);
    return { ok: true, backup: await createBackup(core, `manual:${actor.id}`) };
  },
};

function errorBody(error: unknown): { status: number; body: Record<string, unknown> } {
  if (
    error instanceof HttpError ||
    error instanceof LocalCommandError ||
    error instanceof LocalAuthError ||
    error instanceof AuthorityError ||
    error instanceof TerminalError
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
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, "INVALID_PATH", "Malformed address");
  }
  const target = resolve(join(base, normalize(pathname)));
  // Inside the folder itself: a sibling such as `<root>-old` shares the prefix but not the separator.
  if (!target.startsWith(base + sep) || !existsSync(target) || !statSync(target).isFile())
    return false;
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

/**
 * Routes a branch device may never call over the network: setting up the hub itself is done on
 * the hub (loopback) only.
 */
const LOOPBACK_ONLY = new Set([
  "POST installation/enroll",
  "POST installation/bootstrap",
  "POST installation/onboard",
  "GET installation/onboarding",
  "POST installation/verify-migration",
  "POST installation/check-cloud",
]);
/** Routes that only answer on the branch network. */
const LAN_ONLY = new Set(["POST lan/pair", "GET lan/self"]);
/** Manager routes: on the network only from a SUPERVISOR device (permissions still apply). */
const SUPERVISOR_ROUTES = new Set([
  "POST print/retry",
  "GET diagnostics",
  "POST sync/upload",
  "POST reconciliation",
  "POST authority/grant",
  "POST authority/suspend",
  "GET backups",
  "POST backups",
  "GET lan/terminals",
  "POST lan/pairing-codes",
  "POST lan/terminals/revoke",
  "GET lan/hub",
  "GET readiness",
]);

/**
 * The device ceiling for a request over the branch network (docs/hybrid/phase-5/
 * TERMINAL_REGISTRATION.md#ceilings). Returns nothing when allowed, throws otherwise.
 */
export function assertTerminalMayCall(
  terminal: RegisteredTerminal,
  routeName: string,
  body: unknown,
) {
  if (LOOPBACK_ONLY.has(routeName))
    throw new HttpError(403, "HUB_ONLY", "Do this on the branch hub itself");
  if (SUPERVISOR_ROUTES.has(routeName) && terminal.terminalType !== "SUPERVISOR")
    throw new HttpError(403, "DEVICE_NOT_ALLOWED", "Use a supervisor device for this");
  const needs = (workflows: string[]) => {
    if (!workflows.some((workflow) => terminal.allowedWorkflows.includes(workflow as never)))
      throw new HttpError(403, "DEVICE_NOT_ALLOWED", "This device is not set up for this step");
  };
  if (routeName === "POST transactions/mutate") {
    const action =
      body && typeof body === "object"
        ? String((body as Record<string, unknown>)["action"] ?? "")
        : "";
    const workflow = workflowOf(action);
    // Unknown commands fall through to the transaction service, which refuses them itself.
    if (workflow) needs([workflow]);
  }
  if (routeName === "POST payments/references") needs(["payment"]);
  if (routeName === "POST print/document" || routeName === "POST print/receipt")
    needs(["billing", "payment"]);
}

export type RequestTransport = { kind: "loopback"; port: () => number } | { kind: "lan" };

/**
 * One request handler shared by the loopback API and the hub's branch-network API, so both run
 * the same routes, validation and permissions. Commit notifications go to every subscriber on
 * either side (a sale on one till reaches the kitchen screen on another at once).
 */
export function createLocalApi(
  context: Omit<Context, "subscribers" | "onCommitted"> & { onCommitted?: () => void },
) {
  const { core } = context;
  // Created by the service so an administrator's command line can read it (requireSetupManager).
  try {
    core.secrets.getOrCreate(LOCAL_ADMIN_SECRET);
  } catch (error) {
    core.logger.warn("http.local_admin_token_unavailable", { message: (error as Error).message });
  }
  const subscribers = new Set<ServerResponse>();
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
  const handle = async (
    request: IncomingMessage,
    response: ServerResponse,
    transport: RequestTransport,
  ): Promise<void> => {
    const started = performance.now();
    const origin =
      typeof request.headers.origin === "string" ? request.headers.origin.replace(/\/$/, "") : null;
    const host = String(request.headers.host ?? "");
    let originAllowed: boolean;
    if (transport.kind === "loopback") {
      const port = transport.port();
      const ownOrigins = new Set([
        `http://127.0.0.1:${port}`,
        `http://localhost:${port}`,
        `http://[::1]:${port}`,
      ]);
      originAllowed = origin === null || allowed.has(origin) || ownOrigins.has(origin);
    } else {
      // On the network a browser may only call the hub from a page the hub served itself.
      originAllowed = origin === null || origin === `https://${host}`;
    }
    const cors: Record<string, string> =
      origin && originAllowed
        ? { "access-control-allow-origin": origin, vary: "Origin" }
        : { vary: "Origin" };
    try {
      if (transport.kind === "loopback") {
        const port = transport.port();
        if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host))
          throw new HttpError(421, "HOST_NOT_ALLOWED", "Use the local address of this till");
      }
      if (!originAllowed)
        throw new HttpError(
          403,
          "ORIGIN_NOT_ALLOWED",
          "This page may not use the till's local service",
        );
      const url = new URL(request.url ?? "/", `http://${host || "hub"}`);
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          ...cors,
          "access-control-allow-methods": "GET, POST",
          "access-control-allow-headers":
            "authorization, content-type, idempotency-key, x-seramet-branch-id, x-seramet-terminal",
          ...(transport.kind === "loopback"
            ? { "access-control-allow-private-network": "true" }
            : {}),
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
      if (transport.kind === "loopback" && LAN_ONLY.has(routeName))
        throw new HttpError(404, "NOT_FOUND", "Not found");
      let terminal: RegisteredTerminal | null = null;
      if (transport.kind === "lan") {
        if (!context.lan) throw new HttpError(404, "NOT_FOUND", "Not found");
        const address = request.socket.remoteAddress ?? "unknown";
        if (routeName === "GET health" && !request.headers["x-seramet-terminal"]) {
          // Unregistered callers learn only that a hub answers here (used by discovery checks).
          json(
            response,
            200,
            { ok: true, service: "seramet-branch-hub", apiVersion: LOCAL_API_VERSION },
            cors,
          );
          return;
        }
        if (routeName !== "POST lan/pair") {
          const header = request.headers["x-seramet-terminal"];
          terminal = context.lan.registry.authenticate(
            typeof header === "string" ? header : null,
            address,
          );
          requestTerminal.set(request, terminal);
        }
      }
      if (routeName === "GET events") {
        actorOf(core, request);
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
      if (terminal) assertTerminalMayCall(terminal, routeName, body);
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
      json(
        response,
        status,
        body,
        error instanceof TerminalError && error.code === "TERMINAL_REVOKED"
          ? { ...cors, "x-seramet-terminal-state": "REVOKED" }
          : cors,
      );
    } finally {
      const elapsed = performance.now() - started;
      if (elapsed > 1_000)
        core.logger.warn("http.slow", {
          path: request.url?.split("?")[0],
          ms: Math.round(elapsed),
        });
    }
  };
  return {
    handle,
    notify,
    subscribers,
    closeSubscribers: () => {
      for (const subscriber of subscribers) subscriber.end();
      subscribers.clear();
    },
  };
}

export type LocalApi = ReturnType<typeof createLocalApi>;

export function hardenServer(server: Server) {
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;
}

export async function startLocalHttpServer(
  context: Omit<Context, "subscribers" | "onCommitted"> & { onCommitted?: () => void },
  shared?: LocalApi,
) {
  const { core } = context;
  const api = shared ?? createLocalApi(context);
  let port = core.config.port;
  const server = createServer((request, response) =>
    api.handle(request, response, { kind: "loopback", port: () => port }),
  );
  hardenServer(server);
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(core.config.port, core.config.host, () => resolveListen());
  });
  const address = server.address();
  port = typeof address === "object" && address ? address.port : core.config.port;
  return {
    server,
    port,
    notify: api.notify,
    close: () =>
      new Promise<void>((resolveClose) => {
        if (!shared) api.closeSubscribers();
        server.close(() => resolveClose());
        server.closeIdleConnections();
      }),
  } satisfies LocalHttpServer;
}
