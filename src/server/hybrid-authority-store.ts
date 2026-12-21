import type { RemoteCommandKind } from "@/hybrid/remote-commands";
import type { ServerActor } from "@/lib/seramet-auth";
import type { D1Database, D1PreparedStatement } from "@/server/database/d1";
import { sha256Hex } from "@/hybrid/domain-events";
import {
  auditStatement,
  SyncProtocolError,
  type SyncDeviceContext,
} from "@/server/hybrid-sync-store";

/**
 * Branch transaction authority in the cloud (docs/hybrid/phase-4/TRANSACTION_AUTHORITY_MODEL.md).
 *
 * A branch is run either by the online system (CLOUD, the default) or by one enrolled
 * installation (LOCAL) under an epoch with a fencing token. The cloud issues the epoch; the till
 * cannot make one up. While a branch is LOCAL, the cloud refuses its own staff writes to it and
 * any write that would change a record the till owns (repository guard). Leaving LOCAL happens in
 * one of two ways only:
 *
 * - release: the till hands the branch back after uploading everything it recorded; its final
 *   upload sequence bounds what may still be accepted from that epoch;
 * - forced revocation: a manager declares the till unreachable. The cloud takes the branch back,
 *   and anything the till uploads later under that epoch is held for review, never accepted
 *   automatically and never thrown away. The cloud never does this by itself because a till went
 *   quiet: an offline till may still be serving guests.
 */
export type BranchAuthority = {
  mode: "CLOUD" | "LOCAL";
  deviceId: string | null;
  epoch: number;
};

export type EpochRow = {
  epoch: number;
  device_id: string;
  fencing_token_hash: string;
  undelivered_token: string | null;
  status: "ACTIVE" | "RELEASED" | "REVOKED";
  granted_at: string;
  accept_through_sequence: number | null;
};

/** The platform switch for ingestion; off unless the Worker environment says "true". */
export function ingestionPlatformEnabled(env: { HYBRID_INGEST_ENABLED?: string }) {
  return env.HYBRID_INGEST_ENABLED === "true";
}

export async function branchAuthority(
  db: D1Database,
  tenantId: string,
  branchId: string,
): Promise<BranchAuthority> {
  const row = await db
    .prepare(
      "SELECT mode, device_id, epoch FROM hybrid_branch_authority WHERE tenant_id = ? AND branch_id = ?",
    )
    .bind(tenantId, branchId)
    .first<{ mode: "CLOUD" | "LOCAL"; device_id: string | null; epoch: number }>();
  return row
    ? { mode: row.mode, deviceId: row.device_id, epoch: Number(row.epoch) }
    : { mode: "CLOUD", deviceId: null, epoch: 0 };
}

export async function readEpoch(db: D1Database, tenantId: string, branchId: string, epoch: number) {
  return db
    .prepare(
      `SELECT epoch, device_id, fencing_token_hash, undelivered_token, status, granted_at,
              accept_through_sequence
       FROM hybrid_authority_epochs WHERE tenant_id = ? AND branch_id = ? AND epoch = ?`,
    )
    .bind(tenantId, branchId, epoch)
    .first<EpochRow>();
}

