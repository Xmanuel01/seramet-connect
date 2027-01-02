import { branchAuthority } from "@/server/hybrid-authority-store";
import { hydrateTenantConfiguration } from "@/server/database/authoritative-configuration";
import { printAgentActor } from "@/hybrid/print-agent";
import { businessDateForTimestamp } from "@/lib/business-date";
import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import {
  ABANDONED_KOT_MS,
  KOT_RELEASE_WINDOW_MS,
  MAX_AUTOMATIC_KOT_RETRIES,
  type KitchenPrintObligation,
} from "@/lib/transaction-engine";
import { kitchenPrintAutoEligible } from "@/lib/kitchen-print-recovery";
import { DISPATCH_WHOLE_ORDER } from "@/printing/dispatch-ticket";
import { publishRealtimeEvent } from "@/server/realtime";
import { templateSchema } from "@/printing/template-rows";
import { z } from "zod";
import {
  authenticateSerametRequest,
  SerametHttpError,
  type SerametEnv,
  type ServerActor,
} from "@/lib/seramet-auth";
import { requireFullAuthentication } from "@/server/pos-auth-service";
import { permissions } from "@/platform/permissions";
import {
  printerConfigurationSchema,
  printerTarget,
  printerRenderingProfile,
  financialTextColumns,
  type PrinterConfiguration,
} from "@/printing/printer-configuration";
import { DatabaseRateLimiter } from "@/server/rate-limit";
import { runStandalone } from "@/server/database/d1";
import { loadStateRecords, type TransactionRepository } from "@/lib/seramet-repository";
import { SerametPrintService, type OrderForPrint } from "@/lib/seramet-print-service";
import {
  getConfigurationRepository,
  PlatformConfigurationError,
} from "@/platform/repositories/configuration-repository";
import { appReceiptJobId, appReceiptOf } from "@/integrations/marketplace/app-receipt";
import { defaultTypography } from "@/printing/receipt-payment";
import { renderAppReceipt } from "@/printing/documents/app-receipt";
import { resolveUberReceiptAddress } from "@/server/uber-receipt-address";
import { printablePaymentQr, type PrintPaymentQrInput } from "@/server/print-payment-qr";
import {
  EtimsError,
  fiscalizeReceipt,
  previewReceiptFiscalization,
} from "@/server/etims/etims-service";
// @ts-expect-error The bridge renderer is plain JavaScript shared with the installed bridge.
import { encodePrintDocument } from "../../local-print-bridge/raster-renderer.mjs";
import {
  renderApprovedInvoice,
  renderApprovedReceipt,
  renderOrderTicket,
  bannerRich,
  duplicateRich,
  type RichDocument,
} from "@/printing/documents";
import {
  billingRecordToPrintOrder,
  kitchenObligationToPrintOrder,
  receiptRecordToPrintOrder,
} from "@/lib/print-order-adapter";
import { activeVatRatesBps } from "@/server/vat-rates";
import type { D1Database } from "@/server/database/d1";
import { resolveRuntimeConfiguration } from "@/server/environment";
import { connectToRealtimeHub } from "@/server/realtime-hub";
import {
  verifyBridgeRequest,
  acceptBridgeReport,
  readBridgeReports,
} from "@/server/print-bridge-report";
import { pairableBridgeId } from "@/lib/print-bridge-client-config";
import { invalidateAuthoritativeConfiguration } from "@/server/database/authoritative-configuration";
import {
  normalizeReceiptPayment,
  readReceiptContact,
  receiptPaymentLines,
  receiptPaymentMethods,
  type ReceiptPaymentDetails,
} from "@/printing/receipt-payment";
import {
  activeKitchenPrintBypass,
  endKitchenPrintBypass,
  startKitchenPrintBypass,
} from "@/lib/kitchen-print-bypass";
import {
  buildThermalLayout,
  LOGO_DOCUMENT_TYPES,
  validateLogo,
  validateRenderJob,
} from "../../printing-core/thermal-layout.mjs";
import {
  normalizeReceiptLogoOptions,
  prepareReceiptLogo,
} from "../../printing-core/receipt-logo.mjs";
import {
  deleteReceiptLogoStatement,
  effectiveReceiptLogo,
  readReceiptLogos,
  saveReceiptLogoStatement,
  type ReceiptLogoScope,
} from "@/server/receipt-logo-store";

const authorizationSchema = z
  .object({
    printerId: z.string().min(1).max(160),
    documentType: z.enum([
      "FOOD_KOT",
      "BAR_TICKET",
      "DISPATCH_TICKET",
      "BILL",
      "RECEIPT",
      "INVOICE",
      "APP_ORDER",
      "TEST",
    ]),
    recordId: z.string().min(1).max(240),
    claimToken: z.string().min(1).max(128).optional(),
    copyIndex: z.number().int().min(0).max(2).default(0),
    reprintReason: z.string().trim().min(12).max(240).optional(),
    reprintId: z.string().uuid().optional(),
    testKind: z.enum(["BILL", "RECEIPT", "FOOD_KOT"]).optional(),
    testRenderingMode: z.enum(["TEXT_ESC_POS", "RASTER_ESC_POS"]).optional(),
    /**
     * Features the till's print bridge reports on /health. Only selects what
     * the envelope may carry; a wrong claim makes that bridge refuse the job.
     */
    bridgeFeatures: z.array(z.string().max(40)).max(20).optional(),
    /** The print app's version from its /health, recorded with the approval to diagnose. */
    bridgeVersion: z
      .string()
      .regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/)
      .optional(),
  })
  .strict();

function requirePermission(actor: ServerActor, permission: string) {
  if (!actor.permissions.includes(permission))
    throw new SerametHttpError(403, "Printer action is not authorized");
}
function manage(actor: ServerActor) {
  requireFullAuthentication(actor);
  requirePermission(actor, permissions.settingsHardwareManage);
}
function auditStatement(
  db: D1Database,
  actor: ServerActor,
  id: string,
  action: string,
  detail: string,
  metadata: unknown = {},
) {
  return db
    .prepare(
      `INSERT INTO audit_events
    (tenant_id,id,branch_id,actor_id,device_id,action,entity_type,entity_id,reason,correlation_id,session_id,metadata_json,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,id) DO NOTHING`,
    )
    .bind(
      actor.tenantId,
      id,
      actor.branchId,
      actor.id,
      actor.deviceId ?? null,
      action,
      "PRINT_JOB",
      id,
      detail,
      id,
      actor.sessionId ?? null,
      JSON.stringify(metadata),
      new Date().toISOString(),
    );
}
async function parse(request: Request, limit = 16000) {
  const reader = request.body?.getReader();
  let text = "";
  let size = 0;
  const decoder = new TextDecoder();
  if (reader)
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new SerametHttpError(413, "Printer request too large");
      }
      text += decoder.decode(value, { stream: true });
    }
  text += decoder.decode();
  try {
    return JSON.parse(text);
  } catch {
    throw new SerametHttpError(400, "Invalid printer request");
  }
}
function respond(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
export async function signPrintJob(job: Record<string, unknown>, key: string) {
  if (key.length < 32) throw new SerametHttpError(503, "Protected print signing is not configured");
  const bytes = new TextEncoder().encode(JSON.stringify(job));
  const payload = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = Array.from(
    new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(payload))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  return { payload, signature };
}
// The explicit SERAMET_PRINT_SIGNING_KEY wins. Otherwise derive a separate print
// master from the session secret every deployment already has, so printing needs no
// extra setup. The label keeps the two keys independent: a print key never signs sessions.
export async function printSigningMaster(
  env: Pick<SerametEnv, "SERAMET_PRINT_SIGNING_KEY" | "SERAMET_JWT_SECRET">,
) {
  if (env.SERAMET_PRINT_SIGNING_KEY && env.SERAMET_PRINT_SIGNING_KEY.length >= 32)
    return env.SERAMET_PRINT_SIGNING_KEY;
  if (!env.SERAMET_JWT_SECRET || env.SERAMET_JWT_SECRET.length < 32) return "";
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.SERAMET_JWT_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return Array.from(
    new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode("seramet-print-signing-master-v1"),
      ),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}
export async function deriveBridgeSigningKey(
  master: string,
  tenantId: string,
  branchId: string,
  bridgeId: string,
) {
  if (master.length < 32)
    throw new SerametHttpError(503, "Protected print signing is not configured");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(master),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return Array.from(
    new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(
          JSON.stringify(["seramet-print-v1", tenantId, branchId, bridgeId]),
        ),
      ),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function digest(value: unknown) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          JSON.stringify(value, (_key, item) =>
            item && typeof item === "object" && !Array.isArray(item)
              ? Object.fromEntries(
                  Object.keys(item)
                    .sort()
                    .map((key) => [key, item[key]]),
                )
              : item,
          ),
        ),
      ),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}
const receiptLogoSchema = z
  .object({
    scope: z.enum(["COMPANY", "BRANCH"]),
    printOptions: z
      .object({
        size: z.enum(["compact", "standard", "large"]),
        ink: z.enum(["balanced", "enhanced"]),
      })
      .strict()
      .optional(),
    logo: z
      .object({
        width: z.number().int(),
        height: z.number().int(),
        data: z.string().max(16000),
      })
      .strict(),
  })
  .strict();
const deliverySchema = z
  .object({
    v: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    id: z.string().min(1).max(300),
    tenantId: z.string().min(1),
    branchId: z.string().min(1),
    bridgeId: z.string().min(1),
    actorId: z.string().min(1),
    deliveryAttempt: z.number().int().min(0).max(2),
    expiresAt: z.number().int(),
    target: z.object({ id: z.string().min(1) }).passthrough(),
    recoveryId: z.string().min(1).optional(),
  })
  .passthrough();
