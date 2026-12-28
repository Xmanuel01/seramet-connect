import {
  authenticateSerametRequest,
  SerametHttpError,
  type SerametEnv,
  type ServerActor,
} from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import type { D1Database } from "@/server/database/d1";
import { DatabaseRateLimiter } from "@/server/rate-limit";
import { ServerOperationError } from "@/server/errors";
import { readBoundedText } from "@/server/bounded-body";
import {
  acknowledgementSchema,
  adaptivePollDelayMs,
  adminRateLimit,
  classifyCursor,
  deviceRateLimit,
  registrationSchema,
  replaySchema,
  resolveFailuresSchema,
  revocationSchema,
  SUPPORTED_SYNC_PROTOCOL_VERSIONS,
  SYNC_PROTOCOL_VERSION,
  syncLimits,
  syncRuntimePolicy,
} from "@/hybrid/sync-protocol";
import {
  acknowledgeEvents,
  authenticateSyncDevice,
  moveCheckpoint,
  pendingFailures,
  readDeviceCredential,
  readDomainEvents,
  registerSyncDevice,
  requestedSyncCapabilities,
  resolveFailures,
  revokeSyncDevice,
  rotateSyncCredential,
  SyncProtocolError,
  syncMonitor,
  type SyncDeviceContext,
} from "@/server/hybrid-sync-store";
import {
  readSnapshotRecords,
  readSnapshotRecordsByKey,
  readSnapshotTable,
  snapshotManifest,
  snapshotVerification,
} from "@/server/hybrid-snapshot-store";
import { AUTHORITY_STAGE, authorityAllowed } from "@/hybrid/progressive-deployment";
import { fleetAlerts, type BranchSignals } from "@/hybrid/operational-alerts";
import { readBranchStage } from "@/server/hybrid-deployment-api";
import { recordRefsSchema, snapshotLimits } from "@/hybrid/snapshot-contract";
import {
  commandBatchSchema,
  delegatedCommandSchema,
  grantAuthoritySchema,
  inboxAckSchema,
  ingestionLimits,
  ingestionRateLimit,
  authorityConfirmSchema,
  paymentDecisionSchema,
  paymentReferenceUploadSchema,
  releaseAuthoritySchema,
  resolveConflictSchema,
  revokeAuthoritySchema,
} from "@/hybrid/ingestion-contract";
import { reconciliationRequestSchema } from "@/hybrid/reconciliation-contract";
import { resolveRuntimeConfiguration } from "@/server/environment";
import {
  branchAuthority,
  confirmDeviceAuthority,
  deviceAuthorityView,
  grantBranchAuthority,
  ingestionPlatformEnabled,
  releaseDeviceAuthority,
  revokeBranchAuthority,
} from "@/server/hybrid-authority-store";
import { delegateCommand, IngestionService, resolveHeldConflict } from "@/server/hybrid-ingestion";
import {
  acknowledgeInbox,
  branchSyncStatus,
  decidePaymentReference,
  freshnessThresholds,
  listConflicts,
  readInbox,
  reconcileDay,
  uploadPaymentReferences,
  verifyPendingReferences,
  issueRemoteCommand,
  listRemoteCommands,
} from "@/server/hybrid-operations-store";
import { HYBRID_POLICY_KEY } from "@/hybrid/rollout-contract";
import { issueRemoteCommandSchema, type RemoteCommandKind } from "@/hybrid/remote-commands";

/** How far a verification's `asOf` may be from the cloud's clock (a protocol bound). */
const verificationClockWindowMs = 15 * 60_000;

