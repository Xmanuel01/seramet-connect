import type { ServerActor } from "@/lib/seramet-auth";
import type { D1Database, D1PreparedStatement } from "@/server/database/d1";
import { runStandalone } from "@/server/database/d1";
import {
  domainEventFromRow,
  sha256Hex,
  type DomainEvent,
  type DomainEventRow,
} from "@/hybrid/domain-events";
import {
  HYBRID_POLICY_KEY,
  requestedCapabilities,
  rolloutPolicySchema,
  type PersistedRollout,
} from "@/hybrid/rollout-contract";
import {
  retentionFloor,
  scheduleFailure,
  syncLimits,
  type SyncRuntimePolicy,
} from "@/hybrid/sync-protocol";

/**
 * Database side of hybrid Phase 2 synchronisation (docs/hybrid/phase-2). Every function takes
 * the tenant and branch from an authenticated identity, never from request input.
 */

import { authorityRevocationStatements } from "@/server/hybrid-authority-store";

export class SyncProtocolError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const CREDENTIAL_PREFIX = "ssd1.";
/** last_seen_at is refreshed at most this often, so polling does not write on every request. */
const LAST_SEEN_RESOLUTION_MS = 5 * 60_000;
/** A rotated credential not used within this long is refused; the device rotates again. */
const PENDING_CREDENTIAL_MAX_AGE_MS = 7 * 86_400_000;

export type SyncDeviceContext = {
  tenantId: string;
  deviceId: string;
  branchId: string;
  hardwareDeviceId: string;
  credentialVersion: number;
  credentialExpiresAt: string;
  checkpoint: number;
  head: number;
  captureEnabled: boolean;
  oldestRetained: number | null;
  configurationRevision: number;
  protocolVersion: number;
  /** Phase 4: the rollout asks for ingestion at this branch and device (not the platform switch). */
  ingestRequested: boolean;
  /** Phase 4: upload progress (see migration 0049_hybrid_bidirectional_sync). */
  ingestSequence: number;
  reportedPending: number;
};

type DeviceAuthRow = {
  tenant_id: string;
  id: string;
  branch_id: string;
  hardware_device_id: string;
  status: string;
  credential_version: number;
  credential_expires_at: string;
  checkpoint_sequence: number;
  last_seen_at: string | null;
  protocol_version: number;
  credential_match: string;
  pending_credential_issued_at: string | null;
  trust_status: string;
  lifecycle_state: string;
  hardware_revoked_at: string | null;
  tenant_active: number;
  branch_active: number;
  branch_lifecycle: string;
  rollout_enabled: number | null;
  rollout_policy: string | null;
  head: number;
  capture: number;
  oldest_retained: number | null;
  configuration_revision: number | null;
  ingest_sequence: number;
  reported_pending: number;
};

export function generateSyncCredential() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return CREDENTIAL_PREFIX + btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function readDeviceCredential(request: Request) {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(ssd1\.[A-Za-z0-9_-]{40,64})$/.exec(header.trim());
  return match?.[1];
}

/** Whether the tenant's rollout policy asks for cloud sync at this branch and device. */
export function requestedSyncCapabilities(
  tenantId: string,
  branchId: string,
  hardwareDeviceId: string,
  enabled: number | null,
  rawPolicy: string | null,
) {
  if (rawPolicy === null || enabled === null) return null;
  let rollout: PersistedRollout;
  try {
    rollout = {
      tenantId,
      enabled: Number(enabled) === 1,
      policy: rolloutPolicySchema.parse(JSON.parse(rawPolicy)),
    };
  } catch {
    throw new SyncProtocolError(
      503,
      "ROLLOUT_POLICY_INVALID",
      "Hybrid rollout configuration is invalid; synchronisation unavailable",
    );
  }
  return requestedCapabilities(rollout, { tenantId, branchId, deviceId: hardwareDeviceId });
}

export function cloudSyncAllowed(
  tenantId: string,
  branchId: string,
  hardwareDeviceId: string,
  enabled: number | null,
  rawPolicy: string | null,
) {
  return (
    requestedSyncCapabilities(tenantId, branchId, hardwareDeviceId, enabled, rawPolicy)?.[
      "cloud-sync"
    ] === true
  );
}

/**
 * Resolves an installation credential to its enrollment, in one query that also returns the
 * stream head, retained history and configuration revision. Using the pending credential of a
 * rotation completes that rotation: the old credential stops working from then on.
 */