type Delivery = z.infer<typeof deliverySchema>;
/** The audit entry that says a printer has taken a document, so it is never printed twice. */
export async function printReservationId(tenantId: string, branchId: string, jobId: string) {
  return `PRINT-DELIVERY:${await digest([tenantId, branchId, jobId])}:0`;
}
async function deliveryIdentity(job: Record<string, unknown>) {
  // The logo is branding, not the document: changing it must not block a retry.
  const {
    expiresAt: _expires,
    actorId: _actor,
    deliveryAttempt: _attempt,
    logo: _logo,
    ...stable
  } = job;
  return {
    fingerprint: await digest(stable),
    grantId: `PRINT-GRANT:${await digest([job.tenantId, job.branchId, job.id, job.recoveryId ?? "ORIGINAL"])}`,
    slotPrefix: `PRINT-DELIVERY:${await digest([job.tenantId, job.branchId, job.id])}:`,
  };
}
async function reserveDelivery(
  request: Request,
  env: SerametEnv,
  repository: TransactionRepository,
) {
  const db = env.SERAMET_DB!;
  const envelope = z
    .object({
      authorization: z.object({
        payload: z.string().max(256000),
        signature: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    })
    .strict()
    .parse(await parse(request, 300000));
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(
          atob(envelope.authorization.payload.replace(/-/g, "+").replace(/_/g, "/")),
          (c) => c.charCodeAt(0),
        ),
      ),
    );
  } catch {
    throw new SerametHttpError(403, "Invalid delivery evidence", "RELEASE_INVALID_EVIDENCE");
  }
  const job = deliverySchema.parse(decoded);
  const now = Date.now();
  if (job.expiresAt <= now || job.expiresAt > now + 120000)
    throw new SerametHttpError(403, "Expired delivery evidence", "RELEASE_EXPIRED");
  const key = await deriveBridgeSigningKey(
    await printSigningMaster(env),
    job.tenantId,
    job.branchId,
    job.bridgeId,
  );
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  if (
    !(await crypto.subtle.verify(
      "HMAC",
      cryptoKey,
      Uint8Array.from(envelope.authorization.signature.match(/../g)!, (v) => parseInt(v, 16)),
      new TextEncoder().encode(envelope.authorization.payload),
    ))
  )
    throw new SerametHttpError(403, "Invalid delivery evidence", "RELEASE_INVALID_EVIDENCE");
  const identity = await deliveryIdentity(job);
  const kitchenTicket = ["FOOD_KOT", "BAR_TICKET", "DISPATCH_TICKET"].includes(
    String(job.documentType),
  );
  const fallbackId =
    job.fallbackTarget && typeof job.fallbackTarget === "object"
      ? ((job.fallbackTarget as { id?: string }).id ?? "")
      : undefined;
  const readPrinter = (id: string) =>
    db
      .prepare(
        "SELECT payload_json FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND id=? AND device_type='PRINTER' AND trust_status<>'REVOKED'",
      )
      .bind(job.tenantId, job.branchId, id)
      .first<{ payload_json: string }>();
  // A slip waits on this request, so everything it checks is read at once and judged below.
  const [grant, state, configured, fallbackRow] = await Promise.all([
    db
      .prepare(
        "SELECT metadata_json,actor_id,created_at FROM audit_events WHERE tenant_id=? AND branch_id=? AND id=? AND action='PRINT_DELIVERY_AUTHORIZED'",
      )
      .bind(job.tenantId, job.branchId, identity.grantId)
      .first<{ metadata_json: string; actor_id: string; created_at: string }>(),
    kitchenTicket
      ? loadStateRecords(repository, job.tenantId, [
          { collection: "kitchenPrintObligations", id: String(job.sourceRecordId) },
        ])
      : undefined,
    readPrinter(job.target.id),
    fallbackId === undefined ? undefined : readPrinter(fallbackId),
  ]);
  const metadata = grant ? JSON.parse(grant.metadata_json) : null;
  if (
    !metadata ||
    metadata.fingerprint !== identity.fingerprint ||
    metadata.attempt !== job.deliveryAttempt
  )
    throw new SerametHttpError(403, "Unissued delivery evidence", "RELEASE_UNISSUED");
  if (kitchenTicket) {
    // Bridge possession of its signing key cannot extend the server's issued
    // release window. Legacy grant timestamps provide a conservative bound.
    const issuedExpiry = Number(metadata.expiresAt ?? Date.parse(grant!.created_at) + 90_000);
    if (
      !Number.isFinite(issuedExpiry) ||
      issuedExpiry <= Date.now() ||
      job.expiresAt > issuedExpiry
    )
      throw new SerametHttpError(
        403,
        "Expired or altered delivery evidence",
        "RELEASE_EXPIRED_OR_ALTERED",
      );
    const obligation = state?.kitchenPrintObligations?.find(
      (item) => item.id === job.sourceRecordId && item.branchId === job.branchId,
    );
    if (
      !obligation ||
      obligation.status !== "CLAIMED" ||
      obligation.claimToken !== job.claimToken ||
      obligation.claimedBy !== job.actorId
    )
      throw new SerametHttpError(
        409,
        "KOT claim is no longer active; reconcile before recovery",
        "RELEASE_CLAIM_INACTIVE",
      );
    if (obligation.automaticRecoveryClaim && env.SERAMET_PRINT_AUTO_RECOVERY_DISABLED === "true")
      throw new SerametHttpError(409, "Automatic print recovery paused", "RELEASE_RECOVERY_PAUSED");
    if (
      obligation.automaticRecoveryClaim &&
      !kitchenPrintAutoEligible(
        obligation,
        state?.orders.find(
          (order) => order.id === obligation.orderId && order.branchId === job.branchId,
        ),
      )
    )
      throw new SerametHttpError(
        409,
        "Kitchen ticket fulfillment changed; review before printing",
        "RELEASE_FULFILLMENT_CHANGED",
      );
  }
  const printer = printerConfigurationSchema.safeParse(
    configured ? JSON.parse(configured.payload_json).printing : null,
  );
  if (!printer.success || !printer.data.enabled || printer.data.bridgeId !== job.bridgeId)
    throw new SerametHttpError(
      403,
      "Bridge enrollment no longer active",
      "RELEASE_ENROLLMENT_INACTIVE",
    );
  if (
    job.printerConfigurationHash &&
    job.printerConfigurationHash !== (await digest({ ...printer.data, id: job.target.id }))
  )
    throw new SerametHttpError(
      409,
      "Printer configuration changed; reconcile before recovery",
      "RELEASE_CONFIGURATION_CHANGED",
    );
  if (fallbackId !== undefined) {
    const fallback = printerConfigurationSchema.safeParse(
      fallbackRow ? JSON.parse(fallbackRow.payload_json).printing : null,
    );
    if (
      !fallback.success ||
      !fallback.data.enabled ||
      fallback.data.bridgeId !== job.bridgeId ||
      job.fallbackConfigurationHash !== (await digest({ ...fallback.data, id: fallbackId }))
    )
      throw new SerametHttpError(
        409,
        "Fallback configuration changed; reconcile before recovery",
        "RELEASE_FALLBACK_CHANGED",
      );
  }
  const actor = {
    id: grant!.actor_id,
    tenantId: job.tenantId,
    branchId: job.branchId,
  } as ServerActor;
  // The original copy reservation is still unique. Before any copy crosses the
  // release boundary, compete with automatic recovery on the SAME immutable
  // claim gate. A late consume that read CLAIMED before settlement cannot win
  // after recovery fenced that claim (even on a different Cloudflare worker).
  if (kitchenTicket) {
    if (actor.id.startsWith("print-agent:cloud:")) {
      const authority = await branchAuthority(db, actor.tenantId, actor.branchId);
      if (authority.mode !== "CLOUD" || authority.pendingGrant)
        throw new SerametHttpError(409, "Branch PC owns printing");
    }
    if (
      !(await kitchenClaimGate(
        db,
        actor,
        String(job.sourceRecordId),
        String(job.claimToken),
        "RELEASE",
      ))
    )
      throw new SerametHttpError(
        409,
        "KOT claim fenced for recovery; do not print",
        "RELEASE_CLAIM_FENCED",
      );
  }
  // Recheck expiry immediately before the reservation. Gate wins are deliberately
  // conservative: if interrupted before reserving a copy, require reconciliation.
  if (job.expiresAt <= Date.now())
    throw new SerametHttpError(403, "Expired delivery evidence", "RELEASE_EXPIRED");
  // One insert decides which request releases the slip; the primary key refuses every other one.
  const consumed = await runStandalone(
    auditStatement(
      db,
      actor,
      `${identity.slotPrefix}${job.deliveryAttempt}`,
      "PRINT_DELIVERY_RESERVED",
      job.id,
      { grantId: identity.grantId },
    ),
  );
  if (consumed.meta?.changes !== 1)
    throw new SerametHttpError(
      409,
      "Delivery already reserved; reconcile physical output before recovery",
      "RELEASE_ALREADY_RESERVED",
    );
  return respond({ reserved: true });
}

/**
 * Both consume and automatic recovery claim the same tenant/branch/obligation/
 * claim-token audit key. Different copies share the gate; each copy still has
 * its own reservation slot. The unique PK, not timing or a browser lock, decides
 * which side may proceed. A failed/ambiguous write must never release bytes.
 */
export async function kitchenClaimGate(
  db: D1Database,
  actor: ServerActor,
  obligationId: string,
  claimToken: string,
  intent: "RELEASE" | "RECOVERY",
): Promise<boolean> {
  if (!claimToken || claimToken.startsWith("local:")) return false;
  const id = `PRINT-KOT-GATE:${await digest([actor.tenantId, actor.branchId, obligationId, claimToken])}`;
  const action = intent === "RELEASE" ? "PRINT_KOT_RELEASE_GATE" : "PRINT_KOT_RECOVERY_FENCE";
  const inserted = await runStandalone(auditStatement(db, actor, id, action, obligationId));
  if (inserted.meta?.changes === 1) return true;
  const saved = await db
    .prepare("SELECT action FROM audit_events WHERE tenant_id=? AND branch_id=? AND id=?")
    .bind(actor.tenantId, actor.branchId, id)
    .first<{ action: string }>();
  return saved?.action === action;
}

export async function fenceUnsentKitchenTicket(
  db: D1Database,
  actor: ServerActor,
  obligationId: string,
  claimToken: string,
  windowMs: number,
) {
  const proof = await kitchenTicketNeverReleased(
    db,
    actor.tenantId,
    actor.branchId,
    obligationId,
    windowMs,
  );
  if (!proof.proven) return proof;
  if (!(await kitchenClaimGate(db, actor, obligationId, claimToken, "RECOVERY")))
    return {
      proven: false as const,
      reason: "A release started for this claim; reconcile physical output",
    };
  // Also re-read old (pre-fence protocol) reservation records. Existing grants
  // must have expired before recovery is enabled during a version transition.
  return kitchenTicketNeverReleased(db, actor.tenantId, actor.branchId, obligationId, windowMs);
}

/**
 * Whether Seramet can prove that no printer was ever sent a kitchen ticket. A bridge prints
 * only after `reserveDelivery` records a PRINT_DELIVERY_RESERVED row for one of the ticket's
 * copies (`<obligation id>:<copy>`), and it accepts only approvals issued in the last 90
 * seconds. So with no reserved row and every approval older than `windowMs`, no copy of the
 * ticket reached a printer and none can later.
 */
export async function kitchenTicketNeverReleased(
  db: D1Database,
  tenantId: string,
  branchId: string,
  obligationId: string,
  windowMs: number,
  nowMs = Date.now(),
): Promise<{ proven: true } | { proven: false; reason: string }> {
  const copies = `${obligationId.replace(/[\\%_]/g, (c) => `\\${c}`)}:%`;
  const rows = await db
    .prepare(
      `SELECT action, MAX(created_at) AS latest, COUNT(*) AS n FROM audit_events
       WHERE tenant_id=? AND branch_id=? AND (
         (action IN ('PRINT_DELIVERY_AUTHORIZED','PRINT_DELIVERY_RESERVED') AND reason LIKE ? ESCAPE '\\')
         OR (action='PRINT_KOT_RELEASE_GATE' AND reason=?))
       GROUP BY action`,
    )
    .bind(tenantId, branchId, copies, obligationId)
    .all<{ action: string; latest: string | null; n: number }>();
  const byAction = new Map((rows.results ?? []).map((row) => [row.action, row]));
  if (Number(byAction.get("PRINT_DELIVERY_RESERVED")?.n ?? 0) > 0)
    return { proven: false, reason: "A copy of this ticket was released to a printer" };
  if (Number(byAction.get("PRINT_KOT_RELEASE_GATE")?.n ?? 0) > 0)
    return {
      proven: false,
      reason: "Release began for a claim of this ticket; reconcile physical output",
    };
  const latest = byAction.get("PRINT_DELIVERY_AUTHORIZED")?.latest;
  if (latest && (!Number.isFinite(Date.parse(latest)) || nowMs - Date.parse(latest) < windowMs))
    return { proven: false, reason: "This ticket's print approval may still be released" };
  return { proven: true };
}

