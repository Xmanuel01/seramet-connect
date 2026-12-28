/**
 * Turns offline sales on and off for one branch (docs/hybrid/phase-6/OFFLINE_SALES_TRIAL.md).
 *
 * GET  /api/seramet/branches/offline-sales             where the branch stands
 * POST /api/seramet/branches/offline-sales  {action}   on | off
 *
 * Only a branch the owner approved (HYBRID_OFFLINE_SALES_BRANCHES) can be turned on. Turning on
 * moves the branch to the PILOT stage through its normal gates, requests the two capabilities for
 * that branch alone, and grants its connected PC the branch's sales; the branch keeps selling
 * online until that PC confirms. Turning off asks the PC to send everything and hand back.
 */
import {
  authenticateSerametRequest,
  SerametHttpError,
  type SerametEnv,
  type ServerActor,
} from "@/lib/seramet-auth";
import { authorityAllowed, branchStage, nextStage } from "@/hybrid/progressive-deployment";
import type { D1Database } from "@/server/database/d1";
import { permissions } from "@/platform/permissions";
import {
  branchAuthority,
  grantBranchAuthority,
  offlineSalesApproved,
  revokeBranchAuthority,
} from "@/server/hybrid-authority-store";
import { changeStageIn, readDeploymentRecord } from "@/server/hybrid-deployment-api";
import { allowBranchCapabilities, branchCapabilitiesOn } from "@/server/hybrid-rollout-api";
import { SyncProtocolError } from "@/server/hybrid-sync-store";

const path = "/api/seramet/branches/offline-sales";
const noStore = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const capabilities = ["cloud-ingest", "offline-sales"] as const;
/** The PC must be following the cloud now: an idle PC checks in every 5 minutes. */
const PC_SEEN_WITHIN_MS = 7 * 60_000;

export type OfflineSalesState = "OFF" | "STARTING" | "NOT_ACCEPTED" | "ON" | "STOPPING";

async function handoverAsked(db: D1Database, tenantId: string, deviceId: string, epoch: number) {
  const row = await db
    .prepare(
      `SELECT payload_json FROM hybrid_device_inbox
       WHERE tenant_id=? AND device_id=? AND kind='AUTHORITY_REVOKED' ORDER BY sequence DESC LIMIT 1`,
    )
    .bind(tenantId, deviceId)
    .first<{ payload_json: string }>();
  return row ? Number((JSON.parse(row.payload_json) as { epoch?: number }).epoch) === epoch : false;
}

async function describe(db: D1Database, env: SerametEnv, scope: ServerActor, branchId: string) {
  const authority = await branchAuthority(db, scope.tenantId, branchId);
  let state: OfflineSalesState = "OFF";
  if (authority.mode === "LOCAL")
    state =
      authority.deviceId &&
      (await handoverAsked(db, scope.tenantId, authority.deviceId, authority.epoch))
        ? "STOPPING"
        : "ON";
  else if (authority.pendingGrant)
    state = authority.pendingGrant.lapsed ? "NOT_ACCEPTED" : "STARTING";
  const held = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM hybrid_sync_conflicts WHERE tenant_id=? AND branch_id=? AND status='OPEN'",
    )
    .bind(scope.tenantId, branchId)
    .first<{ n: number }>();
  return {
    branchId,
    approved: offlineSalesApproved(env, { tenantId: scope.tenantId, branchId }),
    state,
    pcId: authority.deviceId ?? authority.pendingGrant?.deviceId ?? null,
    /** Sales the PC sent that Seramet is holding for a manager to look at. */
    heldForReview: Number(held?.n ?? 0),
  };
}