/** Per-branch figures for fleet alerts, limited to the manager's branches. Read-only. */
async function branchAlertSignals(db: D1Database, actor: ServerActor): Promise<BranchSignals[]> {
  const branches = await db
    .prepare("SELECT id FROM branches WHERE tenant_id = ? AND active = 1")
    .bind(actor.tenantId)
    .all<{ id: string }>();
  const visible = (branches.results ?? [])
    .map((row) => row.id)
    .filter((id) => actor.branchScope.type === "ALL" || actor.assignedBranchIds.includes(id));
  if (visible.length === 0) return [];
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  // One query per signal for the whole restaurant, not per branch; branches with no rows get
  // the same zero or null the per-branch subqueries gave.
  const [modes, conflicts, references, runs] = await Promise.all([
    db
      .prepare("SELECT branch_id, mode FROM hybrid_branch_authority WHERE tenant_id = ?")
      .bind(actor.tenantId)
      .all<{ branch_id: string; mode: string }>(),
    db
      .prepare(
        `SELECT branch_id, COUNT(*) AS open_conflicts,
                SUM(CASE WHEN severity IN ('HIGH','CRITICAL') THEN 1 ELSE 0 END) AS critical_conflicts
         FROM hybrid_sync_conflicts WHERE tenant_id = ? AND status = 'OPEN'
         GROUP BY branch_id`,
      )
      .bind(actor.tenantId)
      .all<{ branch_id: string; open_conflicts: number; critical_conflicts: number | null }>(),
    db
      .prepare(
        `SELECT branch_id, COUNT(*) AS stale_references FROM hybrid_payment_references
         WHERE tenant_id = ? AND status = 'UNVERIFIED' AND recorded_at < ?
         GROUP BY branch_id`,
      )
      .bind(actor.tenantId, dayAgo)
      .all<{ branch_id: string; stale_references: number }>(),
    db
      .prepare(
        `SELECT r.branch_id, r.business_date, r.status FROM hybrid_reconciliation_runs r
         WHERE r.tenant_id = ? AND r.created_at = (
           SELECT MAX(x.created_at) FROM hybrid_reconciliation_runs x
           WHERE x.tenant_id = r.tenant_id AND x.branch_id = r.branch_id)`,
      )
      .bind(actor.tenantId)
      .all<{ branch_id: string; business_date: string; status: string }>(),
  ]);
  const modeByBranch = new Map((modes.results ?? []).map((row) => [row.branch_id, row.mode]));
  const conflictsByBranch = new Map((conflicts.results ?? []).map((row) => [row.branch_id, row]));
  const referencesByBranch = new Map(
    (references.results ?? []).map((row) => [row.branch_id, Number(row.stale_references)]),
  );
  const latestRun = new Map<string, { businessDate: string; status: string }>();
  for (const run of runs.results ?? [])
    if (!latestRun.has(run.branch_id))
      latestRun.set(run.branch_id, { businessDate: run.business_date, status: run.status });
  return visible.map((branchId) => {
    const open = conflictsByBranch.get(branchId);
    return {
      branchId,
      authorityHeld: modeByBranch.get(branchId) === "LOCAL",
      openConflicts: Number(open?.open_conflicts ?? 0),
      criticalConflicts: Number(open?.critical_conflicts ?? 0),
      latestReconciliation: latestRun.get(branchId) ?? null,
      staleUnverifiedReferences: referencesByBranch.get(branchId) ?? 0,
    };
  });
}

/**
 * Hybrid Phase 2 cloud synchronisation API v1 (docs/hybrid/phase-2/SYNC_API.md).
 *
 * Installation endpoints authenticate with an installation credential only (never a browser
 * session), and take tenant, branch and device from that credential's enrollment. Management
 * endpoints use the normal staff session with the device activation permission. The API only
 * reads business state: nothing here can create, repeat or change a sale, payment or journal.
 */
const prefix = "/api/seramet/hybrid/sync/v1/";
const noStore = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const deviceRoutes = new Set([
  "status",
  "events",
  "ack",
  "replay",
  "resync",
  "credentials/rotate",
  // Hybrid Phase 3 bootstrap snapshot (read-only, scoped by the enrollment).
  "snapshot/manifest",
  "snapshot/table",
  "snapshot/records",
  "snapshot/records/by-key",
  // Hybrid Phase 6: migration verification evidence (read-only).
  "snapshot/verification",
  // Hybrid Phase 4: ingestion, authority, inbox, payment references, reconciliation.
  "commands",
  "commands/delegate",
  "authority",
  "authority/confirm",
  "authority/release",
  "inbox",
  "inbox/ack",
  "payment-references",
  "reconciliation",
]);
const ingestionRoutes = new Set([
  "commands",
  "commands/delegate",
  "authority/confirm",
  "authority/release",
  "payment-references",
  "reconciliation",
]);

type SyncEnv = SerametEnv;

const respond = (body: unknown, status = 200) => Response.json(body, { status, headers: noStore });

function protocolError(error: SyncProtocolError) {
  return respond(
    { ok: false, code: error.code, message: error.message, ...error.details },
    error.status,
  );
}

/** One structured line per security-relevant or failure outcome; no credentials or payloads. */
function logSync(entry: Record<string, unknown>) {
  console.info(JSON.stringify({ component: "hybrid-sync", ...entry }));
}

async function readJson(request: Request, maxBytes: number = syncLimits.maxBodyBytes) {
  const text = await readBoundedText(request, maxBytes);
  if (text === null)
    throw new SyncProtocolError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SyncProtocolError(400, "INVALID_JSON", "Request body must be JSON");
  }
}