export async function authorizeDelivery(
  db: D1Database,
  actor: ServerActor,
  job: Record<string, unknown>,
  /** Which print app asked, reported by the till from the bridge's /health (diagnosis only). */
  bridgeVersion?: string,
): Promise<Delivery> {
  const identity = await deliveryIdentity(job);
  // Only a recovery print counts the attempts before it.
  const prior =
    job.recoveryId && !String(job.actorId).startsWith("print-agent:cloud:")
      ? await db
          .prepare(
            "SELECT COUNT(*) n FROM audit_events WHERE tenant_id=? AND branch_id=? AND action='PRINT_DELIVERY_RESERVED' AND id IN (?,?,?)",
          )
          .bind(
            actor.tenantId,
            actor.branchId,
            `${identity.slotPrefix}0`,
            `${identity.slotPrefix}1`,
            `${identity.slotPrefix}2`,
          )
          .first<{ n: number }>()
      : null;
  const attempt = Number(prior?.n ?? 0);
  if (attempt > 2)
    throw new SerametHttpError(
      409,
      "Delivery attempt limit reached; reconcile without another automatic attempt",
    );
  const issued = await runStandalone(
    auditStatement(db, actor, identity.grantId, "PRINT_DELIVERY_AUTHORIZED", String(job.id), {
      fingerprint: identity.fingerprint,
      attempt,
      expiresAt: job.expiresAt,
      ...(bridgeVersion ? { bridgeVersion } : {}),
    }),
  );
  if (issued.meta?.changes === 1) return deliverySchema.parse({ ...job, deliveryAttempt: attempt });
  // Already issued: the first grant stands, and only for the same document.
  const saved = await db
    .prepare(
      "SELECT metadata_json,created_at FROM audit_events WHERE tenant_id=? AND branch_id=? AND id=?",
    )
    .bind(actor.tenantId, actor.branchId, identity.grantId)
    .first<{ metadata_json: string; created_at: string }>();
  const metadata = JSON.parse(saved!.metadata_json);
  if (metadata.fingerprint !== identity.fingerprint)
    throw new SerametHttpError(409, "Altered print identity; reconcile before replacement");
  // Kitchen recovery relies on an immutable release window. Financial documents
  // retain their existing retry semantics; the unique copy reservation still
  // prevents a second original for them.
  const kitchen = ["FOOD_KOT", "BAR_TICKET", "DISPATCH_TICKET"].includes(String(job.documentType));
  const expiresAt = kitchen
    ? Math.min(
        Number(job.expiresAt),
        Number(metadata.expiresAt ?? Date.parse(saved!.created_at) + 90_000),
      )
    : Number(job.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
    throw new SerametHttpError(
      409,
      "Original print approval expired; reconcile before recovery",
      "AUTHORIZATION_EXPIRED",
    );
  return deliverySchema.parse({ ...job, expiresAt, deliveryAttempt: metadata.attempt });
}

const categoryStationSchema = z
  .object({
    branchId: z.string().min(1),
    category: z.string().trim().min(1).max(120),
    stationId: z.string().min(1).nullable(),
  })
  .strict();

export async function handlePrintingApi(
  request: Request,
  env: SerametEnv,
  repository: TransactionRepository,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/seramet/printing/")) return null;
  const db = env.SERAMET_DB;
  if (!db) throw new SerametHttpError(503, "Authoritative printer configuration is unavailable");
  if (url.pathname === "/api/seramet/printing/wake") {
    if (
      !env.SERAMET_REALTIME_HUB ||
      request.method !== "GET" ||
      request.headers.get("upgrade")?.toLowerCase() !== "websocket"
    )
      return respond({}, 404);
    const { r, id } = await verifyBridgeRequest(
      db,
      { payload: url.searchParams.get("payload"), signature: url.searchParams.get("signature") },
      async (tenant, branch, bridge) =>
        deriveBridgeSigningKey(await printSigningMaster(env), tenant, branch, bridge),
      Date.now(),
      true,
    );
    return connectToRealtimeHub(
      env.SERAMET_REALTIME_HUB,
      request,
      {
        tenantId: r.tenantId,
        actorId: id,
        branchId: r.branchId,
        branches: [r.branchId],
        printWakeOnly: true,
      },
      { events: [], truncated: false },
    );
  }
  // This endpoint consumes an issued, signed capability, not browser scope headers.
  if (url.pathname === "/api/seramet/printing/consume" && request.method === "POST")
    return reserveDelivery(request, env, repository);
  if (url.pathname === "/api/seramet/printing/bridge-report" && request.method === "POST")
    return respond(
      await acceptBridgeReport(
        db,
        await parse(request, 64_000),
        async (tenantId, branchId, bridgeId) =>
          deriveBridgeSigningKey(await printSigningMaster(env), tenantId, branchId, bridgeId),
        Date.now(),
        (scope, deviceId) => bridgeWork(request, env, repository, scope, deviceId),
      ),
    );
  const actor = await authenticateSerametRequest(request, env);
  if (url.pathname === "/api/seramet/printing/client-failure" && request.method === "POST") {
    // A browser observation is not a signed bridge outcome and never grants recovery.
    if (
      ![
        permissions.ordersUpdate,
        permissions.invoicesManage,
        permissions.integrationsOrdersManage,
        permissions.settingsHardwareManage,
      ].some((permission) => actor.permissions.includes(permission))
    )
      throw new SerametHttpError(403, "Print diagnostics are not authorized");
    const input = z
      .object({
        recordId: z.string().regex(/^[A-Za-z0-9:_-]{1,260}$/),
        copyIndex: z.number().int().min(0).max(2),
        documentType: z.enum([
          "FOOD_KOT",
          "BAR_TICKET",
          "DISPATCH_TICKET",
          "BILL",
          "INVOICE",
          "RECEIPT",
          "APP_ORDER",
          "TEST",
        ]),
        code: z
          .string()
          .regex(
            /^(?:AUTHORIZATION|BRIDGE|CLIENT|NOT_SENT|UNCERTAIN|CANCELLED|RELEASE)_[A-Z0-9_]{1,70}$/,
          ),
      })
      .strict()
      .parse(await parse(request, 2048));
    await new DatabaseRateLimiter(db).consume(`${actor.tenantId}:${actor.branchId}:${actor.id}`, {
      bucket: "print-client-diagnostics",
      limit: 120,
      windowSeconds: 60,
    });
    const collection = ["FOOD_KOT", "BAR_TICKET", "DISPATCH_TICKET"].includes(input.documentType)
      ? "kitchenPrintObligations"
      : input.documentType === "RECEIPT"
        ? "receipts"
        : input.documentType === "APP_ORDER"
          ? "orders"
          : "bills";
    if (input.documentType === "TEST") manage(actor);
    else {
      requirePermission(
        actor,
        collection === "kitchenPrintObligations"
          ? permissions.ordersUpdate
          : collection === "orders"
            ? permissions.integrationsOrdersManage
            : permissions.invoicesManage,
      );
      const state = await loadStateRecords(repository, actor.tenantId, [
        { collection, id: input.recordId },
      ]);
      if (
        !(state[collection] ?? []).some(
          (record) => record.id === input.recordId && record.branchId === actor.branchId,
        )
      )
        throw new SerametHttpError(404, "Print record unavailable in this branch");
    }
    const jobId =
      input.documentType === "APP_ORDER"
        ? appReceiptJobId(input.recordId, input.copyIndex)
        : collection === "kitchenPrintObligations"
          ? `${input.recordId}:${input.copyIndex}`
          : input.documentType === "TEST"
            ? `TEST:${actor.id}:${input.recordId}:${input.copyIndex}`
            : `${input.documentType}:${input.recordId}:${input.copyIndex}`;
    // Dedupe repeated client reports in a short bucket. No customer data or
    // arbitrary exception text enters the audit; status cannot alter a print grant.
    const id = `PRINT-CLIENT:${await digest([actor.tenantId, actor.branchId, jobId, input.documentType, input.code, Math.floor(Date.now() / 60000)])}`;
    await runStandalone(
      auditStatement(db, actor, id, "PRINT_CLIENT_FAILURE", jobId, {
        source: "CLIENT_REPORTED",
        stage: "CLIENT_UNCONFIRMED",
        code: input.code,
        jobId,
        documentType: input.documentType,
        eventAt: new Date().toISOString(),
      }),
    );
    return respond({ recorded: true });
  }
  if (url.pathname === "/api/seramet/printing/bridge-reports" && request.method === "GET") {
    requirePermission(actor, permissions.settingsHardwareView);
    return respond(await readBridgeReports(db, actor));
  }
  if (url.pathname === "/api/seramet/printing/enrollment" && request.method === "POST") {
    manage(actor);
    const input = z
      .object({ bridgeId: z.string().min(8).max(160) })
      .strict()
      .parse(await parse(request));
    const rows =
      (
        await db
          .prepare(
            "SELECT payload_json FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND device_type='PRINTER' AND trust_status<>'REVOKED'",
          )
          .bind(actor.tenantId, actor.branchId)
          .all<{ payload_json: string }>()
      ).results ?? [];
    // "Connect this PC" pairs a bridge before any printer names it, so a fresh
    // machine identity is allowed; hardware managers could create one anyway.
    if (
      !pairableBridgeId.test(input.bridgeId) &&
      !rows.some((row) => {
        const config = printerConfigurationSchema.safeParse(JSON.parse(row.payload_json).printing);
        return config.success && config.data.enabled && config.data.bridgeId === input.bridgeId;
      })
    )
      throw new SerametHttpError(403, "Configured branch bridge required");
    const signingKey = await deriveBridgeSigningKey(
      await printSigningMaster(env),
      actor.tenantId,
      actor.branchId,
      input.bridgeId,
    );
    await auditStatement(
      db,
      actor,
      `PRINT-ENROLL:${crypto.randomUUID()}`,
      "PRINT_BRIDGE_ENROLLED",
      input.bridgeId,
    ).run();
    return respond({
      bridgeId: input.bridgeId,
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      signingKey,
      authorizationEndpoint: `${url.origin}/api/seramet/printing/consume`,
    });
  }
  if (url.pathname === "/api/seramet/printing/printers" && request.method === "GET") {
    requirePermission(actor, permissions.settingsHardwareView);
    const rows = await db
      .prepare(
        "SELECT id,payload_json FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND device_type='PRINTER' AND trust_status<>'REVOKED'",
      )
      .bind(actor.tenantId, actor.branchId)
      .all<{ id: string; payload_json: string }>();
    const printers = (rows.results ?? []).flatMap((row) => {
      const parsed = printerConfigurationSchema.safeParse(JSON.parse(row.payload_json).printing);
      return parsed.success ? [{ ...parsed.data, id: row.id }] : [];
    });
    return respond({ printers });
  }
  if (url.pathname === "/api/seramet/printing/printers" && request.method === "POST") {
    manage(actor);
    const raw = await parse(request);
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new SerametHttpError(400, "Invalid printer configuration");
    const { updateBranchMode, ...configuration } = raw;
    if (updateBranchMode !== undefined && typeof updateBranchMode !== "boolean")
      throw new SerametHttpError(400, "Invalid branch mode operation");
    const result = printerConfigurationSchema.safeParse(configuration);
    if (!result.success) throw new SerametHttpError(400, "Invalid printer configuration");
    const printer = result.data;
    if (printer.branchId !== actor.branchId)
      throw new SerametHttpError(403, "Printer must belong to the active branch");
    if (
      printer.host &&
      /^(127\.|localhost$|::1$)/i.test(printer.host) &&
      resolveRuntimeConfiguration(env).environment !== "development"
    ) {
      throw new SerametHttpError(400, "Loopback printers are restricted to local development");
    }
    const id = printer.id ?? crypto.randomUUID();
    const existing = await db
      .prepare("SELECT branch_id,trust_status FROM hardware_devices WHERE tenant_id=? AND id=?")
      .bind(actor.tenantId, id)
      .first<{ branch_id: string; trust_status: string }>();
    if (existing && existing.branch_id !== actor.branchId)
      throw new SerametHttpError(403, "Cross-branch printer replacement denied");
    if (existing?.trust_status === "REVOKED")
      throw new SerametHttpError(404, "This printer was deleted. Add it again as a new printer.");
    if (printer.fallbackPrinterId) {
      const fallback = await db
        .prepare(
          "SELECT id,payload_json FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND id=? AND device_type='PRINTER' AND trust_status<>'REVOKED'",
        )
        .bind(actor.tenantId, actor.branchId, printer.fallbackPrinterId)
        .first<{ id: string; payload_json: string }>();
      if (!fallback || printer.fallbackPrinterId === id)
        throw new SerametHttpError(400, "Invalid branch fallback printer");
      const fallbackConfig = printerConfigurationSchema.safeParse(
        JSON.parse(fallback.payload_json).printing,
      );
      if (
        fallbackConfig.success &&
        [printer.renderingMode, fallbackConfig.data.renderingMode].includes("RASTER_ESC_POS") &&
        printer.paperWidth !== fallbackConfig.data.paperWidth
      )
        throw new SerametHttpError(400, "Raster fallback requires the same paper profile");
    }
    const stations =
      (
        await db
          .prepare("SELECT code,name FROM stations WHERE tenant_id=? AND branch_id=? AND active=1")
          .bind(actor.tenantId, actor.branchId)
          .all<{ code: string; name: string }>()
      ).results ?? [];
    const stationKeys = new Set<string>();
    for (const key of printer.stations) {
      const station = stations.find(
        (item) => item.code === key || item.name === key || item.name.toUpperCase() === key,
      );
      if (!station)
        throw new SerametHttpError(400, "Station is not configured in the active branch");
      for (const alias of [station.code, station.name, station.name.toUpperCase()])
        stationKeys.add(alias);
    }
    const saved = { ...printer, id, stations: [...stationKeys] };
    const configurationWrite = db
      .prepare(
        `INSERT INTO hardware_devices
      (tenant_id,id,branch_id,device_type,name,trust_status,registered_by,registered_at,payload_json)
      VALUES (?,?,?,'PRINTER',?,'ACTIVE',?,?,?) ON CONFLICT(tenant_id,id) DO UPDATE SET
      name=excluded.name,payload_json=excluded.payload_json
      WHERE hardware_devices.branch_id=excluded.branch_id AND hardware_devices.trust_status<>'REVOKED'`,
      )
      .bind(
        actor.tenantId,
        id,
        actor.branchId,
        printer.name,
        actor.id,
        new Date().toISOString(),
        JSON.stringify({
          printing: saved,
          enabled: printer.enabled,
          healthStatus: "UNKNOWN",
          outputRoles: [],
        }),
      );
    const branchRow = await db
      .prepare("SELECT payload_json FROM branches WHERE tenant_id=? AND id=?")
      .bind(actor.tenantId, actor.branchId)
      .first<{ payload_json: string }>();
    if (!branchRow) throw new SerametHttpError(403, "Authoritative branch unavailable");
    const branchPayload = JSON.parse(branchRow.payload_json);
    const written = await db.batch([
      configurationWrite,
      ...(updateBranchMode === false
        ? []
        : [
            db.prepare("UPDATE branches SET payload_json=? WHERE tenant_id=? AND id=?").bind(
              JSON.stringify({
                ...branchPayload,
                metadata: { ...branchPayload.metadata, kitchenMode: printer.kitchenMode },
              }),
              actor.tenantId,
              actor.branchId,
            ),
          ]),
      auditStatement(
        db,
        actor,
        `PRINT-CONFIG:${crypto.randomUUID()}`,
        "PRINTER_CONFIGURED",
        `Printer ${id}`,
      ),
    ]);
    // A printer deleted between the checks above and this write is left as it was.
    if (written[0]?.meta?.changes === 0)
      throw new SerametHttpError(404, "This printer was deleted. Add it again as a new printer.");
    await invalidateAuthoritativeConfiguration(db, actor.tenantId);
    return respond({ printer: saved }, 201);
  }
  const printerRoute = /^\/api\/seramet\/printing\/printers\/([^/]+)$/.exec(url.pathname);
  if (printerRoute && request.method === "DELETE") {
    manage(actor);
    const id = decodeURIComponent(printerRoute[1]!);
    const rows =
      (
        await db
          .prepare(
            "SELECT id,name,payload_json FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND device_type='PRINTER' AND trust_status<>'REVOKED'",
          )
          .bind(actor.tenantId, actor.branchId)
          .all<{ id: string; name: string; payload_json: string }>()
      ).results ?? [];
    const target = rows.find((row) => row.id === id);
    if (!target) throw new SerametHttpError(404, "Printer not found in this branch");
    const dependent = rows.find((row) => {
      if (row.id === id) return false;
      const parsed = printerConfigurationSchema.safeParse(JSON.parse(row.payload_json).printing);
      return parsed.success && parsed.data.fallbackPrinterId === id;
    });
    if (dependent)
      throw new SerametHttpError(
        409,
        `${dependent.name} uses this printer as its backup. Choose another backup there first.`,
      );
    // A route's stored payload carries its fallback too, so both are cleared.
    const fallbackRoutes =
      (
        await db
          .prepare(
            "SELECT id,payload_json FROM print_routes WHERE tenant_id=? AND fallback_device_id=?",
          )
          .bind(actor.tenantId, id)
          .all<{ id: string; payload_json: string }>()
      ).results ?? [];
    // Deleting keeps the device record so past print jobs still point at it. It is revoked,
    // which every printer lookup and the branch configuration skip, and retired, so device
    // activation cannot bring it back. Only the request that revokes it records the deletion.
    const deleted = await db.batch([
      db
        .prepare(
          "UPDATE hardware_devices SET trust_status='REVOKED',lifecycle_state='RETIRED' WHERE tenant_id=? AND branch_id=? AND id=? AND trust_status<>'REVOKED'",
        )
        .bind(actor.tenantId, actor.branchId, id),
      db
        .prepare("DELETE FROM print_routes WHERE tenant_id=? AND primary_device_id=?")
        .bind(actor.tenantId, id),
      ...fallbackRoutes.map((route) => {
        const payload = JSON.parse(route.payload_json || "{}") as Record<string, unknown>;
        delete payload["fallbackDeviceId"];
        return db
          .prepare(
            "UPDATE print_routes SET fallback_device_id=NULL,payload_json=? WHERE tenant_id=? AND id=?",
          )
          .bind(JSON.stringify(payload), actor.tenantId, route.id);
      }),
      auditStatement(
        db,
        actor,
        `PRINT-DELETE:${id}`,
        "PRINTER_DELETED",
        `Printer ${id} (${target.name})`,
      ),
    ]);
    if (deleted[0]?.meta?.changes === 0)
      throw new SerametHttpError(404, "Printer not found in this branch");
    await invalidateAuthoritativeConfiguration(db, actor.tenantId);
    return respond({ deleted: id });
  }
  if (url.pathname === "/api/seramet/printing/receipt-logo") {
    if (request.method === "GET")
      return respond(await readReceiptLogos(db, actor.tenantId, actor.branchId));
    if (request.method !== "PUT" && request.method !== "DELETE")
      return respond({ code: "NOT_FOUND" }, 404);
    manage(actor);
    const put =
      request.method === "PUT" ? receiptLogoSchema.safeParse(await parse(request, 32000)) : null;
    if (put && !put.success) throw new SerametHttpError(400, "Choose an image to use as the logo.");
    const scope: ReceiptLogoScope =
      (put?.data?.scope ?? url.searchParams.get("scope")) === "BRANCH" ? "BRANCH" : "COMPANY";
    // The company logo prints in every branch, so it also needs organisation rights.
    if (scope === "COMPANY") requirePermission(actor, permissions.settingsOrganisationManage);
    if (request.method === "DELETE") {
      await db.batch([
        deleteReceiptLogoStatement(db, actor.tenantId, actor.branchId, scope),
        auditStatement(
          db,
          actor,
          `RECEIPT-LOGO:${crypto.randomUUID()}`,
          "RECEIPT_LOGO_REMOVED",
          scope === "BRANCH" ? `Branch ${actor.branchId} logo removed` : "Company logo removed",
        ),
      ]);
      return respond(await readReceiptLogos(db, actor.tenantId, actor.branchId));
    }
    const logo = put!.data!.logo;
    try {
      validateLogo(logo);
    } catch {
      throw new SerametHttpError(
        400,
        "This image can't be printed as a receipt logo. Try another.",
      );
    }
    const existing = put!.data!.printOptions
      ? undefined
      : await readReceiptLogos(db, actor.tenantId, actor.branchId);
    const printOptions = normalizeReceiptLogoOptions(
      put!.data!.printOptions ??
        (scope === "BRANCH" ? existing?.branch?.printOptions : existing?.company?.printOptions),
    );
    await db.batch([
      saveReceiptLogoStatement(db, {
        tenantId: actor.tenantId,
        branchId: actor.branchId,
        scope,
        logo,
        printOptions,
        actorId: actor.id,
        now: new Date().toISOString(),
      }),
      auditStatement(
        db,
        actor,
        `RECEIPT-LOGO:${crypto.randomUUID()}`,
        "RECEIPT_LOGO_SAVED",
        scope === "BRANCH" ? `Branch ${actor.branchId} logo saved` : "Company logo saved",
        { width: logo.width, height: logo.height, printOptions },
      ),
    ]);
    return respond(await readReceiptLogos(db, actor.tenantId, actor.branchId));
  }
  if (url.pathname === "/api/seramet/printing/receipt-payment" && request.method === "PUT") {
    // How customers pay this branch by M-Pesa, printed below the grand total on
    // receipts, bills and invoices. Also a setup step, so whoever may run setup can set it.
    requireFullAuthentication(actor);
    if (
      !actor.permissions.includes(permissions.settingsHardwareManage) &&
      !actor.permissions.includes(permissions.setupManage)
    )
      requirePermission(actor, permissions.settingsHardwareManage);
    const parsedInput = z
      .object({
        branchId: z.string().min(1).optional(),
        contact: z
          .object({
            templates: templateSchema.optional(),
            typography: z
              .object({
                family: z.enum(["Roboto", "Classic"]),
                size: z.enum(["small", "normal", "large"]),
                spacing: z.union([z.literal(1), z.literal(1.5), z.literal(2)]),
              })
              .strict()
              .optional(),
            location: z
              .string()
              .trim()
              .max(120)
              .regex(/^[^\p{Cc}]*$/u),
            phone: z
              .string()
              .trim()
              .max(40)
              .regex(/^[^\p{Cc}]*$/u),
            socials: z
              .array(
                z
                  .string()
                  .trim()
                  .min(1)
                  .max(64)
                  .regex(/^[^\p{Cc}]*$/u),
              )
              .max(3),
          })
          .strict()
          .optional(),
        method: z.enum(["NONE", ...receiptPaymentMethods]),
        number: z.string().max(40).optional(),
        accountNumber: z.string().max(40).optional(),
      })
      .strict()
      .safeParse(await parse(request, 100000));
    if (!parsedInput.success)
      throw new SerametHttpError(
        400,
        parsedInput.error.issues.some((i) => i.path.includes("templates"))
          ? "Invalid print template rows."
          : "Choose how customers pay you by M-Pesa.",
      );
    const input = parsedInput.data;
    const branchId = input.branchId ?? actor.branchId;
    if (
      branchId !== actor.branchId &&
      actor.branchScope.type !== "ALL" &&
      !actor.assignedBranchIds.includes(branchId)
    )
      throw new SerametHttpError(403, "Printer action is not authorized");
    let details: ReceiptPaymentDetails | undefined;
    if (input.method !== "NONE") {
      const normalized = normalizeReceiptPayment(input);
      if (!normalized.ok) throw new SerametHttpError(400, normalized.message);
      details = normalized.details;
    }
    const branchRow = await db
      .prepare("SELECT payload_json FROM branches WHERE tenant_id=? AND id=?")
      .bind(actor.tenantId, branchId)
      .first<{ payload_json: string }>();
    if (!branchRow) throw new SerametHttpError(404, "Branch not found");
    const branchPayload = JSON.parse(branchRow.payload_json) as {
      metadata?: Record<string, unknown>;
    };
    const { receiptPayment: before, ...otherMetadata } = branchPayload.metadata ?? {};
    const previousContact = otherMetadata["receiptContact"];
    if (input.contact)
      otherMetadata["receiptContact"] = {
        ...input.contact,
        templates: input.contact.templates ?? readReceiptContact(branchPayload.metadata).templates,
        typography:
          input.contact.typography ?? readReceiptContact(branchPayload.metadata).typography,
      };
    await db.batch([
      db.prepare("UPDATE branches SET payload_json=? WHERE tenant_id=? AND id=?").bind(
        JSON.stringify({
          ...branchPayload,
          metadata: details ? { ...otherMetadata, receiptPayment: details } : otherMetadata,
        }),
        actor.tenantId,
        branchId,
      ),
      auditStatement(
        db,
        actor,
        `RECEIPT-PAYMENT:${crypto.randomUUID()}`,
        "RECEIPT_PAYMENT_SET",
        `Branch ${branchId}: ${details ? receiptPaymentLines(details).join(", ") : "removed"}`,
        {
          before: before ?? null,
          after: details ?? null,
          ...(input.contact
            ? { previousContact: previousContact ?? null, contact: input.contact }
            : {}),
        },
      ),
    ]);
    await invalidateAuthoritativeConfiguration(db, actor.tenantId);
    return respond({ branchId, receiptPayment: details ?? null });
  }
  if (url.pathname === "/api/seramet/printing/kitchen-mode" && request.method === "PUT") {
    // How kitchen orders reach the kitchen, for a branch with or without printers. It is also
    // an onboarding step, so whoever may run setup can choose it as well.
    requireFullAuthentication(actor);
    if (
      !actor.permissions.includes(permissions.settingsHardwareManage) &&
      !actor.permissions.includes(permissions.setupManage)
    )
      requirePermission(actor, permissions.settingsHardwareManage);
    const parsedMode = z
      .object({
        branchId: z.string().min(1).optional(),
        barScreen: z.boolean().optional(),
        dispatchWholeOrder: z.boolean().optional(),
        kitchenMode: z.enum([
          "KDS_ONLY",
          "PRINTER_ONLY",
          "KDS_AND_PRINTER",
          "NO_DEDICATED_KITCHEN_SYSTEM",
        ]),
      })
      .strict()
      .safeParse(await parse(request));
    if (!parsedMode.success)
      throw new SerametHttpError(400, "Choose how orders reach the kitchen.");
    const input = parsedMode.data;
    if (input.barScreen !== undefined || input.dispatchWholeOrder !== undefined)
      requirePermission(actor, permissions.settingsHardwareManage);
    const branchId = input.branchId ?? actor.branchId;
    if (
      branchId !== actor.branchId &&
      actor.branchScope.type !== "ALL" &&
      !actor.assignedBranchIds.includes(branchId)
    )
      throw new SerametHttpError(403, "Printer action is not authorized");
    const branchRow = await db
      .prepare("SELECT payload_json FROM branches WHERE tenant_id=? AND id=?")
      .bind(actor.tenantId, branchId)
      .first<{ payload_json: string }>();
    if (!branchRow) throw new SerametHttpError(404, "Branch not found");
    const branchPayload = JSON.parse(branchRow.payload_json) as {
      metadata?: Record<string, unknown>;
    };
    if (input.barScreen) {
      const station = await db
        .prepare(
          "SELECT id FROM stations WHERE tenant_id=? AND branch_id=? AND active=1 AND station_type IN ('BAR','COFFEE') LIMIT 1",
        )
        .bind(actor.tenantId, branchId)
        .first();
      if (!station) throw new SerametHttpError(400, "Add an active bar or coffee station first.");
    }
    // Turning it on adds the Dispatch station when the branch has none, so that its printer can
    // be chosen on the Printers tab. An existing one keeps its name.
    const dispatchStation = input.dispatchWholeOrder
      ? await db
          .prepare(
            "SELECT id,active FROM stations WHERE tenant_id=? AND branch_id=? AND station_type='DISPATCH' ORDER BY active DESC LIMIT 1",
          )
          .bind(actor.tenantId, branchId)
          .first<{ id: string; active: number }>()
      : undefined;
    const stationStatements =
      input.dispatchWholeOrder && Number(dispatchStation?.active ?? 0) !== 1
        ? [
            dispatchStation
              ? db
                  .prepare("UPDATE stations SET active=1 WHERE tenant_id=? AND id=?")
                  .bind(actor.tenantId, dispatchStation.id)
              : db
                  .prepare(
                    `INSERT INTO stations (tenant_id,id,branch_id,code,name,station_type,active,payload_json)
                     VALUES (?,?,?,'DISPATCH','Dispatch','DISPATCH',1,'{}')`,
                  )
                  .bind(actor.tenantId, `station-${branchId}-dispatch`, branchId),
          ]
        : [];
    const dispatchSetting =
      input.dispatchWholeOrder === undefined
        ? {}
        : { [DISPATCH_WHOLE_ORDER]: input.dispatchWholeOrder };
    const capabilities = branchPayload.metadata?.["capabilities"];
    const barSetting =
      input.barScreen === undefined
        ? {}
        : {
            capabilities: {
              ...(typeof capabilities === "object" && capabilities !== null ? capabilities : {}),
              BAR_MODULE: input.barScreen,
            },
          };
    await db.batch([
      ...stationStatements,
      db.prepare("UPDATE branches SET payload_json=? WHERE tenant_id=? AND id=?").bind(
        JSON.stringify({
          ...branchPayload,
          metadata: {
            ...branchPayload.metadata,
            kitchenMode: input.kitchenMode,
            ...barSetting,
            ...dispatchSetting,
          },
        }),
        actor.tenantId,
        branchId,
      ),
      auditStatement(
        db,
        actor,
        `KITCHEN-MODE:${crypto.randomUUID()}`,
        "KITCHEN_MODE_SET",
        `Branch ${branchId}: ${input.kitchenMode}` +
          (input.barScreen === undefined ? "" : `; bar screen: ${input.barScreen}`) +
          (input.dispatchWholeOrder === undefined
            ? ""
            : `; whole order at dispatch: ${input.dispatchWholeOrder}`),
      ),
    ]);
    await invalidateAuthoritativeConfiguration(db, actor.tenantId);
    return respond({ branchId, kitchenMode: input.kitchenMode });
  }
  if (url.pathname === "/api/seramet/printing/category-stations") {
    // Where the dishes of each menu category are made, which decides whose ticket they print on.
    const chosen =
      request.method === "PUT" ? categoryStationSchema.safeParse(await parse(request)) : undefined;
    if (chosen && !chosen.success)
      throw new SerametHttpError(400, "Choose a category and where it is made.");
    const branchId = chosen?.data?.branchId ?? url.searchParams.get("branchId") ?? actor.branchId;
    if (
      branchId !== actor.branchId &&
      actor.branchScope.type !== "ALL" &&
      !actor.assignedBranchIds.includes(branchId)
    )
      throw new SerametHttpError(403, "Printer action is not authorized");
    requirePermission(actor, permissions.settingsHardwareManage);
    if (chosen?.data) {
      requireFullAuthentication(actor);
      const { category, stationId } = chosen.data;
      if (
        stationId !== null &&
        !(await db
          .prepare(
            "SELECT id FROM stations WHERE tenant_id=? AND branch_id=? AND id=? AND active=1",
          )
          .bind(actor.tenantId, branchId, stationId)
          .first())
      )
        throw new SerametHttpError(400, "That station is no longer in use. Refresh the page.");
      const stamp = new Date().toISOString();
      const inCategory = `(SELECT id FROM menu_catalog_items
        WHERE tenant_id=? AND category_code=? AND active=1)`;
      await db.batch([
        // An item without a station of its own at the branch uses its general one. To choose "no
        // ticket" here, other branches first keep that general station as their own.
        ...(stationId === null
          ? [
              db
                .prepare(
                  `UPDATE menu_item_branch_settings SET updated_at=?,station_id=
                     (SELECT s.id FROM menu_catalog_items m
                      JOIN stations s ON s.tenant_id=m.tenant_id AND s.id=m.station_id AND s.active=1
                      WHERE m.tenant_id=menu_item_branch_settings.tenant_id
                        AND m.id=menu_item_branch_settings.menu_item_id
                        AND s.branch_id=menu_item_branch_settings.branch_id)
                   WHERE tenant_id=? AND branch_id<>? AND station_id IS NULL
                     AND menu_item_id IN ${inCategory}`,
                )
                .bind(stamp, actor.tenantId, branchId, actor.tenantId, category),
              db
                .prepare(
                  `UPDATE menu_catalog_items SET station_id=NULL,updated_at=?
                   WHERE tenant_id=? AND category_code=? AND active=1 AND station_id IS NOT NULL`,
                )
                .bind(stamp, actor.tenantId, category),
            ]
          : []),
        db
          .prepare(
            `UPDATE menu_item_branch_settings SET station_id=?,updated_at=?
             WHERE tenant_id=? AND branch_id=? AND menu_item_id IN ${inCategory}`,
          )
          .bind(stationId, stamp, actor.tenantId, branchId, actor.tenantId, category),
        auditStatement(
          db,
          actor,
          `CATEGORY-STATION:${crypto.randomUUID()}`,
          "CATEGORY_STATION_SET",
          `Branch ${branchId}: ${category} made at ${stationId ?? "no station"}`,
        ),
      ]);
      // Open tills reload their menu, so the next order already goes to the right place.
      await publishRealtimeEvent(
        db,
        {
          tenantId: actor.tenantId,
          branchId,
          topic: "menu",
          entityType: "MENU_CATEGORY",
          entityId: category,
          eventType: "MENU_STATIONS_CHANGED",
          correlationId: crypto.randomUUID(),
        },
        env.SERAMET_REALTIME_HUB,
      ).catch(() => undefined);
    } else if (request.method !== "GET") throw new SerametHttpError(405, "Not supported");
    const rows = await db
      .prepare(
        `SELECT m.category_code AS category,COALESCE(b.station_id,m.station_id) AS station_id,
                COUNT(*) AS items
         FROM menu_catalog_items m
         JOIN menu_item_branch_settings b ON b.tenant_id=m.tenant_id AND b.menu_item_id=m.id
           AND b.branch_id=?
         WHERE m.tenant_id=? AND m.active=1 AND m.sellable=1
         GROUP BY m.category_code,COALESCE(b.station_id,m.station_id) ORDER BY m.category_code`,
      )
      .bind(branchId, actor.tenantId)
      .all<{ category: string; station_id: string | null; items: number }>();
    return respond({
      branchId,
      categories: (rows.results ?? []).map((row) => ({
        category: row.category,
        stationId: row.station_id,
        items: Number(row.items),
      })),
    });
  }
  if (url.pathname === "/api/seramet/printing/dispatch-bypass") {
    // Lets the active branch send orders to the kitchen without a printer or
    // KDS route for 36 hours. Only hardware managers may turn it on or off.
    if (request.method !== "POST" && request.method !== "DELETE")
      return respond({ code: "NOT_FOUND" }, 404);
    manage(actor);
    const branchRow = await db
      .prepare("SELECT payload_json FROM branches WHERE tenant_id=? AND id=?")
      .bind(actor.tenantId, actor.branchId)
      .first<{ payload_json: string }>();
    if (!branchRow) throw new SerametHttpError(403, "Choose a branch first.");
    const branchPayload = JSON.parse(branchRow.payload_json) as {
      metadata?: Record<string, unknown>;
    };
    const metadata = branchPayload.metadata ?? {};
    const current = activeKitchenPrintBypass(metadata);
    let next: Record<string, unknown>;
    let action: string;
    let detail: string;
    if (request.method === "POST") {
      const input = z
        .object({ reason: z.string().trim().min(12).max(240) })
        .strict()
        .safeParse(await parse(request));
      if (!input.success)
        throw new SerametHttpError(400, "Give a reason of at least 12 characters.");
      if (current)
        throw new SerametHttpError(409, "The printer bypass is already on for this branch.");
      next = startKitchenPrintBypass(metadata, {
        startedBy: actor.name,
        reason: input.data.reason,
      });
      action = "KITCHEN_PRINT_BYPASS_STARTED";
      detail = input.data.reason;
    } else {
      if (!current) return respond({ bypass: null });
      next = endKitchenPrintBypass(metadata);
      action = "KITCHEN_PRINT_BYPASS_ENDED";
      detail = `Ended early; was on until ${current.until}`;
    }
    await db.batch([
      db
        .prepare("UPDATE branches SET payload_json=? WHERE tenant_id=? AND id=?")
        .bind(JSON.stringify({ ...branchPayload, metadata: next }), actor.tenantId, actor.branchId),
      auditStatement(db, actor, `PRINT-BYPASS:${crypto.randomUUID()}`, action, detail, {
        before: current,
        after: activeKitchenPrintBypass(next),
      }),
    ]);
    await invalidateAuthoritativeConfiguration(db, actor.tenantId);
    return respond(
      { bypass: activeKitchenPrintBypass(next) },
      request.method === "POST" ? 201 : 200,
    );
  }
  return authorizeDocument(request, env, repository, actor);
}
async function authorizeDocument(
  request: Request,
  env: SerametEnv,
  repository: TransactionRepository,
  actor: ServerActor,
) {
  const db = env.SERAMET_DB!;
  const url = new URL(request.url);
  const isPreview = url.pathname === "/api/seramet/printing/preview" && request.method === "POST";
  if (
    !isPreview &&
    (url.pathname !== "/api/seramet/printing/authorize" || request.method !== "POST")
  )
    return respond({ code: "NOT_FOUND" }, 404);
  const parsed = authorizationSchema.safeParse(await parse(request));
  if (!parsed.success) throw new SerametHttpError(400, "Invalid print authorization request");
  const input = parsed.data;
  if (
    isPreview &&
    (!["BILL", "INVOICE", "RECEIPT", "APP_ORDER", "TEST"].includes(input.documentType) ||
      input.claimToken ||
      input.reprintId ||
      input.reprintReason ||
      input.copyIndex !== 0)
  )
    throw new SerametHttpError(400, "Invalid read-only print preview request");
  const recordCollection = ["FOOD_KOT", "BAR_TICKET", "DISPATCH_TICKET"].includes(
    input.documentType,
  )
    ? "kitchenPrintObligations"
    : input.documentType === "RECEIPT"
      ? "receipts"
      : input.documentType === "APP_ORDER"
        ? "orders"
        : "bills";
  const [row, state] = await Promise.all([
    db
      .prepare(
        "SELECT payload_json FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND id=? AND device_type='PRINTER' AND trust_status<>'REVOKED'",
      )
      .bind(actor.tenantId, actor.branchId, input.printerId)
      .first<{ payload_json: string }>(),
    // One document is rendered, so only that record and what it links to is read: a kitchen
    // ticket with its order, a receipt with its bill, order and payments, or a bill with its
    // orders and payments. The record may be old; it is read by key, not from the working set.
    loadStateRecords(
      repository,
      actor.tenantId,
      input.documentType === "TEST" ? [] : [{ collection: recordCollection, id: input.recordId }],
    ),
  ]);
  const parsedConfig = printerConfigurationSchema.safeParse(
    row ? JSON.parse(row.payload_json).printing : null,
  );
  if (!parsedConfig.success || !parsedConfig.data.enabled)
    throw new SerametHttpError(
      403,
      "Enabled branch printer required",
      "AUTHORIZATION_PRINTER_INACTIVE",
    );
  const printer = { ...parsedConfig.data, id: input.printerId };
  let fallback: (PrinterConfiguration & { id: string }) | undefined;
  if (printer.fallbackPrinterId) {
    const row = await db
      .prepare(
        "SELECT payload_json FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND id=? AND device_type='PRINTER' AND trust_status<>'REVOKED'",
      )
      .bind(actor.tenantId, actor.branchId, printer.fallbackPrinterId)
      .first<{ payload_json: string }>();
    const parsed = printerConfigurationSchema.safeParse(
      row ? JSON.parse(row.payload_json).printing : null,
    );
    if (parsed.success && parsed.data.enabled && parsed.data.bridgeId === printer.bridgeId)
      fallback = { ...parsed.data, id: printer.fallbackPrinterId };
  }
  if (input.copyIndex >= printer.copies)
    throw new SerametHttpError(400, "Printer copy limit exceeded");
  const logoKind = input.documentType === "TEST" ? (input.testKind ?? "BILL") : input.documentType;
  const mode = input.testRenderingMode ?? printer.renderingMode;
  const textColumns =
    input.documentType === "APP_ORDER" || LOGO_DOCUMENT_TYPES.includes(logoKind)
      ? financialTextColumns(printer, fallback, mode, input.bridgeFeatures)
      : undefined;
  let content: string;
  // The typeset approved document, printed by raster (image) printers.
  let rich: RichDocument | undefined;
  let id: string;
  let recoveryId: string | undefined;
  const previewNotes: string[] = [];
  if (["FOOD_KOT", "BAR_TICKET", "DISPATCH_TICKET"].includes(input.documentType)) {
    requirePermission(actor, permissions.ordersUpdate);
    const obligation = state.kitchenPrintObligations?.find(
      (item) => item.id === input.recordId && item.branchId === actor.branchId,
    );
    if (
      !obligation ||
      obligation.status !== "CLAIMED" ||
      obligation.claimToken !== input.claimToken ||
      obligation.claimedBy !== actor.id
    ) {
      throw new SerametHttpError(
        409,
        "An active authoritative KOT claim is required",
        "AUTHORIZATION_CLAIM_INACTIVE",
      );
    }
    const profile = SerametPrintService.getBranchHardwareProfile(actor.branchId, actor.tenantId);
    for (const route of Object.values(profile.documentRoutes)) route.template = printer.paperWidth;
    if (!printer.stations.includes(obligation.station))
      throw new SerametHttpError(
        403,
        "Printer is not assigned to this station",
        "AUTHORIZATION_STATION_MISMATCH",
      );
    const order = state.orders.find(
      (item) => item.id === obligation.orderId && item.branchId === actor.branchId,
    );
    if (!order) throw new SerametHttpError(404, "Authoritative order unavailable");
    if (obligation.automaticRecoveryClaim && env.SERAMET_PRINT_AUTO_RECOVERY_DISABLED === "true")
      throw new SerametHttpError(
        409,
        "Automatic print recovery paused",
        "AUTHORIZATION_RECOVERY_PAUSED",
      );
    if (obligation.automaticRecoveryClaim && !kitchenPrintAutoEligible(obligation, order))
      throw new SerametHttpError(
        409,
        "Kitchen ticket fulfillment changed; review before printing",
        "AUTHORIZATION_FULFILLMENT_CHANGED",
      );
    const printOrder = kitchenObligationToPrintOrder(
      obligation,
      order,
      actor.name,
      actor.deviceId ?? "authorized-terminal",
    );
    const plan = SerametPrintService.createProductionTicketJobs(
      profile,
      printOrder,
      [],
      obligation.kind === "REPRINT"
        ? "REPRINT"
        : obligation.kind === "ORIGINAL"
          ? "NEW"
          : "ADDITION",
    );
    const document = plan.jobs.find(
      (job) => job.kitchenDelivery !== "KDS_DISPLAY" && job.printerId === input.printerId,
    );
    if (!document)
      throw new SerametHttpError(
        403,
        "Printer is not the authoritative station route",
        "AUTHORIZATION_ROUTE_MISMATCH",
      );
    content = document.content;
    rich = document.rich;
    id = `${obligation.id}:${input.copyIndex}`;
    if (obligation.reviewReason || actor.id.startsWith("print-agent:cloud:"))
      recoveryId = obligation.claimToken;
  } else if (input.documentType === "TEST") {
    manage(actor);
    content = diagnosticContent(actor, input.testKind ?? "BILL", printer.paperWidth, textColumns);
    const sample = diagnosticDocument(
      actor,
      input.testKind ?? "BILL",
      printer.paperWidth,
      textColumns,
    ).rich;
    if (sample) rich = bannerRich(sample, "PRINTER TEST - NOT A SALE");
    id = `TEST:${actor.id}:${input.recordId}:${input.copyIndex}`;
  } else if (input.documentType === "APP_ORDER") {
    requirePermission(actor, permissions.integrationsOrdersManage);
    const order = state.orders.find(
      (item) => item.id === input.recordId && item.branchId === actor.branchId,
    );
    const receipt = order && appReceiptOf(order);
    if (!receipt) throw new SerametHttpError(404, "Authoritative document unavailable");
    if (!order.externalSource!.metadata["acceptanceConfirmedAt"])
      throw new SerametHttpError(409, "The app has not confirmed this order yet");
    if (!printer.roles.includes("RECEIPT"))
      throw new SerametHttpError(403, "Printer is not assigned to this document");
    const identity = SerametPrintService.getBranchHardwareProfile(
      actor.branchId,
      actor.tenantId,
    ).printIdentity;
    const resolvedPlace = await resolveUberReceiptAddress(receipt, actor, env);
    const document = renderAppReceipt(
      {
        receipt,
        ...(resolvedPlace ? { resolvedPlace } : {}),
        business:
          identity.branchName &&
          !identity.businessName.toLowerCase().includes(identity.branchName.toLowerCase())
            ? `${identity.businessName}, ${identity.branchName}`
            : identity.businessName,
        currency: getConfigurationRepository().getTenant(actor.tenantId).defaultCurrency,
        timeZone: identity.timeZone,
        font: (identity.receiptContact?.typography ?? defaultTypography).family,
      },
      printer.paperWidth,
      textColumns,
    );
    content = document.content;
    rich = document.rich;
    id = appReceiptJobId(order.id, input.copyIndex);
    if (input.reprintId) {
      if (!input.reprintReason)
        throw new SerametHttpError(400, "A specific reprint reason is required");
      id += `:REPRINT:${input.reprintId}`;
      await auditStatement(db, actor, id, "PRINT_REPRINT_AUTHORIZED", input.reprintReason).run();
    }
  } else {
    requirePermission(actor, permissions.invoicesManage);
    const profile = SerametPrintService.getBranchHardwareProfile(actor.branchId, actor.tenantId);
    for (const template of Object.values(profile.templateSettings))
      template.width = printer.paperWidth;
    const receipt =
      input.documentType === "RECEIPT"
        ? state.receipts.find(
            (item) => item.id === input.recordId && item.branchId === actor.branchId,
          )
        : undefined;
    const bill = state.bills.find(
      (item) => item.id === input.recordId && item.branchId === actor.branchId,
    );
    const printOrder = receipt
      ? receiptRecordToPrintOrder(receipt, state)
      : bill && input.documentType !== "RECEIPT"
        ? billingRecordToPrintOrder(bill, state.payments, state.orders)
        : null;
    if (!printOrder) throw new SerametHttpError(404, "Authoritative document unavailable");
    if (!printer.roles.some((role) => role === input.documentType))
      throw new SerametHttpError(403, "Printer is not assigned to this document");
    printOrder.taxRatesBps = await activeVatRatesBps(db, actor.tenantId, actor.branchId);
    // KRA eTIMS: a receipt is signed by the OSCU before it prints (TIS
    // specification, Article 10). Reprints reuse the stored signature.
    if (receipt && isPreview) {
      const fiscal = await previewReceiptFiscalization(
        db,
        actor.tenantId,
        actor.branchId,
        receipt.id,
      );
      if (fiscal.fiscal) printOrder.etims = fiscal.fiscal;
      if (fiscal.pending)
        previewNotes.push(
          "eTIMS verification is added when printing; this preview has not sent a sale.",
        );
    } else if (receipt) {
      const source = state.bills.find((item) => item.id === receipt.invoiceId);
      const order = state.orders.find((item) => item.id === receipt.orderId);
      const lines = source?.lines ?? order?.lines ?? [];
      try {
        const etims = await fiscalizeReceipt(env, db, actor, actor.branchId, {
          receiptId: receipt.id,
          receiptNumber: printOrder.receiptNumber ?? receipt.id,
          issuedAt: receipt.issuedAt,
          timeZone: profile.printIdentity.timeZone,
          lines: lines.map((line) => ({
            ...(line.productId ? { productId: line.productId } : {}),
            name: line.name,
            quantity: line.quantity,
            unitPrice: line.unitPrice,
          })),
          serviceCharge: printOrder.serviceCharge ?? 0,
          deliveryCharge: printOrder.deliveryCharge ?? 0,
          discount: printOrder.discount ?? 0,
          total: printOrder.total,
          paymentMethods: receipt.paymentBreakdown.map((payment) => String(payment.method)),
          customerName: receipt.customer,
          cashier: { id: actor.id, name: receipt.cashier || actor.name },
          tradeName: profile.printIdentity.businessName,
          address: profile.printIdentity.address,
        });
        if (etims) printOrder.etims = etims;
      } catch (error) {
        if (error instanceof EtimsError) throw new SerametHttpError(error.status, error.message);
        throw error;
      }
    }
    // Image printers print a real M-Pesa scan-to-pay QR on bills with an amount due.
    if (bill && input.documentType !== "RECEIPT" && printer.renderingMode === "RASTER_ESC_POS") {
      const qrInput = {
        billId: bill.id,
        branchId: actor.branchId,
        amountDue: printOrder.total - (printOrder.paid ?? 0),
        currency: profile.printIdentity.currency ?? "KES",
      };
      const modules = isPreview
        ? await storedBillPaymentQr(db, actor, qrInput).catch(() => undefined)
        : await billPaymentQr(env, repository, db, actor, qrInput);
      if (modules) printOrder.mpesaQrModules = modules;
      else if (isPreview && qrInput.amountDue > 0)
        previewNotes.push("A live payment QR may be added when printing.");
    }
    const job = SerametPrintService.createDocumentJob(
      profile,
      printOrder,
      input.documentType as "BILL" | "RECEIPT" | "INVOICE",
      textColumns,
    );
    content = job.content;
    rich = job.rich;
    id = `${input.documentType}:${input.recordId}:${input.copyIndex}`;
    if (input.reprintId) {
      if (!input.reprintReason)
        throw new SerametHttpError(400, "A specific reprint reason is required");
      id += `:REPRINT:${input.reprintId}`;
      if (input.documentType === "RECEIPT" && input.copyIndex === 0) {
        const payload = { receiptId: input.recordId, reason: input.reprintReason };
        const requestHash = Array.from(
          new Uint8Array(
            await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(JSON.stringify(payload)),
            ),
          ),
          (byte) => byte.toString(16).padStart(2, "0"),
        ).join("");
        await repository.commitMutation({
          actor,
          action: "recordReceiptReprint",
          payload,
          idempotencyKey: `PRINT-REPRINT:${input.reprintId}`,
          requestHash,
          correlationId: input.reprintId,
          expectedRevision: await repository.revision(actor.tenantId),
        });
      }
      await auditStatement(db, actor, id, "PRINT_REPRINT_AUTHORIZED", input.reprintReason).run();
      content = SerametPrintService.formatDuplicateCopy(
        content,
        printer.paperWidth,
        undefined,
        textColumns,
      );
      if (rich) rich = duplicateRich(rich);
    }
  }
  if (input.testRenderingMode && input.documentType !== "TEST")
    throw new SerametHttpError(400, "Rendering overrides are diagnostic-only");
  const profile = printerRenderingProfile(printer, mode, textColumns, input.bridgeFeatures);
  const fallbackProfile = fallback
    ? printerRenderingProfile(fallback, fallback.renderingMode, textColumns, input.bridgeFeatures)
    : undefined;
  const hasRaster = [profile, fallbackProfile].some((p) => p?.renderingMode === "RASTER_ESC_POS");
  // Raster printers print the approved typeset layout when the document has one.
  const typeset = hasRaster && rich?.paper === printer.paperWidth ? rich : undefined;
  // Preserve connected text-mode table edges. Raster printers space the glyphs instead.
  if (!hasRaster && rich?.typography && rich.typography.spacing > 1) {
    content = content
      .split("\n")
      .map((line, i, lines) => {
        const next = lines[i + 1];
        return line && next && !(/^[+|]/.test(line) && /^[+|]/.test(next)) ? line + "\n" : line;
      })
      .join("\n");
  }
  const version = typeset ? 3 : hasRaster ? 2 : 1;
  if (hasRaster && fallback && fallback.paperWidth !== printer.paperWidth)
    throw new SerametHttpError(400, "Raster fallback requires the same paper profile");
  let document: ReturnType<typeof buildThermalLayout> | undefined;
  // Bills, receipts and invoices (and their test prints) carry the branch's logo.
  // A typeset (v3) document draws the logo above its header. Bridges before
  // 3.6.0 refuse a v3 logo, so those still print the document without it.
  const logoFits = !typeset || input.bridgeFeatures?.includes("RICH_LOGO") === true;
  const storedLogo =
    logoFits && LOGO_DOCUMENT_TYPES.includes(logoKind)
      ? await effectiveReceiptLogo(db, actor.tenantId, actor.branchId)
      : undefined;
  // Sized and cleaned for this paper here, so every installed bridge prints it the same.
  let logo = storedLogo
    ? prepareReceiptLogo(storedLogo, printer.paperWidth, storedLogo.printOptions)
    : undefined;
  try {
    document = hasRaster && !typeset ? buildThermalLayout(content, printer.paperWidth) : undefined;
    const renderJob = {
      v: version,
      content,
      ...(document ? { document } : {}),
      ...(typeset ? { rich: typeset } : {}),
      target: printerTarget(printer),
      profile,
      ...(fallback ? { fallbackTarget: printerTarget(fallback), fallbackProfile } : {}),
    };
    if (logo) {
      try {
        validateRenderJob({ ...renderJob, logo });
      } catch {
        // A logo too big for this printer's image limits is left off; the document still prints.
        logo = undefined;
      }
    }
    validateRenderJob(renderJob);
    if (isPreview) {
      // Use the actual print encoder, but return only preview bytes and public layout metadata.
      // 3.8 and earlier did not enlarge the restaurant heading (no WIDE_TEXT capability).
      const legacyText =
        !input.bridgeFeatures?.includes("WIDE_TEXT") &&
        !input.bridgeFeatures?.includes("HEADING_SIZE") &&
        mode !== "RASTER_ESC_POS";
      const bytes = encodePrintDocument({
        ...renderJob,
        ...(logo ? { logo } : {}),
        documentType: legacyText ? undefined : input.documentType,
      });
      if (bytes.length > 1048576) throw new Error("PREVIEW_SIZE_LIMIT");
      if (legacyText && LOGO_DOCUMENT_TYPES.includes(logoKind))
        previewNotes.push(
          "Legacy bridge layout. Connect or update the bridge to preview wider text and enlarged headings.",
        );
      if (
        printer.headingSize &&
        mode !== "RASTER_ESC_POS" &&
        !input.bridgeFeatures?.includes("HEADING_SIZE")
      )
        previewNotes.push("The saved heading size requires Print Bridge 3.10.0 or newer.");
      if (fallback)
        previewNotes.push(
          "This shows the selected printer; a backup printer may have a different layout.",
        );
      return respond({
        bytes: bytes.toString("base64"),
        widthDots:
          mode === "RASTER_ESC_POS"
            ? printer.raster!.printableWidthDots
            : printer.paperWidth === "58mm"
              ? 384
              : 576,
        printerName: printer.name,
        paper: printer.paperWidth,
        mode: mode === "RASTER_ESC_POS" ? "Image" : "Text",
        ...(mode !== "RASTER_ESC_POS"
          ? { columns: printer.paperWidth === "58mm" ? 32 : (textColumns ?? 42) }
          : {}),
        notes: previewNotes,
      });
    }
  } catch {
    throw new SerametHttpError(400, "Unsupported or oversized document rendering profile");
  }
  const signingMaster = await printSigningMaster(env);
  if (signingMaster.length < 32)
    throw new SerametHttpError(503, "Protected print signing is not configured");
  const delivery = await authorizeDelivery(
    db,
    actor,
    {
      v: version,
      id,
      bridgeId: printer.bridgeId,
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      actorId: actor.id,
      sourceRecordId: input.recordId,
      claimToken: input.claimToken ?? null,
      reprintReason: input.reprintReason ?? null,
      reprintId: input.reprintId ?? null,
      // Installed print bridges refuse a type they don't know; this one only needs plain printing.
      documentType: input.documentType === "APP_ORDER" ? "RECEIPT" : input.documentType,
      content,
      ...(document ? { document } : {}),
      ...(typeset ? { rich: typeset } : {}),
      ...(logo ? { logo } : {}),
      target: printerTarget(printer),
      printerConfigurationHash: await digest(printer),
      ...(fallback
        ? {
            fallbackTarget: printerTarget(fallback),
            fallbackConfigurationHash: await digest(fallback),
            fallbackProfile,
          }
        : {}),
      profile,
      expiresAt: Date.now() + 90000,
      localTest:
        resolveRuntimeConfiguration(env).environment === "development" &&
        ["localhost", "127.0.0.1"].includes(url.hostname),
      ...(recoveryId ? { recoveryId } : {}),
    },
    input.bridgeVersion,
  );
  const authorization = await signPrintJob(
    delivery,
    await deriveBridgeSigningKey(signingMaster, actor.tenantId, actor.branchId, printer.bridgeId),
  );
  return respond({ authorization, retry: Boolean(recoveryId) });
}