export async function authenticateSyncDevice(
  db: D1Database,
  credential: string,
  policy: SyncRuntimePolicy,
  now = new Date(),
): Promise<SyncDeviceContext> {
  const hash = await sha256Hex(credential);
  const row = await db
    .prepare(
      `SELECT d.tenant_id, d.id, d.branch_id, d.hardware_device_id, d.status,
              d.credential_version, d.credential_expires_at, d.checkpoint_sequence,
              d.last_seen_at, d.protocol_version, d.ingest_sequence, d.reported_pending,
              CASE WHEN d.credential_hash = ? THEN 'CURRENT' ELSE 'PENDING' END AS credential_match,
              d.pending_credential_issued_at,
              h.trust_status, h.lifecycle_state, h.revoked_at AS hardware_revoked_at,
              t.active AS tenant_active, b.active AS branch_active,
              b.lifecycle_state AS branch_lifecycle,
              f.enabled AS rollout_enabled, f.configuration_json AS rollout_policy,
              COALESCE(rm.event_sequence, 0) AS head, COALESCE(rm.event_capture, 0) AS capture,
              (SELECT MIN(e.sequence) FROM domain_events e WHERE e.tenant_id = d.tenant_id)
                AS oldest_retained,
              (SELECT c.revision FROM configuration_revisions c
                WHERE c.scope = 'tenant:' || d.tenant_id) AS configuration_revision
       FROM sync_devices d
       JOIN hardware_devices h ON h.tenant_id = d.tenant_id AND h.id = d.hardware_device_id
       JOIN tenants t ON t.id = d.tenant_id
       JOIN branches b ON b.tenant_id = d.tenant_id AND b.id = d.branch_id
       LEFT JOIN feature_flags f ON f.tenant_id = d.tenant_id AND f.key = ?
       LEFT JOIN tenant_state_read_models rm ON rm.tenant_id = d.tenant_id
       WHERE d.credential_hash = ? OR d.pending_credential_hash = ?
       LIMIT 1`,
    )
    .bind(hash, HYBRID_POLICY_KEY, hash, hash)
    .first<DeviceAuthRow>();
  if (!row) throw new SyncProtocolError(401, "CREDENTIAL_INVALID", "Unknown sync credential");
  if (row.status !== "ACTIVE")
    throw new SyncProtocolError(403, "DEVICE_REVOKED", "This installation has been revoked");
  if (
    row.trust_status !== "ACTIVE" ||
    row.lifecycle_state !== "ACTIVE" ||
    row.hardware_revoked_at !== null
  )
    throw new SyncProtocolError(403, "DEVICE_NOT_TRUSTED", "The device is no longer trusted");
  if (
    Number(row.tenant_active) !== 1 ||
    Number(row.branch_active) !== 1 ||
    row.branch_lifecycle !== "ACTIVE"
  )
    throw new SyncProtocolError(403, "BRANCH_INACTIVE", "The branch is not active");
  const requested = requestedSyncCapabilities(
    row.tenant_id,
    row.branch_id,
    row.hardware_device_id,
    row.rollout_enabled,
    row.rollout_policy,
  );
  if (!requested?.["cloud-sync"])
    throw new SyncProtocolError(403, "POLICY_DISABLED", "Cloud sync is not enabled here");

  let credentialVersion = Number(row.credential_version);
  let credentialExpiresAt = row.credential_expires_at;
  const stamp = now.toISOString();
  if (row.credential_match === "PENDING") {
    const issuedAt = row.pending_credential_issued_at
      ? Date.parse(row.pending_credential_issued_at)
      : Number.NaN;
    if (!Number.isFinite(issuedAt) || now.getTime() - issuedAt > PENDING_CREDENTIAL_MAX_AGE_MS)
      throw new SyncProtocolError(401, "CREDENTIAL_INVALID", "Unknown sync credential");
    credentialVersion += 1;
    credentialExpiresAt = new Date(
      now.getTime() + policy.credentialDays * 86_400_000,
    ).toISOString();
    const [promotion] = await db.batch([
      db
        .prepare(
          `UPDATE sync_devices SET credential_hash = pending_credential_hash,
             credential_version = credential_version + 1, credential_issued_at = ?,
             credential_expires_at = ?, pending_credential_hash = NULL,
             pending_credential_issued_at = NULL, last_seen_at = ?
           WHERE tenant_id = ? AND id = ? AND pending_credential_hash = ? AND status = 'ACTIVE'`,
        )
        .bind(stamp, credentialExpiresAt, stamp, row.tenant_id, row.id, hash),
      auditStatement(db, {
        tenantId: row.tenant_id,
        branchId: row.branch_id,
        actorId: `sync-device:${row.id}`,
        deviceId: row.hardware_device_id,
        action: "HYBRID_SYNC_CREDENTIAL_ROTATED",
        entityId: row.id,
        metadata: { credentialVersion },
        stamp,
      }),
    ]);
    if (promotion?.meta?.changes !== 1)
      throw new SyncProtocolError(409, "ROTATION_CONFLICT", "Credential rotation changed; retry");
  } else if (Date.parse(row.credential_expires_at) <= now.getTime()) {
    throw new SyncProtocolError(401, "CREDENTIAL_EXPIRED", "The sync credential has expired");
  } else if (
    !row.last_seen_at ||
    now.getTime() - Date.parse(row.last_seen_at) > LAST_SEEN_RESOLUTION_MS
  ) {
    await runStandalone(
      db
        .prepare("UPDATE sync_devices SET last_seen_at = ? WHERE tenant_id = ? AND id = ?")
        .bind(stamp, row.tenant_id, row.id),
    );
  }
  return {
    tenantId: row.tenant_id,
    deviceId: row.id,
    branchId: row.branch_id,
    hardwareDeviceId: row.hardware_device_id,
    credentialVersion,
    credentialExpiresAt,
    checkpoint: Number(row.checkpoint_sequence),
    head: Number(row.head),
    captureEnabled: Number(row.capture) === 1,
    oldestRetained: row.oldest_retained === null ? null : Number(row.oldest_retained),
    configurationRevision: Number(row.configuration_revision ?? 0),
    protocolVersion: Number(row.protocol_version),
    ingestRequested: requested["cloud-ingest"] === true,
    ingestSequence: Number(row.ingest_sequence ?? 0),
    reportedPending: Number(row.reported_pending ?? 0),
  };
}

/**
 * Events after `after` that this installation's branch may see (its own and tenant-wide),
 * bounded by count and size. `hasMore` is true when the page stopped early.
 */