function parse<T>(
  schema: { safeParse: (value: unknown) => { success: boolean; data?: T } },
  value: unknown,
) {
  const result = schema.safeParse(value);
  if (!result.success) throw new SyncProtocolError(400, "INVALID_REQUEST", "Invalid request body");
  return result.data as T;
}

function integerParam(url: URL, name: string, fallback: number, max: number) {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^\d{1,10}$/.test(raw) || Number(raw) > max)
    throw new SyncProtocolError(400, "INVALID_REQUEST", `Invalid ${name}`);
  return Number(raw);
}

async function rateLimit(db: D1Database, key: string, policy: typeof deviceRateLimit) {
  try {
    await new DatabaseRateLimiter(db).consume(key, policy);
  } catch (error) {
    if (error instanceof ServerOperationError && error.status === 429)
      throw new SyncProtocolError(429, "RATE_LIMITED", "Too many requests; slow down", {
        retryAfterMs: 60_000,
      });
    throw error;
  }
}

function statusBody(device: SyncDeviceContext, now: Date) {
  return {
    ok: true,
    protocolVersion: SYNC_PROTOCOL_VERSION,
    supportedProtocolVersions: SUPPORTED_SYNC_PROTOCOL_VERSIONS,
    deviceId: device.deviceId,
    branchId: device.branchId,
    checkpoint: device.checkpoint,
    head: device.head,
    lag: Math.max(0, device.head - device.checkpoint),
    oldestRetained: device.oldestRetained,
    captureEnabled: device.captureEnabled,
    // Configuration is not duplicated as events: the existing per-restaurant configuration
    // revision changes whenever configuration does (authoritative-configuration.ts).
    configurationRevision: device.configurationRevision,
    credential: {
      version: device.credentialVersion,
      expiresAt: device.credentialExpiresAt,
      rotationRecommended: Date.parse(device.credentialExpiresAt) - now.getTime() < 14 * 86_400_000,
    },
  };
}