/**
 * A test print renders the same templates as real documents, at the printer's
 * paper width and with the branch header, so a test shows exactly how bills,
 * receipts and kitchen tickets will print. Amounts are zero and nothing is stored.
 */
function diagnosticContent(
  actor: ServerActor,
  kind: "BILL" | "RECEIPT" | "FOOD_KOT",
  paperWidth: "58mm" | "80mm",
  textColumns?: number,
) {
  const width = paperWidth === "58mm" ? 32 : (textColumns ?? 42);
  const banner = "PRINTER TEST - NOT A SALE";
  return [
    " ".repeat(Math.floor((width - banner.length) / 2)) + banner,
    diagnosticDocument(actor, kind, paperWidth, textColumns).content,
  ]
    .join("\n")
    .trimEnd();
}

/**
 * The M-Pesa QR for a bill and amount, issued once and then reused, so a
 * reprint or a retried delivery prints the identical code (and the signed
 * print identity does not change).
 */
async function storedBillPaymentQr(
  db: D1Database,
  actor: ServerActor,
  input: PrintPaymentQrInput,
): Promise<string[] | undefined> {
  const id = `PRINT-QR:${input.billId}:${Math.round(input.amountDue * 100)}`;
  const row = await db
    .prepare("SELECT metadata_json FROM audit_events WHERE tenant_id=? AND branch_id=? AND id=?")
    .bind(actor.tenantId, actor.branchId, id)
    .first<{ metadata_json: string }>();
  const modules = row
    ? (JSON.parse(row.metadata_json) as { modules?: unknown }).modules
    : undefined;
  return Array.isArray(modules) && modules.every((r) => typeof r === "string")
    ? (modules as string[])
    : undefined;
}