export async function readDomainEvents(
  db: D1Database,
  device: Pick<SyncDeviceContext, "tenantId" | "branchId" | "head">,
  after: number,
  limit: number,
) {
  const result = await db
    .prepare(
      `SELECT sequence, id, branch_id, event_type, schema_version, aggregate_type, aggregate_id,
              aggregate_version, commit_revision, command, correlation_id, causation_id,
              occurred_at, payload_json, payload_hash
       FROM domain_events
       WHERE tenant_id = ? AND sequence > CAST(? AS INTEGER)
         AND (branch_id = ? OR branch_id IS NULL)
       ORDER BY sequence LIMIT CAST(? AS INTEGER)`,
    )
    .bind(device.tenantId, after, device.branchId, limit + 1)
    .all<DomainEventRow>();
  const rows = result.results ?? [];
  const events: DomainEvent[] = [];
  let bytes = 0;
  let truncated = rows.length > limit;
  for (const row of rows.slice(0, limit)) {
    let event: DomainEvent;
    try {
      event = await domainEventFromRow(row);
    } catch {
      // Never serve an event that fails its hash or contract; the consumer stops here.
      throw new SyncProtocolError(
        500,
        "EVENT_INTEGRITY_FAILED",
        "A stored event failed its integrity check",
        { sequence: Number(row.sequence) },
      );
    }
    bytes += JSON.stringify(event).length;
    if (events.length && bytes > syncLimits.maxPageBytes) {
      truncated = true;
      break;
    }
    events.push(event);
  }
  const last = events.at(-1)?.sequence ?? after;
  // Every event up to the head read during authentication was committed before that read, so
  // a page that did not stop early has delivered all of them that this branch may see.
  const nextCursor = truncated ? last : Math.max(last, device.head);
  return { events, hasMore: truncated, nextCursor };
}

export function auditStatement(
  db: D1Database,
  input: {
    tenantId: string;
    branchId: string | null;
    actorId: string;
    deviceId?: string | null;
    sessionId?: string | null;
    action: string;
    entityId: string;
    reason?: string;
    metadata: Record<string, unknown>;
    stamp: string;
  },
) {
  return db
    .prepare(
      `INSERT INTO audit_events
        (tenant_id, id, branch_id, actor_id, device_id, action, entity_type, entity_id, reason,
         correlation_id, session_id, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'SYNC_DEVICE', ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.tenantId,
      crypto.randomUUID(),
      input.branchId,
      input.actorId,
      input.deviceId ?? null,
      input.action,
      input.entityId,
      input.reason ?? null,
      crypto.randomUUID(),
      input.sessionId ?? null,
      JSON.stringify(input.metadata),
      input.stamp,
    );
}

/** Switches capture off once the restaurant has no active installation left. */
export function disableIdleCaptureStatement(db: D1Database, tenantId: string) {
  return db
    .prepare(
      `UPDATE tenant_state_read_models SET event_capture = 0
       WHERE tenant_id = ? AND event_capture = 1
         AND NOT EXISTS (SELECT 1 FROM sync_devices WHERE tenant_id = ? AND status = 'ACTIVE')`,
    )
    .bind(tenantId, tenantId);
}

/** Added to the existing device revocation batch in pos-auth-service. */
export function hybridSyncRevocationStatements(
  db: D1Database,
  actor: ServerActor,
  hardwareDeviceId: string,
  stamp: string,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE sync_devices SET status = 'REVOKED', revoked_at = ?, revoked_by = ?,
           revoke_reason = 'HARDWARE_DEVICE_REVOKED', pending_credential_hash = NULL,
           pending_credential_issued_at = NULL
         WHERE tenant_id = ? AND hardware_device_id = ? AND status = 'ACTIVE'`,
      )
      .bind(stamp, actor.id, actor.tenantId, hardwareDeviceId),
    // Phase 4: a revoked installation can no longer hold a branch. Its epoch is revoked with what
    // it already uploaded as the bound; anything later from it is held for review.
    db
      .prepare(
        `UPDATE hybrid_authority_epochs SET status = 'REVOKED', closed_by = ?, closed_at = ?,
           close_reason = 'HARDWARE_DEVICE_REVOKED', undelivered_token = NULL,
           accept_through_sequence = (SELECT d.ingest_sequence FROM sync_devices d
             WHERE d.tenant_id = hybrid_authority_epochs.tenant_id AND d.id = hybrid_authority_epochs.device_id)
         WHERE tenant_id = ? AND status = 'ACTIVE' AND device_id IN
           (SELECT id FROM sync_devices WHERE tenant_id = ? AND hardware_device_id = ?)`,
      )
      .bind(actor.id, stamp, actor.tenantId, actor.tenantId, hardwareDeviceId),
    db
      .prepare(
        // Held (LOCAL) or granted and still waiting for confirmation: back to the cloud.
        `UPDATE hybrid_branch_authority SET mode = 'CLOUD', device_id = NULL, updated_by = ?, updated_at = ?
         WHERE tenant_id = ? AND device_id IN
           (SELECT id FROM sync_devices WHERE tenant_id = ? AND hardware_device_id = ?)`,
      )
      .bind(actor.id, stamp, actor.tenantId, actor.tenantId, hardwareDeviceId),
    disableIdleCaptureStatement(db, actor.tenantId),
  ];
}

type RegistrationInput = {
  hardwareDeviceId: string;
  registrationKey: string;
  protocolVersion: number;
  appVersion?: string | undefined;
};