async function handleDeviceRoute(
  route: string,
  request: Request,
  db: D1Database,
  env: SyncEnv,
): Promise<Response> {
  const credential = readDeviceCredential(request);
  if (!credential)
    throw new SyncProtocolError(401, "CREDENTIAL_REQUIRED", "Installation credential required");
  const policy = syncRuntimePolicy(env);
  const now = new Date();
  const device = await authenticateSyncDevice(db, credential, policy, now);
  await rateLimit(db, `hybrid-sync:${device.tenantId}:${device.deviceId}`, deviceRateLimit);
  const url = new URL(request.url);
  if (ingestionRoutes.has(route) || route === "authority" || route.startsWith("inbox"))
    return handleIngestionRoute(route, request, db, env, device, now);

  if (route === "status") {
    if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
    return respond({ ...statusBody(device, now), failures: await pendingFailures(db, device) });
  }

  if (route === "events") {
    if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
    const after = integerParam(url, "after", device.checkpoint, 2_147_483_647);
    const limit = Math.max(
      1,
      integerParam(url, "limit", syncLimits.defaultPageSize, syncLimits.maxPageSize),
    );
    const idlePolls = integerParam(url, "idle", 0, 1_000);
    const cursor = classifyCursor({
      after,
      head: device.head,
      oldestRetained: device.oldestRetained,
    });
    if (cursor.kind === "ahead")
      throw new SyncProtocolError(409, "CURSOR_AHEAD", "Cursor is ahead of the stream; resync", {
        head: device.head,
      });
    if (cursor.kind === "expired") {
      logSync({
        outcome: "resync_required",
        tenantId: device.tenantId,
        deviceId: device.deviceId,
        after,
      });
      throw new SyncProtocolError(
        410,
        "RESYNC_REQUIRED",
        "Events after this cursor are no longer retained; resynchronise",
        { head: device.head, oldestRetained: cursor.oldestRetained },
      );
    }
    const page =
      after === device.head
        ? { events: [], hasMore: false, nextCursor: after }
        : await readDomainEvents(db, device, after, limit);
    return respond({
      ok: true,
      protocolVersion: SYNC_PROTOCOL_VERSION,
      head: device.head,
      events: page.events,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
      pollAfterMs: adaptivePollDelayMs({
        hasMore: page.hasMore,
        received: page.events.length,
        idlePolls,
      }),
    });
  }

  if (route === "snapshot/manifest") {
    if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
    return respond({ ok: true, ...(await snapshotManifest(db, device)) });
  }

  if (route === "snapshot/table") {
    if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
    const name = url.searchParams.get("name") ?? "";
    if (!/^[a-z_]{1,64}$/.test(name))
      throw new SyncProtocolError(400, "INVALID_REQUEST", "Invalid table name");
    return respond({
      ok: true,
      ...(await readSnapshotTable(db, device, {
        name,
        cursor: url.searchParams.get("cursor"),
        limit: integerParam(url, "limit", snapshotLimits.maxTablePage, snapshotLimits.maxTablePage),
      })),
    });
  }

  if (route === "snapshot/verification") {
    if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
    // Both sides must evaluate the working set at the same instant; the hub picks it and the
    // cloud accepts only an instant close to its own clock (no arbitrary historical scans).
    const raw = url.searchParams.get("asOf");
    const asOf = raw === null ? now : new Date(raw);
    if (
      Number.isNaN(asOf.getTime()) ||
      Math.abs(asOf.getTime() - now.getTime()) > verificationClockWindowMs
    )
      throw new SyncProtocolError(400, "INVALID_REQUEST", "asOf must be close to the current time");
    return respond({ ok: true, ...(await snapshotVerification(db, device, asOf)) });
  }

  if (route === "snapshot/records") {
    if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
    const cursor = url.searchParams.get("cursor");
    if (cursor !== null && cursor.length > 420)
      throw new SyncProtocolError(400, "INVALID_REQUEST", "Invalid snapshot cursor");
    return respond({
      ok: true,
      ...(await readSnapshotRecords(db, device, {
        cursor,
        limit: integerParam(
          url,
          "limit",
          snapshotLimits.maxRecordPage,
          snapshotLimits.maxRecordPage,
        ),
      })),
    });
  }

  if (request.method !== "POST") throw new SerametHttpError(405, "Method not allowed");

  if (route === "snapshot/records/by-key") {
    const { refs } = parse<{ refs: Array<{ entityType: string; entityId: string }> }>(
      recordRefsSchema,
      await readJson(request),
    );
    return respond({ ok: true, ...(await readSnapshotRecordsByKey(db, device, refs)) });
  }

  if (route === "ack") {
    const input = parse<{
      checkpoint: number;
      failures: Array<{ sequence: number; code: string }>;
      resolved: number[];
    }>(acknowledgementSchema, await readJson(request));
    const result = await acknowledgeEvents(db, device, input, now);
    if (result.quarantined.length)
      logSync({
        outcome: "events_quarantined",
        tenantId: device.tenantId,
        deviceId: device.deviceId,
        sequences: result.quarantined,
      });
    if (input.failures.length)
      logSync({
        outcome: "event_processing_failed",
        tenantId: device.tenantId,
        deviceId: device.deviceId,
        count: input.failures.length,
      });
    return respond({ ok: true, checkpoint: result.checkpoint, quarantined: result.quarantined });
  }

  if (route === "replay") {
    const { fromSequence } = parse<{ fromSequence: number }>(replaySchema, await readJson(request));
    const target = fromSequence - 1;
    const cursor = classifyCursor({
      after: target,
      head: device.head,
      oldestRetained: device.oldestRetained,
    });
    if (cursor.kind === "ahead")
      throw new SyncProtocolError(409, "CURSOR_AHEAD", "Replay start is ahead of the stream", {
        head: device.head,
      });
    if (cursor.kind === "expired")
      throw new SyncProtocolError(410, "RESYNC_REQUIRED", "Replay start is no longer retained", {
        head: device.head,
        oldestRetained: cursor.oldestRetained,
      });
    const checkpoint = await moveCheckpoint(db, device, target, "HYBRID_SYNC_REPLAY", now);
    logSync({
      outcome: "replay",
      tenantId: device.tenantId,
      deviceId: device.deviceId,
      checkpoint,
    });
    return respond({ ok: true, checkpoint, head: device.head });
  }

  if (route === "resync") {
    if ((await readBoundedText(request, 0)) !== "")
      throw new SyncProtocolError(400, "INVALID_REQUEST", "Resync takes no body");
    const checkpoint = await moveCheckpoint(db, device, device.head, "HYBRID_SYNC_RESYNC", now);
    logSync({
      outcome: "resync",
      tenantId: device.tenantId,
      deviceId: device.deviceId,
      checkpoint,
    });
    // Phase 2 installations hold no local business state yet; Phase 3 adds the projection
    // snapshot an installation downloads before continuing from this checkpoint.
    return respond({ ok: true, checkpoint, head: device.head, snapshotRequired: true });
  }

  // credentials/rotate
  if ((await readBoundedText(request, 0)) !== "")
    throw new SyncProtocolError(400, "INVALID_REQUEST", "Rotation takes no body");
  const rotated = await rotateSyncCredential(db, device, now);
  return respond({ ok: true, ...rotated });
}

function ledgerOption(env: SyncEnv) {
  return { requireInvoiceLedger: resolveRuntimeConfiguration(env).productionLike };
}