async function billPaymentQr(
  env: SerametEnv,
  repository: TransactionRepository,
  db: D1Database,
  actor: ServerActor,
  input: PrintPaymentQrInput,
): Promise<string[] | undefined> {
  const id = `PRINT-QR:${input.billId}:${Math.round(input.amountDue * 100)}`;
  try {
    const existing = await storedBillPaymentQr(db, actor, input);
    if (existing) return existing;
    const issued = await printablePaymentQr(env, repository, actor, input);
    if (!issued.ok) return undefined;
    await auditStatement(db, actor, id, "PRINT_PAYMENT_QR_ISSUED", input.billId, {
      modules: issued.modules,
      paymentMethodId: issued.paymentMethodId,
    }).run();
    return await storedBillPaymentQr(db, actor, input);
  } catch {
    // The bill still prints, with the till and amount and no QR.
    return undefined;
  }
}

const DIAGNOSTIC_LINE = {
  name: "Printer diagnostic",
  quantity: 1,
  unitPrice: 0,
  modifiers: ["Check the borders and columns"],
};

/**
 * The test document in both forms: ruled text for text printers and the
 * approved typeset layout for image printers. A branch without print settings
 * gets the same approved layouts under a plain header.
 */
function diagnosticDocument(
  actor: ServerActor,
  kind: "BILL" | "RECEIPT" | "FOOD_KOT",
  paperWidth: "58mm" | "80mm",
  textColumns?: number,
): { content: string; rich?: RichDocument } {
  let profile: ReturnType<typeof SerametPrintService.getBranchHardwareProfile> | undefined;
  try {
    profile = SerametPrintService.getBranchHardwareProfile(actor.branchId, actor.tenantId);
  } catch (error) {
    if (!(error instanceof PlatformConfigurationError)) throw error;
  }
  if (profile) {
    const job = diagnosticJob(actor, kind, paperWidth, profile, textColumns);
    return { content: job?.content ?? "", ...(job?.rich ? { rich: job.rich } : {}) };
  }
  const ctx = { paper: paperWidth, currency: "KES", textColumns };
  const now = new Date().toISOString();
  const date = now.slice(0, 10);
  const time = now.slice(11, 16);
  const business = { name: "Seramet" };
  const lines = [DIAGNOSTIC_LINE];
  const totals = { subtotal: 0, total: 0 };
  const document =
    kind === "FOOD_KOT"
      ? renderOrderTicket(
          {
            station: "KITCHEN",
            status: "NEW",
            orderNumber: "TEST",
            date,
            time,
            customer: "Printer test",
            table: "T1",
            lines,
            requestedBy: actor.name,
          },
          ctx,
        )
      : kind === "RECEIPT"
        ? renderApprovedReceipt(
            {
              business,
              receiptNumber: "RCPT-TEST",
              date,
              time,
              lines,
              totals,
              payments: [{ method: "Cash", amount: 0 }],
              paid: 0,
            },
            ctx,
          )
        : renderApprovedInvoice(
            { business, invoiceNumber: "INV-TEST", date, time, lines, totals },
            ctx,
            "BILL",
          );
  return { content: document.content, ...(document.rich ? { rich: document.rich } : {}) };
}

