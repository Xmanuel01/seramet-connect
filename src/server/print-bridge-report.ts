import { z } from "zod";
import { DatabaseRateLimiter } from "@/server/rate-limit";
import type { D1Database } from "@/server/database/d1";
import { SerametHttpError, type ServerActor } from "@/lib/seramet-auth";
import { printerConfigurationSchema } from "@/printing/printer-configuration";
import { printBridgeUpdateAvailable } from "@/lib/print-bridge-client-config";

const reportSchema = z
  .object({
    tenantId: z.string().min(1).max(160),
    branchId: z.string().min(1).max(160),
    bridgeId: z.string().min(8).max(160),
    version: z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/),
    sentAt: z.number().int(),
    pull: z.literal(true).optional(),
    offset: z.number().int().min(0).max(1000000).optional(),
    events: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            jobId: z.string().regex(/^[A-Za-z0-9:_-]{1,300}$/),
            recoveryIdHash: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .nullable(),
            stage: z.enum([
              "QUEUED",
              "TRANSMITTING",
              "NOT_SENT",
              "UNCERTAIN",
              "BYTES_SUBMITTED",
              "SPOOL_ACCEPTED",
              "CANCELLED",
            ]),
            code: z.string().regex(/^[A-Z0-9_]{1,80}$/),
            at: z.string().datetime(),
            version: z
              .string()
              .regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/)
              .nullable()
              .optional(),
          })
          .strict(),
      )
      .max(50),
  })
  .strict();
const envelopeSchema = z
  .object({
    payload: z.string().min(1).max(48_000),
    signature: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const REPORT_PREFIX = "seramet-bridge-report-v1:";
const HEARTBEAT_STALE_MS = 15 * 60_000;

async function bridgeDeviceId(tenantId: string, branchId: string, bridgeId: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify([tenantId, branchId, bridgeId])),
    ),
  );
  return "PRINT-BRIDGE:" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function acceptBridgeReport(
  db: D1Database,
  raw: unknown,
  signingKey: (tenantId: string, branchId: string, bridgeId: string) => Promise<string>,
  now = Date.now(),
  pull?: (
    scope: {
      tenantId: string;
      branchId: string;
      bridgeId: string;
      version: string;
      offset?: number;
    },
    deviceId: string,
  ) => Promise<{ work: unknown[]; nextOffset?: number }>,
) {
  const { r, id, assigned } = await verifyBridgeRequest(db, raw, signingKey, now, false);
  const seenAt = new Date(r.sentAt).toISOString();
  // The signed timestamp is monotonic: a captured/replayed report cannot extend
  // liveness or restore an older version. No receipt payloads or secrets stored.
  const registry = db
    .prepare(
      `INSERT INTO hardware_devices
    (tenant_id,id,branch_id,device_type,name,trust_status,lifecycle_state,registered_at,last_seen_at,app_version,payload_json)
    VALUES (?,?,?,'PRINTER_BRIDGE',?,'ACTIVE','ACTIVE',?,?,?,'{}')
    ON CONFLICT(tenant_id,id) DO UPDATE SET last_seen_at=excluded.last_seen_at,app_version=excluded.app_version
    WHERE hardware_devices.branch_id=excluded.branch_id AND hardware_devices.device_type='PRINTER_BRIDGE'
      AND hardware_devices.trust_status='ACTIVE' AND hardware_devices.lifecycle_state='ACTIVE'
      AND (hardware_devices.last_seen_at IS NULL OR hardware_devices.last_seen_at < excluded.last_seen_at)`,
    )
    .bind(r.tenantId, id, r.branchId, r.bridgeId, seenAt, seenAt, r.version);
  // Stable event IDs make retry after a lost report response harmless. Event
  // timestamp is separate from receipt timestamp, so an offline bridge can flush.
  const events = r.events.map((event) =>
    db
      .prepare(
        `INSERT INTO audit_events
    (tenant_id,id,branch_id,actor_id,device_id,action,entity_type,entity_id,reason,correlation_id,metadata_json,created_at)
    VALUES (?,?,?,?,?,'PRINT_BRIDGE_STAGE','PRINT_JOB',?,?,?,?,?)
    ON CONFLICT(tenant_id,id) DO NOTHING`,
      )
      .bind(
        r.tenantId,
        `PRINT-STAGE:${id}:${event.id}`,
        r.branchId,
        id,
        id,
        event.jobId,
        event.code,
        event.id,
        JSON.stringify({
          bridgeId: r.bridgeId,
          bridgeVersion: event.version ?? r.version,
          reportingVersion: r.version,
          stage: event.stage,
          recoveryIdHash: event.recoveryIdHash,
          eventAt: event.at,
        }),
        new Date(now).toISOString(),
      ),
  );
  // Confirm active enrollment at write time too. A racing revocation must not
  // revive the registry; an old event may still be forensic evidence.
  const [registered] = await db.batch([registry, ...events]);
  const accepted = r.events.map((e) => e.id);
  if (r.pull && assigned && pull && registered?.meta?.changes === 1) {
    try {
      return { accepted, ...(await pull(r, id)) };
    } catch (error) {
      console.warn("print.pull_failed", { device: id, code: (error as { code?: string }).code });
    }
  }
  return { accepted };
}