/** Hybrid Phase 4 device routes (docs/hybrid/phase-4/EVENT_INGESTION_SPECIFICATION.md). */
async function handleIngestionRoute(
  route: string,
  request: Request,
  db: D1Database,
  env: SyncEnv,
  device: SyncDeviceContext,
  now: Date,
): Promise<Response> {
  if (route === "authority") {
    if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
    return respond({ ok: true, ...(await deviceAuthorityView(db, device)) });
  }
  if (route === "inbox") {
    if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
    const limit = Math.max(
      1,
      integerParam(
        new URL(request.url),
        "limit",
        ingestionLimits.maxInboxPage,
        ingestionLimits.maxInboxPage,
      ),
    );
    // Provider evidence can arrive after the till uploaded a reference (a statement imported
    // later), so each inbox read re-checks this till's unverified references first. With none
    // pending it is one indexed read.
    await verifyPendingReferences(db, device);
    return respond({ ok: true, items: await readInbox(db, device, limit) });
  }
  if (request.method !== "POST") throw new SerametHttpError(405, "Method not allowed");
  if (route === "inbox/ack") {
    const { items } = parse<{
      items: Array<{
        id: string;
        result: "APPLIED" | "FAILED";
        code?: string;
        detail?: Record<string, unknown>;
      }>;
    }>(inboxAckSchema, await readJson(request));
    return respond({ ok: true, ...(await acknowledgeInbox(db, device, items, now)) });
  }
  // Every other Phase 4 route writes on the installation's behalf: it needs the restaurant in
  // hybrid capture, the rollout to request ingestion for this installation and the platform switch.
  if (!ingestionPlatformEnabled(env, device))
    throw new SyncProtocolError(
      403,
      "INGESTION_DISABLED",
      "Ingestion is not enabled on this platform",
    );
  if (!device.ingestRequested)
    throw new SyncProtocolError(
      403,
      "POLICY_DISABLED",
      "Ingestion is not enabled for this installation",
    );
  if (!device.captureEnabled)
    throw new SyncProtocolError(409, "CAPTURE_OFF", "The restaurant is not in hybrid capture");
  await rateLimit(db, `hybrid-ingest:${device.tenantId}:${device.deviceId}`, ingestionRateLimit);

  if (route === "authority/confirm") {
    const input = parse<{ epoch: number; fencingToken: string }>(
      authorityConfirmSchema,
      await readJson(request),
    );
    return respond({ ok: true, ...(await confirmDeviceAuthority(db, device, input, now)) });
  }
  if (route === "authority/release") {
    const input = parse<{
      epoch: number;
      fencingToken: string;
      finalUploadSequence: number;
      reason: string;
    }>(releaseAuthoritySchema, await readJson(request));
    const released = await releaseDeviceAuthority(db, device, input, now);
    logSync({
      outcome: "authority_released",
      tenantId: device.tenantId,
      deviceId: device.deviceId,
    });
    return respond({ ok: true, ...released });
  }
  if (route === "commands") {
    const batch = parse<{
      pendingAfterBatch: number;
      commands: import("@/hybrid/ingestion-contract").LocalCommandSubmission[];
    }>(commandBatchSchema, await readJson(request, ingestionLimits.maxBodyBytes));
    const started = Date.now();
    const service = new IngestionService(db, device, ledgerOption(env));
    const result = await service.ingest(batch.commands, batch.pendingAfterBatch, now);
    const held = result.results.filter(
      (entry) => entry.outcome === "QUARANTINED" || entry.outcome === "BLOCKED",
    );
    logSync({
      outcome: "ingested",
      tenantId: device.tenantId,
      deviceId: device.deviceId,
      commands: batch.commands.length,
      processed: result.results.length,
      held: held.length,
      stop: result.stop?.code ?? null,
      durationMs: Date.now() - started,
    });
    return respond({ ok: true, ...result });
  }
  if (route === "commands/delegate") {
    const input = parse<{
      commandId: string;
      idempotencyKey: string;
      authorityEpoch: number;
      fencingToken: string;
      action: string;
      actorId: string;
      payload: unknown;
      payloadHash: string;
    }>(delegatedCommandSchema, await readJson(request, ingestionLimits.maxPayloadBytes + 4_096));
    return respond({ ok: true, ...(await delegateCommand(db, device, input, ledgerOption(env))) });
  }
  if (route === "payment-references") {
    const input = parse<{
      references: Parameters<typeof uploadPaymentReferences>[2];
    }>(paymentReferenceUploadSchema, await readJson(request, 128 * 1024));
    return respond({
      ok: true,
      ...(await uploadPaymentReferences(db, device, input.references, now)),
    });
  }
  // reconciliation
  const input = parse<{
    businessDate: string;
    summary: import("@/hybrid/reconciliation").DaySummary;
    pendingCommands: number;
    unverifiedReferences: number;
  }>(reconciliationRequestSchema, await readJson(request, 512 * 1024));
  await verifyPendingReferences(db, device, now);
  const run = await reconcileDay(db, device, input, ledgerOption(env), now);
  logSync({
    outcome: "reconciled",
    tenantId: device.tenantId,
    deviceId: device.deviceId,
    status: run.status,
    discrepancies: run.discrepancies.length,
  });
  return respond({ ok: true, id: run.id, status: run.status, discrepancies: run.discrepancies });
}