function diagnosticJob(
  actor: ServerActor,
  kind: "BILL" | "RECEIPT" | "FOOD_KOT",
  paperWidth: "58mm" | "80mm",
  profile = SerametPrintService.getBranchHardwareProfile(actor.branchId, actor.tenantId),
  textColumns?: number,
) {
  for (const template of Object.values(profile.templateSettings)) template.width = paperWidth;
  for (const route of Object.values(profile.documentRoutes)) route.template = paperWidth;
  profile.kitchenMode = "PRINTER_ONLY";
  const line = DIAGNOSTIC_LINE;
  const order: OrderForPrint = {
    orderId: "#TEST",
    branch: profile.branch,
    terminalId: "printer-test",
    requestedBy: "Printer test",
    cashier: "Printer test",
    waiter: "Printer test",
    createdAt: new Date().toISOString(),
    orderType: "Printer test",
    table: "T1",
    receiptNumber: "RCP-TEST",
    invoiceNumber: "INV-TEST",
    paymentMethod: "Cash",
    subtotal: 0,
    tax: 0,
    total: 0,
    paid: 0,
    lines: [
      {
        ...line,
        id: "printer-test-line",
        category: "Test",
        productionStation: "MAIN KITCHEN",
      },
    ],
  };
  return kind === "FOOD_KOT"
    ? SerametPrintService.createProductionTicketJobs(profile, order, []).jobs.find(
        (job) => job.kitchenDelivery !== "KDS_DISPLAY",
      )
    : SerametPrintService.createDocumentJob(profile, order, kind, textColumns);
}