/**
 * Enrolls an installation on a trusted device and switches the restaurant's event capture on,
 * atomically. The returned credential is shown once; only its hash is stored. Retrying the
 * same registration key for the same device before the installation first connects re-issues
 * the credential (the first response may have been lost); any other reuse is refused.
 */
export async function registerSyncDevice(
  db: D1Database,
  actor: ServerActor,
  input: RegistrationInput,
  policy: SyncRuntimePolicy,
  now = new Date(),
) {
  if (!db.transaction)
    throw new SyncProtocolError(503, "STORAGE_UNAVAILABLE", "Transactional storage unavailable");
  const credential = generateSyncCredential();
  const hash = await sha256Hex(credential);
  const stamp = now.toISOString();
  const expiresAt = new Date(now.getTime() + policy.credentialDays * 86_400_000).toISOString();
  return db.transaction(async (tx) => {
    const device = await tx
      .prepare(
        `SELECT h.branch_id, b.active AS branch_active, b.lifecycle_state AS branch_lifecycle,
                f.enabled AS rollout_enabled, f.configuration_json AS rollout_policy
         FROM hardware_devices h
         JOIN branches b ON b.tenant_id = h.tenant_id AND b.id = h.branch_id
         JOIN tenants t ON t.id = h.tenant_id AND t.active = 1
         LEFT JOIN feature_flags f ON f.tenant_id = h.tenant_id AND f.key = ?
         WHERE h.tenant_id = ? AND h.id = ? AND h.trust_status = 'ACTIVE'
           AND h.lifecycle_state = 'ACTIVE' AND h.revoked_at IS NULL`,
      )
      .bind(HYBRID_POLICY_KEY, actor.tenantId, input.hardwareDeviceId)
      .first<{
        branch_id: string;
        branch_active: number;
        branch_lifecycle: string;
        rollout_enabled: number | null;
        rollout_policy: string | null;
      }>();
    if (!device)
      throw new SyncProtocolError(404, "DEVICE_NOT_TRUSTED", "Trusted active device not found");
    if (actor.branchScope.type !== "ALL" && !actor.assignedBranchIds.includes(device.branch_id))
      throw new SyncProtocolError(
        403,
        "BRANCH_OUT_OF_SCOPE",
        "Device branch is outside your authority",
      );
    if (Number(device.branch_active) !== 1 || device.branch_lifecycle !== "ACTIVE")
      throw new SyncProtocolError(403, "BRANCH_INACTIVE", "The branch is not active");
    if (
      !cloudSyncAllowed(
        actor.tenantId,
        device.branch_id,
        input.hardwareDeviceId,
        device.rollout_enabled,
        device.rollout_policy,
      )
    )
      throw new SyncProtocolError(
        403,
        "POLICY_DISABLED",
        "Cloud sync is not enabled for this device in the hybrid rollout policy",
      );

    const existing = await tx
      .prepare(
        `SELECT id, hardware_device_id, status, last_seen_at, credential_version
         FROM sync_devices WHERE tenant_id = ? AND registration_key = ?`,
      )
      .bind(actor.tenantId, input.registrationKey)
      .first<{
        id: string;
        hardware_device_id: string;
        status: string;
        last_seen_at: string | null;
        credential_version: number;
      }>();
    if (existing) {
      if (
        existing.hardware_device_id !== input.hardwareDeviceId ||
        existing.status !== "ACTIVE" ||
        existing.last_seen_at !== null
      )
        throw new SyncProtocolError(
          409,
          "REGISTRATION_KEY_REUSED",
          "This registration key was already used; revoke and register again with a new key",
        );
      const reissued = await tx
        .prepare(
          `UPDATE sync_devices SET credential_hash = ?, credential_version = credential_version + 1,
             credential_issued_at = ?, credential_expires_at = ?
           WHERE tenant_id = ? AND id = ? AND status = 'ACTIVE' AND last_seen_at IS NULL`,
        )
        .bind(hash, stamp, expiresAt, actor.tenantId, existing.id)
        .run();
      if (reissued.meta?.changes !== 1)
        throw new SyncProtocolError(409, "REGISTRATION_CONFLICT", "Registration changed; retry");
      await auditStatement(tx, {
        tenantId: actor.tenantId,
        branchId: device.branch_id,
        actorId: actor.id,
        deviceId: input.hardwareDeviceId,
        sessionId: actor.sessionId ?? null,
        action: "HYBRID_SYNC_CREDENTIAL_REISSUED",
        entityId: existing.id,
        metadata: { credentialVersion: Number(existing.credential_version) + 1 },
        stamp,
      }).run();
      const head = await streamHead(tx, actor.tenantId);
      return {
        deviceId: existing.id,
        branchId: device.branch_id,
        credential,
        credentialExpiresAt: expiresAt,
        initialCheckpoint: head,
        replayed: true,
      };
    }

    const active = await tx
      .prepare(
        "SELECT id FROM sync_devices WHERE tenant_id = ? AND hardware_device_id = ? AND status = 'ACTIVE'",
      )
      .bind(actor.tenantId, input.hardwareDeviceId)
      .first<{ id: string }>();
    if (active)
      throw new SyncProtocolError(
        409,
        "ALREADY_ENROLLED",
        "This device already has an active installation; revoke it first",
      );

    // Capture on first, then read the head: the installation starts after every event
    // already assigned, and every commit from here on records its events.
    await tx
      .prepare(
        `INSERT INTO tenant_state_read_models
          (tenant_id, schema_version, revision, payload_json, updated_by, updated_at,
           event_capture, event_sequence)
         VALUES (?, 3, 0, '{}', ?, ?, 1, 0)
         ON CONFLICT(tenant_id) DO UPDATE SET event_capture = 1`,
      )
      .bind(actor.tenantId, actor.id, stamp)
      .run();
    const head = await streamHead(tx, actor.tenantId);
    const deviceId = crypto.randomUUID();
    await tx
      .prepare(
        `INSERT INTO sync_devices
          (tenant_id, id, branch_id, hardware_device_id, status, registration_key,
           credential_hash, credential_version, credential_issued_at, credential_expires_at,
           protocol_version, app_version, checkpoint_sequence, checkpoint_at,
           registered_by, registered_at)
         VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        actor.tenantId,
        deviceId,
        device.branch_id,
        input.hardwareDeviceId,
        input.registrationKey,
        hash,
        stamp,
        expiresAt,
        input.protocolVersion,
        input.appVersion ?? null,
        head,
        stamp,
        actor.id,
        stamp,
      )
      .run();
    await auditStatement(tx, {
      tenantId: actor.tenantId,
      branchId: device.branch_id,
      actorId: actor.id,
      deviceId: input.hardwareDeviceId,
      sessionId: actor.sessionId ?? null,
      action: "HYBRID_SYNC_DEVICE_REGISTERED",
      entityId: deviceId,
      metadata: {
        hardwareDeviceId: input.hardwareDeviceId,
        protocolVersion: input.protocolVersion,
        appVersion: input.appVersion ?? null,
        initialCheckpoint: head,
      },
      stamp,
    }).run();
    return {
      deviceId,
      branchId: device.branch_id,
      credential,
      credentialExpiresAt: expiresAt,
      initialCheckpoint: head,
      replayed: false,
    };
  });
}

async function streamHead(db: D1Database, tenantId: string) {
  const row = await db
    .prepare("SELECT event_sequence FROM tenant_state_read_models WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ event_sequence: number }>();
  return Number(row?.event_sequence ?? 0);
}

/** Admin revocation of one installation, with capture switched off if none remains. */
export async function revokeSyncDevice(
  db: D1Database,
  actor: ServerActor,
  deviceId: string,
  reason: string,
  now = new Date(),
) {
  const device = await scopedDevice(db, actor, deviceId);
  if (device.status !== "ACTIVE")
    throw new SyncProtocolError(409, "ALREADY_REVOKED", "Installation is already revoked");
  const stamp = now.toISOString();
  const [revoked] = await db.batch([
    db
      .prepare(
        `UPDATE sync_devices SET status = 'REVOKED', revoked_at = ?, revoked_by = ?,
           revoke_reason = ?, pending_credential_hash = NULL, pending_credential_issued_at = NULL
         WHERE tenant_id = ? AND id = ? AND status = 'ACTIVE'`,
      )
      .bind(stamp, actor.id, reason, actor.tenantId, deviceId),
    ...authorityRevocationStatements(db, {
      tenantId: actor.tenantId,
      deviceId,
      actorId: actor.id,
      stamp,
      reason,
    }),
    disableIdleCaptureStatement(db, actor.tenantId),
    auditStatement(db, {
      tenantId: actor.tenantId,
      branchId: device.branch_id,
      actorId: actor.id,
      deviceId: device.hardware_device_id,
      sessionId: actor.sessionId ?? null,
      action: "HYBRID_SYNC_DEVICE_REVOKED",
      entityId: deviceId,
      reason,
      metadata: {},
      stamp,
    }),
  ]);
  if (revoked?.meta?.changes !== 1)
    throw new SyncProtocolError(409, "ALREADY_REVOKED", "Installation is already revoked");
}

async function scopedDevice(db: D1Database, actor: ServerActor, deviceId: string) {
  const device = await db
    .prepare(
      "SELECT id, branch_id, hardware_device_id, status FROM sync_devices WHERE tenant_id = ? AND id = ?",
    )
    .bind(actor.tenantId, deviceId)
    .first<{ id: string; branch_id: string; hardware_device_id: string; status: string }>();
  if (
    !device ||
    (actor.branchScope.type !== "ALL" && !actor.assignedBranchIds.includes(device.branch_id))
  )
    throw new SyncProtocolError(404, "DEVICE_NOT_FOUND", "Installation not found");
  return device;
}

/** Device-initiated rotation: the new credential works alongside the old until first use. */
export async function rotateSyncCredential(
  db: D1Database,
  device: SyncDeviceContext,
  now = new Date(),
) {
  const credential = generateSyncCredential();
  const stamp = now.toISOString();
  const [rotated] = await db.batch([
    db
      .prepare(
        `UPDATE sync_devices SET pending_credential_hash = ?, pending_credential_issued_at = ?
         WHERE tenant_id = ? AND id = ? AND status = 'ACTIVE'`,
      )
      .bind(await sha256Hex(credential), stamp, device.tenantId, device.deviceId),
    auditStatement(db, {
      tenantId: device.tenantId,
      branchId: device.branchId,
      actorId: `sync-device:${device.deviceId}`,
      deviceId: device.hardwareDeviceId,
      action: "HYBRID_SYNC_CREDENTIAL_ROTATION_STARTED",
      entityId: device.deviceId,
      metadata: { fromVersion: device.credentialVersion },
      stamp,
    }),
  ]);
  if (rotated?.meta?.changes !== 1)
    throw new SyncProtocolError(409, "ROTATION_CONFLICT", "Installation changed; retry");
  return { credential, activatesOnFirstUse: true };
}

/**
 * Records the installation's progress and any events it could not apply. The checkpoint only
 * moves forward here (retrying an acknowledgement is harmless); replay moves it back.
 */
export async function acknowledgeEvents(
  db: D1Database,
  device: SyncDeviceContext,
  input: {
    checkpoint: number;
    failures: Array<{ sequence: number; code: string }>;
    resolved: number[];
  },
  now = new Date(),
  random: () => number = Math.random,
) {
  if (input.checkpoint > device.head)
    throw new SyncProtocolError(409, "CURSOR_AHEAD", "Checkpoint is ahead of the stream head", {
      head: device.head,
    });
  const failureSequences = [...new Set(input.failures.map((failure) => failure.sequence))];
  if (failureSequences.length !== input.failures.length)
    throw new SyncProtocolError(400, "DUPLICATE_FAILURE", "Report each event once");
  if (failureSequences.some((sequence) => sequence > device.head))
    throw new SyncProtocolError(409, "CURSOR_AHEAD", "Failure names an unknown event");
  const stamp = now.toISOString();
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE sync_devices SET
           checkpoint_sequence = CASE WHEN checkpoint_sequence < CAST(? AS INTEGER)
             THEN CAST(? AS INTEGER) ELSE checkpoint_sequence END,
           checkpoint_at = ?, last_seen_at = ?
         WHERE tenant_id = ? AND id = ? AND status = 'ACTIVE'`,
      )
      .bind(input.checkpoint, input.checkpoint, stamp, stamp, device.tenantId, device.deviceId),
  ];
  const quarantined: number[] = [];
  if (failureSequences.length) {
    const marks = failureSequences.map(() => "?").join(",");
    const visible = await db
      .prepare(
        `SELECT sequence FROM domain_events WHERE tenant_id = ? AND sequence IN (${marks})
           AND (branch_id = ? OR branch_id IS NULL)`,
      )
      .bind(device.tenantId, ...failureSequences, device.branchId)
      .all<{ sequence: number }>();
    const known = new Set((visible.results ?? []).map((row) => Number(row.sequence)));
    if (failureSequences.some((sequence) => !known.has(sequence)))
      throw new SyncProtocolError(400, "UNKNOWN_EVENT", "Failure names an event not served here");
    const previous = await db
      .prepare(
        `SELECT sequence, attempt_count FROM sync_event_failures
         WHERE tenant_id = ? AND device_id = ? AND sequence IN (${marks})`,
      )
      .bind(device.tenantId, device.deviceId, ...failureSequences)
      .all<{ sequence: number; attempt_count: number }>();
    const attempts = new Map(
      (previous.results ?? []).map((row) => [Number(row.sequence), Number(row.attempt_count)]),
    );
    for (const failure of input.failures) {
      const scheduled = scheduleFailure({
        previousAttempts: attempts.get(failure.sequence) ?? 0,
        now,
        random,
      });
      if (scheduled.status === "QUARANTINED") quarantined.push(failure.sequence);
      statements.push(
        db
          .prepare(
            `INSERT INTO sync_event_failures
              (tenant_id, device_id, sequence, status, attempt_count, error_code,
               first_failed_at, last_failed_at, next_retry_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(tenant_id, device_id, sequence) DO UPDATE SET
               status = excluded.status, attempt_count = excluded.attempt_count,
               error_code = excluded.error_code, last_failed_at = excluded.last_failed_at,
               next_retry_at = excluded.next_retry_at, resolved_at = NULL, resolved_by = NULL`,
          )
          .bind(
            device.tenantId,
            device.deviceId,
            failure.sequence,
            scheduled.status,
            scheduled.attempts,
            failure.code,
            stamp,
            stamp,
            scheduled.nextRetryAt,
          ),
      );
    }
  }
  if (input.resolved.length) {
    statements.push(
      db
        .prepare(
          `UPDATE sync_event_failures SET status = 'RESOLVED', resolved_at = ?, resolved_by = ?,
             next_retry_at = NULL
           WHERE tenant_id = ? AND device_id = ? AND status = 'RETRYING'
             AND sequence IN (${input.resolved.map(() => "?").join(",")})`,
        )
        .bind(
          stamp,
          `sync-device:${device.deviceId}`,
          device.tenantId,
          device.deviceId,
          ...input.resolved,
        ),
    );
  }
  const [updated] = await db.batch(statements);
  if (updated?.meta?.changes !== 1)
    throw new SyncProtocolError(403, "DEVICE_REVOKED", "This installation has been revoked");
  const current = await db
    .prepare("SELECT checkpoint_sequence FROM sync_devices WHERE tenant_id = ? AND id = ?")
    .bind(device.tenantId, device.deviceId)
    .first<{ checkpoint_sequence: number }>();
  return { checkpoint: Number(current?.checkpoint_sequence ?? input.checkpoint), quarantined };
}

/**
 * Moves the checkpoint back so retained events are served again. Only notifications are
 * re-sent: no business command runs, so no sale, payment or journal can be repeated.
 */
export async function moveCheckpoint(
  db: D1Database,
  device: SyncDeviceContext,
  checkpoint: number,
  action: "HYBRID_SYNC_REPLAY" | "HYBRID_SYNC_RESYNC",
  now = new Date(),
) {
  const stamp = now.toISOString();
  const [moved] = await db.batch([
    db
      .prepare(
        `UPDATE sync_devices SET checkpoint_sequence = CAST(? AS INTEGER), checkpoint_at = ?,
           last_seen_at = ?
         WHERE tenant_id = ? AND id = ? AND status = 'ACTIVE'`,
      )
      .bind(checkpoint, stamp, stamp, device.tenantId, device.deviceId),
    auditStatement(db, {
      tenantId: device.tenantId,
      branchId: device.branchId,
      actorId: `sync-device:${device.deviceId}`,
      deviceId: device.hardwareDeviceId,
      action,
      entityId: device.deviceId,
      metadata: { from: device.checkpoint, to: checkpoint, head: device.head },
      stamp,
    }),
  ]);
  if (moved?.meta?.changes !== 1)
    throw new SyncProtocolError(403, "DEVICE_REVOKED", "This installation has been revoked");
  return checkpoint;
}

export async function pendingFailures(db: D1Database, device: SyncDeviceContext) {
  const rows = await db
    .prepare(
      `SELECT sequence, status, attempt_count, error_code, next_retry_at
       FROM sync_event_failures
       WHERE tenant_id = ? AND device_id = ? AND status <> 'RESOLVED'
       ORDER BY sequence LIMIT ${syncLimits.maxFailuresPerAck}`,
    )
    .bind(device.tenantId, device.deviceId)
    .all<{
      sequence: number;
      status: string;
      attempt_count: number;
      error_code: string;
      next_retry_at: string | null;
    }>();
  return (rows.results ?? []).map((row) => ({
    sequence: Number(row.sequence),
    status: row.status,
    attempts: Number(row.attempt_count),
    code: row.error_code,
    nextRetryAt: row.next_retry_at,
  }));
}

/** Installations and stream health for one restaurant, limited to the user's branches. */
export async function syncMonitor(db: D1Database, actor: ServerActor) {
  const [stream, devices, failures] = await Promise.all([
    db
      .prepare(
        `SELECT COALESCE(rm.event_sequence, 0) AS head, COALESCE(rm.event_capture, 0) AS capture,
                (SELECT MIN(sequence) FROM domain_events WHERE tenant_id = ?) AS oldest_retained
         FROM tenants t LEFT JOIN tenant_state_read_models rm ON rm.tenant_id = t.id
         WHERE t.id = ?`,
      )
      .bind(actor.tenantId, actor.tenantId)
      .first<{ head: number; capture: number; oldest_retained: number | null }>(),
    db
      .prepare(
        `SELECT id, branch_id, hardware_device_id, status, credential_version,
                credential_expires_at, protocol_version, app_version, checkpoint_sequence,
                checkpoint_at, last_seen_at, registered_at, revoked_at, revoke_reason
         FROM sync_devices WHERE tenant_id = ? ORDER BY registered_at LIMIT 200`,
      )
      .bind(actor.tenantId)
      .all<Record<string, unknown>>(),
    db
      .prepare(
        `SELECT device_id, status, COUNT(*) AS count, MIN(sequence) AS oldest
         FROM sync_event_failures WHERE tenant_id = ? AND status <> 'RESOLVED'
         GROUP BY device_id, status`,
      )
      .bind(actor.tenantId)
      .all<{ device_id: string; status: string; count: number; oldest: number }>(),
  ]);
  const head = Number(stream?.head ?? 0);
  const visible = (devices.results ?? []).filter(
    (row) =>
      actor.branchScope.type === "ALL" ||
      actor.assignedBranchIds.includes(String(row["branch_id"])),
  );
  const failureCounts = new Map<string, { retrying: number; quarantined: number }>();
  for (const row of failures.results ?? []) {
    const entry = failureCounts.get(row.device_id) ?? { retrying: 0, quarantined: 0 };
    if (row.status === "QUARANTINED") entry.quarantined += Number(row.count);
    else entry.retrying += Number(row.count);
    failureCounts.set(row.device_id, entry);
  }
  const activeCheckpoints = visible
    .filter((row) => row["status"] === "ACTIVE")
    .map((row) => Number(row["checkpoint_sequence"]));
  const slowest = activeCheckpoints.length ? Math.min(...activeCheckpoints) : head;
  const oldestUnacknowledged =
    slowest < head
      ? await db
          .prepare(
            `SELECT occurred_at FROM domain_events WHERE tenant_id = ? AND sequence > CAST(? AS INTEGER)
             ORDER BY sequence LIMIT 1`,
          )
          .bind(actor.tenantId, slowest)
          .first<{ occurred_at: string }>()
      : null;
  return {
    stream: {
      head,
      captureEnabled: Number(stream?.capture ?? 0) === 1,
      oldestRetained: stream?.oldest_retained == null ? null : Number(stream.oldest_retained),
      oldestUnacknowledgedAt: oldestUnacknowledged?.occurred_at ?? null,
    },
    devices: visible.map((row) => {
      const checkpoint = Number(row["checkpoint_sequence"]);
      const counts = failureCounts.get(String(row["id"])) ?? { retrying: 0, quarantined: 0 };
      return {
        id: String(row["id"]),
        branchId: String(row["branch_id"]),
        hardwareDeviceId: String(row["hardware_device_id"]),
        status: String(row["status"]),
        credentialVersion: Number(row["credential_version"]),
        credentialExpiresAt: String(row["credential_expires_at"]),
        protocolVersion: Number(row["protocol_version"]),
        appVersion: row["app_version"] ?? null,
        checkpoint,
        lag: row["status"] === "ACTIVE" ? Math.max(0, head - checkpoint) : null,
        checkpointAt: row["checkpoint_at"] ?? null,
        lastSeenAt: row["last_seen_at"] ?? null,
        registeredAt: String(row["registered_at"]),
        revokedAt: row["revoked_at"] ?? null,
        revokeReason: row["revoke_reason"] ?? null,
        failures: counts,
      };
    }),
  };
}

/** A person marks quarantined or retrying events as dealt with. */
export async function resolveFailures(
  db: D1Database,
  actor: ServerActor,
  deviceId: string,
  sequences: number[],
  now = new Date(),
) {
  const device = await scopedDevice(db, actor, deviceId);
  const stamp = now.toISOString();
  const [resolved] = await db.batch([
    db
      .prepare(
        `UPDATE sync_event_failures SET status = 'RESOLVED', resolved_at = ?, resolved_by = ?,
           next_retry_at = NULL
         WHERE tenant_id = ? AND device_id = ? AND status <> 'RESOLVED'
           AND sequence IN (${sequences.map(() => "?").join(",")})`,
      )
      .bind(stamp, actor.id, actor.tenantId, deviceId, ...sequences),
    auditStatement(db, {
      tenantId: actor.tenantId,
      branchId: device.branch_id,
      actorId: actor.id,
      deviceId: device.hardware_device_id,
      sessionId: actor.sessionId ?? null,
      action: "HYBRID_SYNC_FAILURES_RESOLVED",
      entityId: deviceId,
      metadata: { sequences },
      stamp,
    }),
  ]);
  return { resolved: Number(resolved?.meta?.changes ?? 0) };
}

const PRUNE_BATCH = 5_000;

/**
 * Hourly retention (workers.ts). Only restaurants that still hold events are visited, so with
 * no installation anywhere this is one read. For each: events every active installation has
 * acknowledged, below any unresolved failure and older than the minimum retention are
 * removed; anything older than the maximum retention is removed even if unacknowledged (an
 * installation offline that long resynchronises), but still never at or past an unresolved
 * failure. At most one bounded batch per restaurant per run.
 *
 * Only a contiguous prefix `sequence <= limit` is ever removed. occurred_at is taken before
 * the commit, so timestamps need not follow sequence order; deleting row by row on age could
 * drop position N+1 and keep N, and installations, which compare only against the lowest
 * retained position, would miss N+1 without noticing. The age bounds therefore stop just below
 * the first position that is still too young.
 */
export async function pruneSyncEventHistory(
  db: D1Database,
  policy: SyncRuntimePolicy,
  at = new Date(),
) {
  const tenants = await db
    .prepare(
      `SELECT rm.tenant_id, rm.event_sequence AS head,
              (SELECT MIN(d.checkpoint_sequence) FROM sync_devices d
                WHERE d.tenant_id = rm.tenant_id AND d.status = 'ACTIVE') AS min_checkpoint,
              (SELECT COUNT(*) FROM sync_devices d
                WHERE d.tenant_id = rm.tenant_id AND d.status = 'ACTIVE') AS active_devices,
              (SELECT MIN(f.sequence) FROM sync_event_failures f
                WHERE f.tenant_id = rm.tenant_id AND f.status <> 'RESOLVED') AS min_failure
       FROM tenant_state_read_models rm
       WHERE rm.event_sequence > 0
         AND EXISTS (SELECT 1 FROM domain_events e WHERE e.tenant_id = rm.tenant_id)`,
    )
    .all<{
      tenant_id: string;
      head: number;
      min_checkpoint: number | null;
      active_devices: number;
      min_failure: number | null;
    }>();
  const minAge = new Date(at.getTime() - policy.minRetentionHours * 3_600_000).toISOString();
  const maxAge = new Date(at.getTime() - policy.maxRetentionDays * 86_400_000).toISOString();
  let removed = 0;
  for (const tenant of tenants.results ?? []) {
    const head = Number(tenant.head);
    const failureLimit = tenant.min_failure === null ? head : Number(tenant.min_failure) - 1;
    const floor = retentionFloor({
      head,
      activeCheckpoints:
        Number(tenant.active_devices) > 0 && tenant.min_checkpoint !== null
          ? [Number(tenant.min_checkpoint)]
          : [],
      oldestUnresolvedFailure: tenant.min_failure === null ? null : Number(tenant.min_failure),
    });
    // The first position still younger than each age bound; everything below it may go.
    const young = await db
      .prepare(
        `SELECT
           (SELECT MIN(sequence) FROM domain_events
             WHERE tenant_id = ? AND occurred_at >= ?) AS first_recent,
           (SELECT MIN(sequence) FROM domain_events
             WHERE tenant_id = ? AND occurred_at >= ?) AS first_unexpired`,
      )
      .bind(tenant.tenant_id, minAge, tenant.tenant_id, maxAge)
      .first<{ first_recent: number | null; first_unexpired: number | null }>();
    const below = (first: number | null | undefined) =>
      first === null || first === undefined ? head : Number(first) - 1;
    const acknowledgedLimit = Math.min(floor, below(young?.first_recent));
    const expiredLimit = Math.min(failureLimit, below(young?.first_unexpired));
    const limit = Math.max(0, acknowledgedLimit, expiredLimit);
    if (limit === 0) continue;
    const result = await db
      .prepare(
        `DELETE FROM domain_events WHERE tenant_id = ? AND sequence IN (
           SELECT sequence FROM domain_events WHERE tenant_id = ?
             AND sequence <= CAST(? AS INTEGER)
           ORDER BY sequence LIMIT ${PRUNE_BATCH})`,
      )
      .bind(tenant.tenant_id, tenant.tenant_id, limit)
      .run();
    removed += Number(result.meta?.changes ?? 0);
  }
  return { tenants: tenants.results?.length ?? 0, removed };
}