function requireSyncManager(actor: ServerActor) {
  if (
    actor.authLevel !== "FULL" ||
    actor.credentialChangeRequired ||
    !actor.permissions.includes(permissions.deviceActivate)
  )
    throw new SerametHttpError(403, "Device activation permission required");
}

async function handleAdminRoute(
  route: string,
  request: Request,
  db: D1Database,
  env: SyncEnv,
): Promise<Response> {
  const actor = await authenticateSerametRequest(request, env);
  requireSyncManager(actor);
  await rateLimit(db, `hybrid-sync-admin:${actor.tenantId}:${actor.id}`, adminRateLimit);

  if (route === "monitor") {
    if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
    const monitor = await syncMonitor(db, actor);
    return respond({
      ok: true,
      ...monitor,
      // Phase 6: actionable alerts derived on request (docs/hybrid/phase-6/MONITORING.md).
      alerts: fleetAlerts(
        {
          devices: monitor.devices,
          branches: await branchAlertSignals(db, actor),
          minimumRuntimeVersion: env.HYBRID_MINIMUM_RUNTIME_VERSION,
        },
        new Date(),
      ),
    });
  }

  if (route === "devices") {
    if (request.method === "GET") {
      const monitor = await syncMonitor(db, actor);
      return respond({ ok: true, devices: monitor.devices });
    }
    if (request.method !== "POST") throw new SerametHttpError(405, "Method not allowed");
    const input = parse<{
      hardwareDeviceId: string;
      registrationKey: string;
      protocolVersion: number;
      appVersion?: string;
    }>(registrationSchema, await readJson(request));
    if (!SUPPORTED_SYNC_PROTOCOL_VERSIONS.includes(input.protocolVersion))
      throw new SyncProtocolError(
        400,
        "PROTOCOL_UNSUPPORTED",
        "Unsupported sync protocol version",
        {
          supportedProtocolVersions: SUPPORTED_SYNC_PROTOCOL_VERSIONS,
        },
      );
    const registered = await registerSyncDevice(db, actor, input, syncRuntimePolicy(env));
    logSync({
      outcome: registered.replayed ? "registration_replayed" : "registered",
      tenantId: actor.tenantId,
      deviceId: registered.deviceId,
    });
    return respond(
      { ok: true, ...registered, snapshotRequired: true, protocolVersion: SYNC_PROTOCOL_VERSION },
      registered.replayed ? 200 : 201,
    );
  }

  const phase4 = await handleAdminPhase4Route(route, request, db, env, actor);
  if (phase4) return phase4;

  const match = /^devices\/([A-Za-z0-9-]{1,200})\/(revoke|failures\/resolve)$/.exec(route);
  if (!match) throw new SerametHttpError(404, "Not found");
  if (request.method !== "POST") throw new SerametHttpError(405, "Method not allowed");
  const [, deviceId, action] = match;
  if (action === "revoke") {
    const { reason } = parse<{ reason: string }>(revocationSchema, await readJson(request));
    await revokeSyncDevice(db, actor, deviceId!, reason);
    logSync({ outcome: "revoked", tenantId: actor.tenantId, deviceId });
    return respond({ ok: true });
  }
  const { sequences } = parse<{ sequences: number[] }>(
    resolveFailuresSchema,
    await readJson(request),
  );
  return respond({ ok: true, ...(await resolveFailures(db, actor, deviceId!, sequences)) });
}