/** Next inbox position for an installation, computed inside the insert. */
export function inboxStatement(
  db: D1Database,
  input: {
    tenantId: string;
    deviceId: string;
    kind:
      | "AUTHORITY_GRANTED"
      | "AUTHORITY_REVOKED"
      | "PAYMENT_REFERENCE_VERIFIED"
      | "PAYMENT_REFERENCE_REJECTED"
      | "CONFLICT_RESOLVED"
      | RemoteCommandKind;
    payload: Record<string, unknown>;
    actorId: string;
    stamp: string;
    /** Phase 5: commands carry their own id (returned to the manager) and an expiry. */
    id?: string;
    expiresAt?: string | null;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO hybrid_device_inbox
        (tenant_id, device_id, id, sequence, kind, payload_json, status, created_by, created_at, expires_at)
       SELECT ?, ?, ?, COALESCE(MAX(sequence), 0) + 1, ?, ?, 'PENDING', ?, ?, ?
       FROM hybrid_device_inbox WHERE tenant_id = ? AND device_id = ?`,
    )
    .bind(
      input.tenantId,
      input.deviceId,
      input.id ?? crypto.randomUUID(),
      input.kind,
      JSON.stringify(input.payload),
      input.actorId,
      input.stamp,
      input.expiresAt ?? null,
      input.tenantId,
      input.deviceId,
    );
}

async function tenantCaptureOn(db: D1Database, tenantId: string) {
  const row = await db
    .prepare("SELECT event_capture FROM tenant_state_read_models WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ event_capture: number }>();
  return Number(row?.event_capture) === 1;
}

/**
 * Grants a branch to one installation. Refused unless the restaurant is in hybrid mode (event
 * capture on), the installation is active and enrolled for that branch, ingestion is requested
 * for it by the rollout and switched on for the platform, and no epoch is active. `expectedEpoch`
 * makes the grant a compare-and-set on what the manager saw.
 */
export async function grantBranchAuthority(
  db: D1Database,
  actor: ServerActor,
  input: {
    branchId: string;
    deviceId: string;
    reason: string;
    expectedEpoch: number;
    ingestRequested: (device: { branchId: string; hardwareDeviceId: string }) => Promise<boolean>;
  },
  now = new Date(),
) {
  const device = await db
    .prepare(
      "SELECT id, branch_id, hardware_device_id, status FROM sync_devices WHERE tenant_id = ? AND id = ?",
    )
    .bind(actor.tenantId, input.deviceId)
    .first<{ id: string; branch_id: string; hardware_device_id: string; status: string }>();
  if (!device || device.status !== "ACTIVE")
    throw new SyncProtocolError(404, "DEVICE_NOT_FOUND", "No active installation with that id");
  if (device.branch_id !== input.branchId)
    throw new SyncProtocolError(
      409,
      "BRANCH_MISMATCH",
      "The installation is enrolled at another branch",
    );
  if (!(await tenantCaptureOn(db, actor.tenantId)))
    throw new SyncProtocolError(
      409,
      "CAPTURE_OFF",
      "Switch the restaurant to hybrid capture first",
    );
  if (
    !(await input.ingestRequested({
      branchId: device.branch_id,
      hardwareDeviceId: device.hardware_device_id,
    }))
  )
    throw new SyncProtocolError(
      403,
      "POLICY_DISABLED",
      "Ingestion is not enabled for this installation",
    );
  const current = await branchAuthority(db, actor.tenantId, input.branchId);
  if (current.epoch !== input.expectedEpoch)
    throw new SyncProtocolError(409, "AUTHORITY_CHANGED", "Branch authority changed; reload", {
      epoch: current.epoch,
    });
  if (current.mode === "LOCAL")
    throw new SyncProtocolError(409, "AUTHORITY_HELD", "Another installation holds this branch", {
      deviceId: current.deviceId,
    });
  const lastEpoch = await db
    .prepare(
      "SELECT COALESCE(MAX(epoch), 0) AS epoch FROM hybrid_authority_epochs WHERE tenant_id = ? AND branch_id = ?",
    )
    .bind(actor.tenantId, input.branchId)
    .first<{ epoch: number }>();
  const epoch = Math.max(Number(lastEpoch?.epoch ?? 0), current.epoch) + 1;
  const token = crypto.randomUUID();
  const stamp = now.toISOString();
  try {
    const results = await db.batch([
      db
        .prepare(
          `INSERT INTO hybrid_branch_authority (tenant_id, branch_id, mode, device_id, epoch, updated_by, updated_at)
           VALUES (?, ?, 'LOCAL', ?, ?, ?, ?)
           ON CONFLICT(tenant_id, branch_id) DO UPDATE SET mode = 'LOCAL', device_id = excluded.device_id,
             epoch = excluded.epoch, updated_by = excluded.updated_by, updated_at = excluded.updated_at
           WHERE hybrid_branch_authority.mode = 'CLOUD' AND hybrid_branch_authority.epoch = ?`,
        )
        .bind(
          actor.tenantId,
          input.branchId,
          device.id,
          epoch,
          actor.id,
          stamp,
          input.expectedEpoch,
        ),
      db
        .prepare(
          `INSERT INTO hybrid_authority_epochs
            (tenant_id, branch_id, epoch, device_id, fencing_token_hash, undelivered_token, status,
             granted_by, granted_at, grant_reason)
           SELECT ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM hybrid_branch_authority WHERE tenant_id = ? AND branch_id = ?
             AND mode = 'LOCAL' AND device_id = ? AND epoch = ?)`,
        )
        .bind(
          actor.tenantId,
          input.branchId,
          epoch,
          device.id,
          await sha256Hex(token),
          token,
          actor.id,
          stamp,
          input.reason,
          actor.tenantId,
          input.branchId,
          device.id,
          epoch,
        ),
      inboxStatement(db, {
        tenantId: actor.tenantId,
        deviceId: device.id,
        kind: "AUTHORITY_GRANTED",
        payload: { epoch, branchId: input.branchId },
        actorId: actor.id,
        stamp,
      }),
      auditStatement(db, {
        tenantId: actor.tenantId,
        branchId: input.branchId,
        actorId: actor.id,
        sessionId: actor.sessionId ?? null,
        action: "HYBRID_AUTHORITY_GRANTED",
        entityId: device.id,
        reason: input.reason,
        metadata: { epoch, previousEpoch: current.epoch },
        stamp,
      }),
    ]);
    if (results[1]?.meta?.changes !== 1)
      throw new SyncProtocolError(409, "AUTHORITY_CHANGED", "Branch authority changed; reload");
  } catch (error) {
    if (error instanceof SyncProtocolError) throw error;
    if (/UNIQUE|constraint/i.test(String((error as Error).message)))
      throw new SyncProtocolError(409, "AUTHORITY_CHANGED", "Branch authority changed; reload");
    throw error;
  }
  return { branchId: input.branchId, deviceId: device.id, epoch, mode: "LOCAL" as const };
}

/**
 * Takes a branch back. Not forced: asks the till to hand over (it uploads, then releases).
 * Forced: the till is unreachable; the cloud takes the branch at once, accepting from the epoch
 * only what it has already processed, and holding anything later for review.
 */
export async function revokeBranchAuthority(
  db: D1Database,
  actor: ServerActor,
  input: { branchId: string; reason: string; expectedEpoch: number; forced: boolean },
  now = new Date(),
) {
  const current = await branchAuthority(db, actor.tenantId, input.branchId);
  if (current.mode !== "LOCAL" || current.epoch !== input.expectedEpoch || !current.deviceId)
    throw new SyncProtocolError(409, "AUTHORITY_CHANGED", "Branch authority changed; reload", {
      mode: current.mode,
      epoch: current.epoch,
    });
  const stamp = now.toISOString();
  const deviceId = current.deviceId;
  if (!input.forced) {
    await db.batch([
      inboxStatement(db, {
        tenantId: actor.tenantId,
        deviceId,
        kind: "AUTHORITY_REVOKED",
        payload: { epoch: current.epoch, forced: false, branchId: input.branchId },
        actorId: actor.id,
        stamp,
      }),
      auditStatement(db, {
        tenantId: actor.tenantId,
        branchId: input.branchId,
        actorId: actor.id,
        sessionId: actor.sessionId ?? null,
        action: "HYBRID_AUTHORITY_HANDOVER_REQUESTED",
        entityId: deviceId,
        reason: input.reason,
        metadata: { epoch: current.epoch },
        stamp,
      }),
    ]);
    return { mode: "LOCAL" as const, epoch: current.epoch, handoverRequested: true };
  }
  const results = await db.batch([
    db
      .prepare(
        `UPDATE hybrid_authority_epochs SET status = 'REVOKED', closed_by = ?, closed_at = ?,
           close_reason = ?, undelivered_token = NULL,
           accept_through_sequence = (SELECT ingest_sequence FROM sync_devices
             WHERE tenant_id = ? AND id = ?)
         WHERE tenant_id = ? AND branch_id = ? AND epoch = ? AND status = 'ACTIVE'`,
      )
      .bind(
        actor.id,
        stamp,
        input.reason,
        actor.tenantId,
        deviceId,
        actor.tenantId,
        input.branchId,
        current.epoch,
      ),
    db
      .prepare(
        `UPDATE hybrid_branch_authority SET mode = 'CLOUD', device_id = NULL, updated_by = ?, updated_at = ?
         WHERE tenant_id = ? AND branch_id = ? AND mode = 'LOCAL' AND epoch = ?`,
      )
      .bind(actor.id, stamp, actor.tenantId, input.branchId, current.epoch),
    inboxStatement(db, {
      tenantId: actor.tenantId,
      deviceId,
      kind: "AUTHORITY_REVOKED",
      payload: { epoch: current.epoch, forced: true, branchId: input.branchId },
      actorId: actor.id,
      stamp,
    }),
    auditStatement(db, {
      tenantId: actor.tenantId,
      branchId: input.branchId,
      actorId: actor.id,
      sessionId: actor.sessionId ?? null,
      action: "HYBRID_AUTHORITY_FORCE_REVOKED",
      entityId: deviceId,
      reason: input.reason,
      metadata: { epoch: current.epoch },
      stamp,
    }),
  ]);
  if (results[0]?.meta?.changes !== 1 || results[1]?.meta?.changes !== 1)
    throw new SyncProtocolError(409, "AUTHORITY_CHANGED", "Branch authority changed; reload");
  return { mode: "CLOUD" as const, epoch: current.epoch, handoverRequested: false };
}

/**
 * The installation's view of its authority. While an epoch is active and the installation has
 * not confirmed it, the fencing token is included; after confirmation it is erased from the
 * cloud and only its hash remains.
 */
export async function deviceAuthorityView(db: D1Database, device: SyncDeviceContext) {
  const latest = await db
    .prepare(
      `SELECT epoch, device_id, fencing_token_hash, undelivered_token, status, granted_at,
              accept_through_sequence
       FROM hybrid_authority_epochs WHERE tenant_id = ? AND branch_id = ? AND device_id = ?
       ORDER BY epoch DESC LIMIT 1`,
    )
    .bind(device.tenantId, device.branchId, device.deviceId)
    .first<EpochRow>();
  const branch = await branchAuthority(db, device.tenantId, device.branchId);
  return {
    branchMode: branch.mode,
    branchEpoch: branch.epoch,
    ingestSequence: device.ingestSequence,
    epoch: latest
      ? {
          epoch: Number(latest.epoch),
          status: latest.status,
          grantedAt: latest.granted_at,
          acceptThroughSequence:
            latest.accept_through_sequence === null ? null : Number(latest.accept_through_sequence),
          ...(latest.status === "ACTIVE" && latest.undelivered_token
            ? { fencingToken: latest.undelivered_token }
            : {}),
        }
      : null,
  };
}

/** The installation stored the token durably; the cloud keeps only its hash from now on. */
export async function confirmDeviceAuthority(
  db: D1Database,
  device: SyncDeviceContext,
  input: { epoch: number; fencingToken: string },
  now = new Date(),
) {
  const row = await readEpoch(db, device.tenantId, device.branchId, input.epoch);
  if (!row || row.device_id !== device.deviceId || row.status !== "ACTIVE")
    throw new SyncProtocolError(409, "AUTHORITY_CHANGED", "This epoch is not active for you");
  if ((await sha256Hex(input.fencingToken)) !== row.fencing_token_hash)
    throw new SyncProtocolError(403, "FENCING_TOKEN_INVALID", "Fencing token does not match");
  await db
    .prepare(
      `UPDATE hybrid_authority_epochs SET undelivered_token = NULL, delivered_at = COALESCE(delivered_at, ?)
       WHERE tenant_id = ? AND branch_id = ? AND epoch = ?`,
    )
    .bind(now.toISOString(), device.tenantId, device.branchId, input.epoch)
    .run();
  return { epoch: input.epoch, confirmed: true };
}

/**
 * Controlled hand-back by the till. Every command it assigned under the epoch must already be
 * processed, so nothing it recorded can arrive after the branch is the cloud's again.
 */
export async function releaseDeviceAuthority(
  db: D1Database,
  device: SyncDeviceContext,
  input: { epoch: number; fencingToken: string; finalUploadSequence: number; reason: string },
  now = new Date(),
) {
  const row = await readEpoch(db, device.tenantId, device.branchId, input.epoch);
  if (!row || row.device_id !== device.deviceId)
    throw new SyncProtocolError(409, "AUTHORITY_CHANGED", "This epoch is not yours");
  if ((await sha256Hex(input.fencingToken)) !== row.fencing_token_hash)
    throw new SyncProtocolError(403, "FENCING_TOKEN_INVALID", "Fencing token does not match");
  if (row.status !== "ACTIVE") return { released: false, status: row.status };
  if (device.ingestSequence < input.finalUploadSequence)
    throw new SyncProtocolError(409, "UPLOAD_PENDING", "Upload every command before handing over", {
      ingestSequence: device.ingestSequence,
    });
  const stamp = now.toISOString();
  const results = await db.batch([
    db
      .prepare(
        `UPDATE hybrid_authority_epochs SET status = 'RELEASED', closed_by = ?, closed_at = ?,
           close_reason = ?, undelivered_token = NULL, accept_through_sequence = ?
         WHERE tenant_id = ? AND branch_id = ? AND epoch = ? AND status = 'ACTIVE'`,
      )
      .bind(
        `sync-device:${device.deviceId}`,
        stamp,
        input.reason,
        input.finalUploadSequence,
        device.tenantId,
        device.branchId,
        input.epoch,
      ),
    db
      .prepare(
        `UPDATE hybrid_branch_authority SET mode = 'CLOUD', device_id = NULL, updated_by = ?, updated_at = ?
         WHERE tenant_id = ? AND branch_id = ? AND mode = 'LOCAL' AND device_id = ? AND epoch = ?`,
      )
      .bind(
        `sync-device:${device.deviceId}`,
        stamp,
        device.tenantId,
        device.branchId,
        device.deviceId,
        input.epoch,
      ),
    auditStatement(db, {
      tenantId: device.tenantId,
      branchId: device.branchId,
      actorId: `sync-device:${device.deviceId}`,
      deviceId: device.hardwareDeviceId,
      action: "HYBRID_AUTHORITY_RELEASED",
      entityId: device.deviceId,
      reason: input.reason,
      metadata: { epoch: input.epoch, finalUploadSequence: input.finalUploadSequence },
      stamp,
    }),
  ]);
  if (results[0]?.meta?.changes !== 1 || results[1]?.meta?.changes !== 1)
    throw new SyncProtocolError(409, "AUTHORITY_CHANGED", "Branch authority changed; reload");
  return { released: true, status: "RELEASED" as const };
}

/** Statements ending a revoked installation's authority, added to its revocation batch. */
export function authorityRevocationStatements(
  db: D1Database,
  input: { tenantId: string; deviceId: string; actorId: string; stamp: string; reason: string },
) {
  return [
    db
      .prepare(
        `UPDATE hybrid_authority_epochs SET status = 'REVOKED', closed_by = ?, closed_at = ?,
           close_reason = ?, undelivered_token = NULL,
           accept_through_sequence = (SELECT ingest_sequence FROM sync_devices
             WHERE tenant_id = ? AND id = ?)
         WHERE tenant_id = ? AND device_id = ? AND status = 'ACTIVE'`,
      )
      .bind(
        input.actorId,
        input.stamp,
        input.reason,
        input.tenantId,
        input.deviceId,
        input.tenantId,
        input.deviceId,
      ),
    db
      .prepare(
        `UPDATE hybrid_branch_authority SET mode = 'CLOUD', device_id = NULL, updated_by = ?, updated_at = ?
         WHERE tenant_id = ? AND device_id = ? AND mode = 'LOCAL'`,
      )
      .bind(input.actorId, input.stamp, input.tenantId, input.deviceId),
  ];
}

/**
 * Whether a command committed under `epoch` with `token` may be accepted at `uploadSequence`.
 * Returns the epoch for further checks, or the reason it is fenced.
 */
export async function commandAuthority(
  db: D1Database,
  device: SyncDeviceContext,
  input: { epoch: number; uploadSequence: number } & (
    | { fencingToken: string }
    /** A held command keeps only the token's hash (migration 0049), so a retry passes that. */
    | { fencingTokenHash: string }
  ),
): Promise<{ ok: true; epoch: EpochRow } | { ok: false; code: string }> {
  const row = await readEpoch(db, device.tenantId, device.branchId, input.epoch);
  if (!row) return { ok: false, code: "EPOCH_UNKNOWN" };
  if (row.device_id !== device.deviceId) return { ok: false, code: "EPOCH_OF_ANOTHER_DEVICE" };
  const tokenHash =
    "fencingTokenHash" in input ? input.fencingTokenHash : await sha256Hex(input.fencingToken);
  if (tokenHash !== row.fencing_token_hash) return { ok: false, code: "FENCING_TOKEN_MISMATCH" };
  if (row.status === "ACTIVE") return { ok: true, epoch: row };
  if (
    row.accept_through_sequence !== null &&
    input.uploadSequence <= Number(row.accept_through_sequence)
  )
    return { ok: true, epoch: row };
  return { ok: false, code: row.status === "REVOKED" ? "EPOCH_REVOKED" : "EPOCH_RELEASED" };
}