// The authenticated bridge can request work only for its own configured routes.
// The browser and this worker compete for the same transaction and copy reservation.
async function bridgeWork(
  request: Request,
  env: SerametEnv,
  repo: TransactionRepository,
  scope: { tenantId: string; branchId: string; bridgeId: string; version: string; offset?: number },
  deviceId: string,
) {
  const { tenantId, branchId, bridgeId } = scope;
  const db = env.SERAMET_DB!;
  if (!repo.authoritative || env.SERAMET_PRINT_AUTO_RECOVERY_DISABLED === "true")
    return { work: [] };
  const now = Date.now();
  const rows = await db
    .prepare(
      `SELECT payload_json FROM authoritative_records
 WHERE tenant_id=? AND branch_id=? AND entity_type='state:kitchenPrintObligations'
 AND status IN ('PENDING','CLAIMED','UNCERTAIN') AND updated_at>=?
 ORDER BY updated_at DESC,entity_id LIMIT 13 OFFSET ?`,
    )
    .bind(tenantId, branchId, new Date(now - 26 * 3600000).toISOString(), scope.offset ?? 0)
    .all<{ payload_json: string }>();
  if (!rows.results?.length) return { work: [] };
  const authority = await branchAuthority(db, tenantId, branchId);
  if (authority.mode !== "CLOUD" || authority.pendingGrant) return { work: [] };
  await hydrateTenantConfiguration(db, env, tenantId);
  const config = getConfigurationRepository();
  const branch = config.resolveBranch(tenantId, branchId);
  const day = (date: string | Date) =>
    businessDateForTimestamp(
      date,
      branch.timezone ?? config.getTenant(tenantId).timezone,
      branchCutoffMinutes(branch),
    );
  const today = day(new Date(now));
  if (activeKitchenPrintBypass(branch.metadata ?? {})) return { work: [] };
  const actor = printAgentActor({
    tenantId,
    branchId,
    syncDeviceId: "cloud:" + deviceId,
    hardwareDeviceId: deviceId,
  });
  const printers = await db
    .prepare(
      "SELECT id,payload_json FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND device_type='PRINTER' AND trust_status='ACTIVE' AND lifecycle_state<>'RETIRED'",
    )
    .bind(tenantId, branchId)
    .all<{ id: string; payload_json: string }>();
  const routes = new Map<string, PrinterConfiguration>();
  for (const row of printers.results ?? []) {
    const parsed = printerConfigurationSchema.safeParse(JSON.parse(row.payload_json).printing);
    if (parsed.success && parsed.data.enabled && parsed.data.bridgeId === bridgeId)
      routes.set(row.id, parsed.data);
  }
  const nextOffset = rows.results.length > 12 ? (scope.offset ?? 0) + 12 : 0;
  const items = rows.results
    .slice(0, 12)
    .map((r) => JSON.parse(r.payload_json) as KitchenPrintObligation)
    .filter(
      (t) =>
        t.branchId === branchId &&
        day(t.createdAt) === today &&
        !t.claimToken?.startsWith("local:") &&
        (t.claimedBy === actor.id ||
          now - Date.parse(t.updatedAt) >=
            (t.status === "PENDING"
              ? 150
              : t.status === "CLAIMED"
                ? ABANDONED_KOT_MS
                : KOT_RELEASE_WINDOW_MS)) &&
        [...routes.values()].some((p) => p.stations.includes(t.station)),
    )
    .reverse();
  if (!items.length) return { work: [], nextOffset };
  const state = await loadStateRecords(
    repo,
    tenantId,
    items.map((t) => ({ collection: "kitchenPrintObligations", id: t.id })),
  );
  const profile = SerametPrintService.getBranchHardwareProfile(branchId, tenantId);
  // Prefer fresh work to old ambiguous attempts. Limit historical proof reads
  // on a busy branch so one outage does not exhaust the request budget.
  const rotate = Math.floor(now / 23000) % items.length;
  items.push(...items.splice(0, rotate));
  let proofs = 0;
  for (const original of items.sort(
    (a, b) => Number(a.status === "UNCERTAIN") - Number(b.status === "UNCERTAIN"),
  )) {
    const t = state.kitchenPrintObligations?.find(
      (i) =>
        i.id === original.id &&
        i.branchId === branchId &&
        i.updatedAt === original.updatedAt &&
        i.status === original.status,
    );
    if (!t) continue;
    const order = state.orders.find((o) => o.id === t.orderId && o.branchId === branchId);
    const commit = async (action: string, payload: Record<string, unknown>) => {
      const requestHash = await digest([
        tenantId,
        branchId,
        actor.id,
        action,
        t.id,
        t.updatedAt,
        t.claimToken,
        payload,
      ]);
      await repo.commitMutation({
        actor,
        action,
        payload,
        changesOnly: true,
        requestHash,
        idempotencyKey: "bridge:" + requestHash,
        correlationId: crypto.randomUUID(),
        validateTransition(before) {
          const prev = before.kitchenPrintObligations?.find((i) => i.id === t.id);
          if (
            !prev ||
            prev.branchId !== branchId ||
            prev.status !== t.status ||
            prev.claimToken !== t.claimToken ||
            prev.updatedAt !== t.updatedAt
          )
            throw new SerametHttpError(409, "Ticket changed");
        },
      });
    };
    const age = now - Date.parse(t.updatedAt);
    if (t.status === "CLAIMED" && t.claimedBy === actor.id && t.claimToken) {
      const count = Number(t.claimToken.split(":")[1]);
      if (![1, 2, 3].includes(count)) continue;
      const hash = Array.from(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t.claimToken)),
        ),
        (b) => b.toString(16).padStart(2, "0"),
      ).join("");
      const events = await db
        .prepare(
          `SELECT entity_id,metadata_json FROM audit_events WHERE tenant_id=? AND branch_id=? AND actor_id=? AND action='PRINT_BRIDGE_STAGE' AND entity_id IN (?,?,?) AND created_at>=? ORDER BY created_at DESC LIMIT 36`,
        )
        .bind(tenantId, branchId, deviceId, t.id + ":0", t.id + ":1", t.id + ":2", t.updatedAt)
        .all<{ entity_id: string; metadata_json: string }>();
      const stages = new Map<string, string>();
      for (const e of events.results ?? []) {
        const m = JSON.parse(e.metadata_json);
        if (
          m.recoveryIdHash === hash &&
          m.bridgeId === bridgeId &&
          ["BYTES_SUBMITTED", "SPOOL_ACCEPTED", "NOT_SENT", "UNCERTAIN", "CANCELLED"].includes(
            m.stage,
          )
        )
          stages.set(e.entity_id, m.stage);
      }
      const all = Array.from({ length: count }, (_, i) => stages.get(t.id + ":" + i));
      if (all.every(Boolean) || (age >= ABANDONED_KOT_MS && stages.size)) {
        const ok = all.every((s) => s === "BYTES_SUBMITTED" || s === "SPOOL_ACCEPTED");
        await commit("settleKitchenPrintObligation", {
          obligationId: t.id,
          claimToken: t.claimToken,
          outcome: ok ? "BRIDGE_ACCEPTED" : "UNCERTAIN",
          ...(!ok ? { failureReason: "Incomplete bridge delivery: " + all.join(",") } : {}),
        });
        continue;
      }
    }
    if (
      !order ||
      !kitchenPrintAutoEligible(t, order) ||
      (order.businessDate && order.businessDate !== today)
    )
      continue;
    const job = SerametPrintService.createProductionTicketJobs(
      profile,
      kitchenObligationToPrintOrder(t, order, actor.name, deviceId),
      [],
      t.kind === "REPRINT" ? "REPRINT" : t.kind === "ORIGINAL" ? "NEW" : "ADDITION",
    ).jobs.find((j) => j.kitchenDelivery !== "KDS_DISPLAY" && routes.has(j.printerId));
    if (!job) continue;
    if (t.status !== "PENDING") {
      if (
        !t.claimToken ||
        age < (t.status === "CLAIMED" ? ABANDONED_KOT_MS : KOT_RELEASE_WINDOW_MS) ||
        (t.automaticRetries ?? 0) >= MAX_AUTOMATIC_KOT_RETRIES
      )
        continue;
      if (++proofs > 3) continue;
      const proof = await fenceUnsentKitchenTicket(
        db,
        actor,
        t.id,
        t.claimToken,
        KOT_RELEASE_WINDOW_MS,
      );
      if (proof.proven) await commit("releaseUnsentKitchenPrint", { obligationId: t.id });
      continue;
    }
    const copies = routes.get(job.printerId)!.copies;
    const claimToken = "cloud:" + copies + ":" + crypto.randomUUID();
    await commit("claimKitchenPrintObligation", {
      obligationId: t.id,
      claimToken,
      automaticRecovery: true,
    });
    const work: unknown[] = [];
    for (let copyIndex = 0; copyIndex < copies; copyIndex++) {
      const input = {
        printerId: job.printerId,
        recordId: t.id,
        documentType: job.documentType,
        claimToken,
        copyIndex,
        bridgeVersion: scope.version,
        bridgeFeatures: ["RICH_LOGO", "WIDE_TEXT", "HEADING_SIZE"],
      };
      const response = await authorizeDocument(
        new Request(new URL("/api/seramet/printing/authorize", request.url), {
          method: "POST",
          body: JSON.stringify(input),
        }),
        env,
        repo,
        actor,
      );
      work.push(await response.json());
    }
    return { work };
  }
  return { work: [], nextOffset };
}