/** Phase 4 management routes: authority, conflicts, payment references, freshness. */
async function handleAdminPhase4Route(
  route: string,
  request: Request,
  db: D1Database,
  env: SyncEnv,
  actor: ServerActor,
): Promise<Response | null> {
  const url = new URL(request.url);
  // Phase 5: remote management commands for a branch's hubs (docs/hybrid/phase-5/REMOTE_MANAGEMENT.md).
  const commandRoute = /^branches\/([A-Za-z0-9_-]{1,200})\/commands$/.exec(route);
  if (commandRoute) {
    const branchId = commandRoute[1]!;
    if (actor.branchScope.type === "BRANCH" && !actor.assignedBranchIds.includes(branchId))
      throw new SerametHttpError(403, "Branch access required");
    if (request.method === "GET") {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 200);
      return respond({
        ok: true,
        commands: await listRemoteCommands(db, actor.tenantId, branchId, limit),
      });
    }
    if (request.method !== "POST") throw new SerametHttpError(405, "Method not allowed");
    const input = parse<{
      deviceId: string;
      kind: RemoteCommandKind;
      reason: string;
      ttlMinutes?: number;
      terminalId?: string;
    }>(issueRemoteCommandSchema, await readJson(request));
    const issued = await issueRemoteCommand(db, actor, { branchId, ...input });
    logSync({
      outcome: "remote_command_issued",
      tenantId: actor.tenantId,
      branchId,
      deviceId: input.deviceId,
      kind: input.kind,
    });
    return respond({ ok: true, ...issued }, 201);
  }
  const branchRoute =
    /^branches\/([A-Za-z0-9_-]{1,200})\/(authority|authority\/revoke|status)$/.exec(route);
  if (branchRoute) {
    const [, branchId, action] = branchRoute;
    if (actor.branchScope.type === "BRANCH" && !actor.assignedBranchIds.includes(branchId!))
      throw new SerametHttpError(403, "Branch access required");
    if (action === "status") {
      if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
      return respond({
        ok: true,
        ...(await branchSyncStatus(db, actor.tenantId, branchId!, freshnessThresholds(env))),
      });
    }
    if (action === "authority" && request.method === "GET")
      return respond({ ok: true, ...(await branchAuthority(db, actor.tenantId, branchId!)) });
    if (request.method !== "POST") throw new SerametHttpError(405, "Method not allowed");
    if (action === "authority") {
      if (!ingestionPlatformEnabled(env, { tenantId: actor.tenantId, branchId: branchId! }))
        throw new SyncProtocolError(
          403,
          "INGESTION_DISABLED",
          "Ingestion is not enabled on this platform",
        );
      const input = parse<{ deviceId: string; reason: string; expectedEpoch: number }>(
        grantAuthoritySchema,
        await readJson(request),
      );
      // Phase 6: a hub may hold a branch's sales only from the PILOT deployment stage on,
      // which needs the owner's named approval (docs/hybrid/phase-6/PROGRESSIVE_DEPLOYMENT.md).
      const stage = await readBranchStage(db, actor.tenantId, branchId!);
      if (!authorityAllowed(stage))
        throw new SyncProtocolError(
          403,
          "DEPLOYMENT_STAGE",
          `This branch is at deployment stage ${stage}; a hub may hold its sales from ${AUTHORITY_STAGE}`,
        );
      const granted = await grantBranchAuthority(db, actor, {
        branchId: branchId!,
        ...input,
        ingestRequested: async (device) => {
          const flag = await db
            .prepare(
              "SELECT enabled, configuration_json FROM feature_flags WHERE tenant_id = ? AND key = ?",
            )
            .bind(actor.tenantId, HYBRID_POLICY_KEY)
            .first<{ enabled: number; configuration_json: string }>();
          return (
            requestedSyncCapabilities(
              actor.tenantId,
              device.branchId,
              device.hardwareDeviceId,
              flag?.enabled ?? null,
              flag?.configuration_json ?? null,
            )?.["cloud-ingest"] === true
          );
        },
      });
      logSync({
        outcome: "authority_granted",
        tenantId: actor.tenantId,
        branchId,
        epoch: granted.epoch,
      });
      return respond({ ok: true, ...granted }, 201);
    }
    const input = parse<{ reason: string; expectedEpoch: number; forced: boolean }>(
      revokeAuthoritySchema,
      await readJson(request),
    );
    const revoked = await revokeBranchAuthority(db, actor, { branchId: branchId!, ...input });
    logSync({
      outcome: input.forced ? "authority_force_revoked" : "authority_handover_requested",
      tenantId: actor.tenantId,
      branchId,
    });
    return respond({ ok: true, ...revoked });
  }
  if (route === "conflicts") {
    if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
    const status = url.searchParams.get("status") ?? "OPEN";
    if (!["OPEN", "RESOLVED", "DISMISSED"].includes(status))
      throw new SyncProtocolError(400, "INVALID_REQUEST", "Invalid status");
    const branchId = url.searchParams.get("branchId") ?? undefined;
    if (branchId !== undefined && !/^[A-Za-z0-9_-]{1,200}$/.test(branchId))
      throw new SyncProtocolError(400, "INVALID_REQUEST", "Invalid branch");
    return respond({
      ok: true,
      conflicts: await listConflicts(db, actor, {
        status: status as "OPEN",
        ...(branchId ? { branchId } : {}),
        limit: integerParam(url, "limit", 100, 500),
      }),
    });
  }
  const conflictRoute = /^conflicts\/([0-9a-f-]{36})\/resolve$/.exec(route);
  if (conflictRoute) {
    if (request.method !== "POST") throw new SerametHttpError(405, "Method not allowed");
    requirePermission(actor, permissions.paymentsReconcile);
    const input = parse<{ action: "RETRY" | "DISMISS"; reason: string }>(
      resolveConflictSchema,
      await readJson(request),
    );
    const result = await resolveHeldConflict(db, actor, {
      conflictId: conflictRoute[1]!,
      ...input,
      requireInvoiceLedger: ledgerOption(env).requireInvoiceLedger,
      deviceContext: (deviceId) => deviceContextFor(db, env, actor.tenantId, deviceId),
    });
    logSync({
      outcome: "conflict_resolution",
      tenantId: actor.tenantId,
      action: input.action,
      status: result.status,
    });
    return respond({ ok: true, ...result });
  }
  const referenceRoute = /^payment-references\/([0-9a-f-]{36})\/decide$/.exec(route);
  if (referenceRoute) {
    if (request.method !== "POST") throw new SerametHttpError(405, "Method not allowed");
    requirePermission(actor, permissions.paymentsReconcile);
    const input = parse<{ decision: "VERIFY" | "REJECT"; reason: string }>(
      paymentDecisionSchema,
      await readJson(request),
    );
    return respond({
      ok: true,
      ...(await decidePaymentReference(db, actor, { id: referenceRoute[1]!, ...input })),
    });
  }
  return null;
}