export async function readBridgeReports(db: D1Database, actor: ServerActor, now = Date.now()) {
  const [devices, printers, events] = await Promise.all([
    db
      .prepare(
        "SELECT name,app_version,last_seen_at,trust_status,lifecycle_state FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND device_type='PRINTER_BRIDGE'",
      )
      .bind(actor.tenantId, actor.branchId)
      .all<{
        name: string;
        app_version: string | null;
        last_seen_at: string | null;
        trust_status: string;
        lifecycle_state: string;
      }>(),
    db
      .prepare(
        "SELECT payload_json FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND device_type='PRINTER' AND trust_status='ACTIVE'",
      )
      .bind(actor.tenantId, actor.branchId)
      .all<{ payload_json: string }>(),
    db
      .prepare(
        "SELECT action,entity_id,reason,metadata_json,created_at FROM audit_events WHERE tenant_id=? AND branch_id=? AND action IN ('PRINT_BRIDGE_STAGE','PRINT_CLIENT_FAILURE') AND created_at>=? ORDER BY created_at DESC,id DESC LIMIT 60",
      )
      .bind(actor.tenantId, actor.branchId, new Date(now - 7 * 86400_000).toISOString())
      .all<{
        action: string;
        entity_id: string;
        reason: string;
        metadata_json: string;
        created_at: string;
      }>(),
  ]);
  const bridges = (devices.results ?? []).map((d) => ({
    bridgeId: d.name,
    version: d.app_version,
    lastSeenAt: d.last_seen_at,
    status:
      d.trust_status !== "ACTIVE" || d.lifecycle_state !== "ACTIVE"
        ? "REVOKED"
        : d.last_seen_at && now - Date.parse(d.last_seen_at) < HEARTBEAT_STALE_MS
          ? "RECENT"
          : "STALE",
    updateAvailable: printBridgeUpdateAvailable(d.app_version ?? undefined),
  }));
  for (const row of printers.results ?? []) {
    const p = printerConfigurationSchema.safeParse(JSON.parse(row.payload_json).printing);
    if (p.success && p.data.enabled && !bridges.some((b) => b.bridgeId === p.data.bridgeId))
      bridges.push({
        bridgeId: p.data.bridgeId,
        version: null,
        lastSeenAt: null,
        status: "UNVERIFIED",
        updateAvailable: false,
      });
  }
  return {
    bridges,
    events: (events.results ?? []).map((e) => ({
      jobId: e.entity_id,
      code: e.reason,
      receivedAt: e.created_at,
      source: e.action === "PRINT_CLIENT_FAILURE" ? "CLIENT_REPORTED" : "SIGNED_BRIDGE",
      ...JSON.parse(e.metadata_json),
    })),
  };
}

export async function verifyBridgeRequest(
  db: D1Database,
  raw: unknown,
  signingKey: (tenant: string, branch: string, bridge: string) => Promise<string>,
  now: number,
  wake: boolean,
) {
  const envelope = envelopeSchema.safeParse(raw);
  if (!envelope.success) throw new SerametHttpError(400, "Invalid print bridge report");
  let decoded: unknown;
  try {
    decoded = JSON.parse(envelope.data.payload);
  } catch {
    throw new SerametHttpError(400, "Invalid print bridge report");
  }
  const parsed = reportSchema.safeParse(decoded);
  if (!parsed.success) throw new SerametHttpError(400, "Invalid print bridge report");
  const r = parsed.data;
  if (
    Math.abs(now - r.sentAt) > 120_000 ||
    r.events.some((event) => Date.parse(event.at) > r.sentAt + 120_000)
  )
    throw new SerametHttpError(403, "Stale print bridge report");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(await signingKey(r.tenantId, r.branchId, r.bridgeId)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    Uint8Array.from(envelope.data.signature.match(/../g)!, (s) => parseInt(s, 16)),
    new TextEncoder().encode(
      (wake ? "seramet-print-wake-v1:" : REPORT_PREFIX) + envelope.data.payload,
    ),
  );
  if (!valid) throw new SerametHttpError(403, "Invalid print bridge signature");
  const id = await bridgeDeviceId(r.tenantId, r.branchId, r.bridgeId);
  const [existing, enrollment, configured] = await Promise.all([
    db
      .prepare(
        "SELECT trust_status,lifecycle_state FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND id=? AND device_type='PRINTER_BRIDGE'",
      )
      .bind(r.tenantId, r.branchId, id)
      .first<{ trust_status: string; lifecycle_state: string }>(),
    db
      .prepare(
        "SELECT id FROM audit_events WHERE tenant_id=? AND branch_id=? AND action='PRINT_BRIDGE_ENROLLED' AND reason=? LIMIT 1",
      )
      .bind(r.tenantId, r.branchId, r.bridgeId)
      .first(),
    db
      .prepare(
        "SELECT payload_json FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND device_type='PRINTER' AND trust_status='ACTIVE'",
      )
      .bind(r.tenantId, r.branchId)
      .all<{ payload_json: string }>(),
  ]);
  const assigned = (configured.results ?? []).some((row) => {
    const p = printerConfigurationSchema.safeParse(JSON.parse(row.payload_json).printing);
    return p.success && p.data.enabled && p.data.bridgeId === r.bridgeId;
  });
  if (
    (!enrollment && !assigned) ||
    (existing && (existing.trust_status !== "ACTIVE" || existing.lifecycle_state !== "ACTIVE"))
  )
    throw new SerametHttpError(403, "Print bridge enrollment is unavailable or revoked");
  await new DatabaseRateLimiter(db).consume(id, {
    bucket: wake ? "print-wake" : "print-bridge-report",
    limit: wake ? 20 : r.pull ? 300 : 40,
    windowSeconds: 60,
  });

  if (wake && (!assigned || r.events.length || r.pull || Math.abs(now - r.sentAt) > 30000))
    throw new SerametHttpError(403, "Invalid wake subscription");
  return { r, id, assigned };
}
