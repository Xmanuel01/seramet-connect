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
} from "@/server/hybrid-snapshot-store";
import { recordRefsSchema, snapshotLimits } from "@/hybrid/snapshot-contract";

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

async function readJson(request: Request) {
  if (Number(request.headers.get("content-length") ?? 0) > syncLimits.maxBodyBytes)
    throw new SyncProtocolError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
  const text = await request.text();
  if (text.length > syncLimits.maxBodyBytes)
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
    if ((await request.text()).length > 0)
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
  if ((await request.text()).length > 0)
    throw new SyncProtocolError(400, "INVALID_REQUEST", "Rotation takes no body");
  const rotated = await rotateSyncCredential(db, device, now);
  return respond({ ok: true, ...rotated });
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
    return respond({ ok: true, ...(await syncMonitor(db, actor)) });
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