function requirePermission(actor: ServerActor, permission: string) {
  if (!actor.permissions.includes(permission as never))
    throw new SerametHttpError(403, "Reconciliation permission required");
}

/** Device context for an installation, built the way device authentication builds it. */
async function deviceContextFor(
  db: D1Database,
  env: SyncEnv,
  tenantId: string,
  deviceId: string,
): Promise<SyncDeviceContext> {
  const row = await db
    .prepare(
      `SELECT d.tenant_id, d.id, d.branch_id, d.hardware_device_id, d.credential_version,
              d.credential_expires_at, d.checkpoint_sequence, d.protocol_version, d.ingest_sequence,
              d.reported_pending, COALESCE(rm.event_sequence, 0) AS head,
              COALESCE(rm.event_capture, 0) AS capture
       FROM sync_devices d LEFT JOIN tenant_state_read_models rm ON rm.tenant_id = d.tenant_id
       WHERE d.tenant_id = ? AND d.id = ?`,
    )
    .bind(tenantId, deviceId)
    .first<Record<string, unknown>>();
  if (!row) throw new SyncProtocolError(404, "DEVICE_NOT_FOUND", "No such installation");
  void env;
  return {
    tenantId: String(row["tenant_id"]),
    deviceId: String(row["id"]),
    branchId: String(row["branch_id"]),
    hardwareDeviceId: String(row["hardware_device_id"]),
    credentialVersion: Number(row["credential_version"]),
    credentialExpiresAt: String(row["credential_expires_at"]),
    checkpoint: Number(row["checkpoint_sequence"]),
    head: Number(row["head"]),
    captureEnabled: Number(row["capture"]) === 1,
    oldestRetained: null,
    configurationRevision: 0,
    protocolVersion: Number(row["protocol_version"]),
    ingestRequested: true,
    ingestSequence: Number(row["ingest_sequence"]),
    reportedPending: Number(row["reported_pending"]),
  };
}

export async function handleHybridSyncApi(
  request: Request,
  env: SyncEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(prefix)) return null;
  const route = url.pathname.slice(prefix.length);
  if (!env.SERAMET_DB)
    return protocolError(
      new SyncProtocolError(503, "STORAGE_UNAVAILABLE", "Sync storage unavailable"),
    );
  try {
    return deviceRoutes.has(route)
      ? await handleDeviceRoute(route, request, env.SERAMET_DB, env)
      : await handleAdminRoute(route, request, env.SERAMET_DB, env);
  } catch (error) {
    if (error instanceof SyncProtocolError) {
      if (error.status === 401 || error.status === 403)
        logSync({ outcome: "rejected", route, code: error.code });
      return protocolError(error);
    }
    if (error instanceof SerametHttpError)
      return respond({ ok: false, code: "REQUEST_REFUSED", message: error.message }, error.status);
    throw error;
  }
}