async function turnOn(db: D1Database, env: SerametEnv, actor: ServerActor, branchId: string) {
  if (!offlineSalesApproved(env, { tenantId: actor.tenantId, branchId }))
    throw new SerametHttpError(403, "Offline sales aren't approved for this branch yet.");
  if (!db.transaction) throw new SerametHttpError(503, "Transactional storage unavailable");
  const pcs =
    (
      await db
        .prepare(
          "SELECT id, last_seen_at FROM sync_devices WHERE tenant_id=? AND branch_id=? AND status='ACTIVE'",
        )
        .bind(actor.tenantId, branchId)
        .all<{ id: string; last_seen_at: string | null }>()
    ).results ?? [];
  if (!pcs.length) throw new SerametHttpError(409, "Connect the branch's main PC first.");
  if (pcs.length > 1)
    throw new SerametHttpError(
      409,
      "More than one PC is connected. Disconnect the ones you don't use, then try again.",
    );
  const pc = pcs[0]!;
  if (!pc.last_seen_at || Date.parse(pc.last_seen_at) < Date.now() - PC_SEEN_WITHIN_MS)
    throw new SerametHttpError(
      409,
      "The branch's PC hasn't been online in the last few minutes. Turn it on, wait a minute, then try again.",
    );
  const authority = await branchAuthority(db, actor.tenantId, branchId);
  if (authority.mode === "LOCAL" || (authority.pendingGrant && !authority.pendingGrant.lapsed))
    return;
  const reason = "Offline sales turned on for this branch";
  await db.transaction(async (tx) => {
    const { record } = await readDeploymentRecord(tx, actor.tenantId);
    let stage = branchStage(record, branchId);
    let revision = record?.revision ?? 0;
    while (!authorityAllowed(stage)) {
      const toStage = nextStage(stage, env.SERAMET_ENVIRONMENT ?? "development")!;
      const moved = await changeStageIn(tx, env, actor, actor.tenantId, {
        expectedRevision: revision,
        branchId,
        toStage,
        reason,
        ...(authorityAllowed(toStage)
          ? {
              ownerApproval: {
                approvedBy: "Seramet owner",
                statement: "Branch listed in HYBRID_OFFLINE_SALES_BRANCHES",
              },
            }
          : {}),
      });
      if (!moved.ok) throw new SerametHttpError(409, moved.gate.blockers.join(". "));
      stage = toStage;
      revision = moved.record.revision;
    }
    await allowBranchCapabilities(tx, actor, branchId, capabilities, reason);
  });
  await grantBranchAuthority(db, actor, {
    branchId,
    deviceId: pc.id,
    reason,
    expectedEpoch: authority.epoch,
    // A PC switched off by its own rule could never confirm, so it is refused here.
    ingestRequested: ({ hardwareDeviceId }) =>
      branchCapabilitiesOn(db, actor.tenantId, branchId, capabilities, hardwareDeviceId),
  });
}

async function turnOff(db: D1Database, actor: ServerActor, branchId: string, forced: boolean) {
  const authority = await branchAuthority(db, actor.tenantId, branchId);
  if (authority.mode !== "LOCAL" && !authority.pendingGrant) return;
  if (
    !forced &&
    authority.mode === "LOCAL" &&
    authority.deviceId &&
    (await handoverAsked(db, actor.tenantId, authority.deviceId, authority.epoch))
  )
    return;
  await revokeBranchAuthority(db, actor, {
    branchId,
    reason: forced
      ? "Offline sales stopped without the branch's PC"
      : "Offline sales turned off for this branch",
    expectedEpoch: authority.epoch,
    forced,
  });
}

export async function handleOfflineSalesApi(request: Request, env: SerametEnv) {
  if (new URL(request.url).pathname !== path) return null;
  if (!env.SERAMET_DB) throw new SerametHttpError(503, "Offline sales storage unavailable");
  const db = env.SERAMET_DB;
  const actor = await authenticateSerametRequest(request, env);
  if (
    actor.authLevel !== "FULL" ||
    actor.credentialChangeRequired ||
    !actor.permissions.includes(permissions.deviceActivate)
  )
    throw new SerametHttpError(403, "You don't have permission to change offline sales");
  const branchId = actor.branchId;
  if (!branchId || !actor.assignedBranchIds.includes(branchId))
    throw new SerametHttpError(403, "Choose one branch first");
  if (request.method === "POST") {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    // A POST without a clear action changes nothing.
    if (body?.["branchId"] !== branchId)
      throw new SerametHttpError(409, "The branch changed. Refresh and try again.");
    try {
      if (body["action"] === "on") await turnOn(db, env, actor, branchId);
      else if (body["action"] === "off")
        await turnOff(db, actor, branchId, body["forced"] === true);
      else throw new SerametHttpError(400, "Choose on or off");
    } catch (error) {
      if (error instanceof SyncProtocolError)
        throw new SerametHttpError(error.status, error.message);
      throw error;
    }
  } else if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
  return Response.json(
    { ok: true, ...(await describe(db, env, actor, branchId)) },
    { headers: noStore },
  );
}
