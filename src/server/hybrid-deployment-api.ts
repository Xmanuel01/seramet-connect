import {
  authenticateSerametRequest,
  SerametHttpError,
  type SerametEnv,
  type ServerActor,
} from "@/lib/seramet-auth";
import {
  authorityAllowed,
  branchStage,
  defaultGateThresholds,
  DEPLOYMENT_KEY,
  DEPLOYMENT_PROTOCOL_VERSION,
  deploymentRecordSchema,
  deploymentUpdateSchema,
  emptyDeployment,
  evaluateStageChange,
  stageIndex,
  type DeploymentEvidence,
  type DeploymentRecord,
  type DeploymentUpdate,
  type GateThresholds,
} from "@/hybrid/progressive-deployment";
import type { D1Database } from "@/server/database/d1";
import { canManageHybridRollout } from "@/server/hybrid-rollout-api";
import { branchAuthority, revokeBranchAuthority } from "@/server/hybrid-authority-store";

/**
 * Branch deployment stages (docs/hybrid/phase-6/PROGRESSIVE_DEPLOYMENT.md).
 *
 * GET  /api/seramet/platform/hybrid/deployment?tenantId=T            stages and gate evidence
 * PUT  /api/seramet/platform/hybrid/deployment?tenantId=T            move one branch one stage
 *
 * Platform rollout administrators only, the same allowlist as the rollout policy. The stage is
 * stored in the restaurant's feature flags under `hybrid.deployment.v1` (no new table), changed
 * by compare-and-set on its revision, and every change is audited with its evidence.
 */
const adminPath = "/api/seramet/platform/hybrid/deployment";
const noStore = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export class DeploymentRecordError extends Error {}

/** The stored record, or null when none exists. A record that does not parse is an error. */
export async function readDeploymentRecord(
  db: D1Database,
  tenantId: string,
): Promise<{ record: DeploymentRecord | null; raw: string | null }> {
  const row = await db
    .prepare("SELECT configuration_json FROM feature_flags WHERE tenant_id=? AND key=?")
    .bind(tenantId, DEPLOYMENT_KEY)
    .first<{ configuration_json: string }>();
  if (!row) return { record: null, raw: null };
  try {
    return {
      record: deploymentRecordSchema.parse(JSON.parse(row.configuration_json)),
      raw: row.configuration_json,
    };
  } catch {
    throw new DeploymentRecordError("Hybrid deployment record is invalid");
  }
}

/** The branch's stage; an unreadable record counts as DEVELOPMENT (authority off). */
export async function readBranchStage(db: D1Database, tenantId: string, branchId: string) {
  try {
    return branchStage((await readDeploymentRecord(db, tenantId)).record, branchId);
  } catch (error) {
    if (error instanceof DeploymentRecordError) return "DEVELOPMENT" as const;
    throw error;
  }
}

async function count(db: D1Database, sql: string, ...values: unknown[]) {
  const row = await db
    .prepare(sql)
    .bind(...values)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function collectDeploymentEvidence(
  db: D1Database,
  env: Pick<SerametEnv, "SERAMET_ENVIRONMENT">,
  tenantId: string,
  branchId: string,
  record: DeploymentRecord | null,
): Promise<DeploymentEvidence> {
  // Latest reconciliation per business day for the branch.
  const days = await db
    .prepare(
      `SELECT r.business_date, r.status FROM hybrid_reconciliation_runs r
       WHERE r.tenant_id = ? AND r.branch_id = ? AND r.created_at = (
         SELECT MAX(x.created_at) FROM hybrid_reconciliation_runs x
         WHERE x.tenant_id = r.tenant_id AND x.branch_id = r.branch_id
           AND x.business_date = r.business_date)`,
    )
    .bind(tenantId, branchId)
    .all<{ business_date: string; status: string }>();
  const latest = days.results ?? [];
  return {
    environment: env.SERAMET_ENVIRONMENT ?? "development",
    activeInstallation:
      (await count(
        db,
        "SELECT COUNT(*) AS n FROM sync_devices WHERE tenant_id=? AND branch_id=? AND status='ACTIVE'",
        tenantId,
        branchId,
      )) > 0,
    reconciledDays: latest.length,
    balancedDays: latest.filter((day) => day.status === "BALANCED").length,
    openConflicts: await count(
      db,
      "SELECT COUNT(*) AS n FROM hybrid_sync_conflicts WHERE tenant_id=? AND branch_id=? AND status='OPEN'",
      tenantId,
      branchId,
    ),
    pendingPaymentReferences: await count(
      db,
      "SELECT COUNT(*) AS n FROM hybrid_payment_references WHERE tenant_id=? AND branch_id=? AND status='UNVERIFIED'",
      tenantId,
      branchId,
    ),
    activatedBranches: (record?.branches ?? []).filter(
      (entry) =>
        entry.branchId !== branchId &&
        stageIndex(entry.stage) >= stageIndex("MONITORED_ACTIVATION"),
    ).length,
  };
}

function thresholds(env: Record<string, unknown>): GateThresholds {
  const days = Number(env["HYBRID_GATE_RECONCILIATION_DAYS"]);
  return {
    ...defaultGateThresholds,
    ...(Number.isInteger(days) && days >= 1 && days <= 90 ? { reconciliationDays: days } : {}),
  };
}

/** One stage move inside the caller's transaction, with its gate, compare-and-set and audit. */
export async function changeStageIn(
  tx: D1Database,
  env: SerametEnv,
  actor: ServerActor,
  tenantId: string,
  input: DeploymentUpdate,
) {
  const tenant = await tx
    .prepare("SELECT id FROM tenants WHERE id=? AND active=1")
    .bind(tenantId)
    .first();
  if (!tenant) throw new SerametHttpError(404, "Active restaurant not found");
  const branch = await tx
    .prepare(
      "SELECT id FROM branches WHERE tenant_id=? AND id=? AND active=1 AND lifecycle_state='ACTIVE'",
    )
    .bind(tenantId, input.branchId)
    .first();
  if (!branch) throw new SerametHttpError(403, "Branch is not active in this restaurant");
  let stored: Awaited<ReturnType<typeof readDeploymentRecord>>;
  try {
    stored = await readDeploymentRecord(tx, tenantId);
  } catch {
    // An unreadable record may only be reset by moving a branch back to DEVELOPMENT.
    if (input.toStage !== "DEVELOPMENT")
      throw new SerametHttpError(503, "Deployment record is invalid; move branches back first");
    stored = { record: null, raw: null };
  }
  const current = stored.record ?? emptyDeployment();
  if (current.revision !== input.expectedRevision)
    throw new SerametHttpError(409, "Deployment revision changed; refresh and retry");
  const from = branchStage(stored.record, input.branchId);
  const evidence = await collectDeploymentEvidence(
    tx,
    env,
    tenantId,
    input.branchId,
    stored.record,
  );
  const gate = evaluateStageChange({
    from,
    to: input.toStage,
    evidence,
    ownerApproval: input.ownerApproval,
    thresholds: thresholds(env as unknown as Record<string, unknown>),
  });
  if (!gate.allowed)
    return { ok: false as const, status: 409, from, to: input.toStage, gate, evidence };
  const stamp = new Date().toISOString();
  const next: DeploymentRecord = {
    protocolVersion: DEPLOYMENT_PROTOCOL_VERSION,
    revision: current.revision + 1,
    branches: [
      ...current.branches.filter((entry) => entry.branchId !== input.branchId),
      {
        branchId: input.branchId,
        stage: input.toStage,
        changedAt: stamp,
        changedBy: actor.id,
        reason: input.reason,
        ...(input.ownerApproval ? { ownerApproval: input.ownerApproval } : {}),
      },
    ].sort((left, right) => (left.branchId < right.branchId ? -1 : 1)),
  };
  const json = JSON.stringify(next);
  const written =
    stored.raw === null
      ? await tx
          .prepare(
            `INSERT INTO feature_flags (tenant_id,key,enabled,configuration_json,updated_by,updated_at)
               VALUES (?,?,1,?,?,?)
               ON CONFLICT(tenant_id,key) DO UPDATE SET configuration_json=excluded.configuration_json,
                 updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
          )
          .bind(tenantId, DEPLOYMENT_KEY, json, actor.id, stamp)
          .run()
      : await tx
          .prepare(
            `UPDATE feature_flags SET configuration_json=?, updated_by=?, updated_at=?
               WHERE tenant_id=? AND key=? AND configuration_json=?`,
          )
          .bind(json, actor.id, stamp, tenantId, DEPLOYMENT_KEY, stored.raw)
          .run();
  if (!written.success || written.meta?.changes !== 1)
    throw new SerametHttpError(409, "Deployment revision changed; refresh and retry");
  const audit = await tx
    .prepare(
      `INSERT INTO audit_events (tenant_id,id,branch_id,actor_id,device_id,action,entity_type,entity_id,reason,correlation_id,session_id,metadata_json,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      tenantId,
      crypto.randomUUID(),
      input.branchId,
      actor.id,
      null,
      "HYBRID_DEPLOYMENT_STAGE_CHANGED",
      "FEATURE_FLAG",
      DEPLOYMENT_KEY,
      input.reason,
      crypto.randomUUID(),
      actor.sessionId ?? null,
      JSON.stringify({
        actorTenantId: actor.tenantId,
        from,
        to: input.toStage,
        evidence,
        ownerApproval: input.ownerApproval ?? null,
      }),
      stamp,
    )
    .run();
  if (!audit.success || audit.meta?.changes !== 1)
    throw new SerametHttpError(503, "Deployment audit could not be recorded");
  return { ok: true as const, status: 200, from, to: input.toStage, record: next, evidence };
}

async function changeStage(
  db: D1Database,
  env: SerametEnv,
  actor: ServerActor,
  tenantId: string,
  input: DeploymentUpdate,
) {
  if (!db.transaction) throw new SerametHttpError(503, "Transactional storage unavailable");
  return db.transaction((tx) => changeStageIn(tx, env, actor, tenantId, input));
}

export async function handleHybridDeploymentApi(
  request: Request,
  env: SerametEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== adminPath) return null;
  if (!env.SERAMET_DB) throw new SerametHttpError(503, "Hybrid configuration storage unavailable");
  const db = env.SERAMET_DB;
  const actor = await authenticateSerametRequest(request, env);
  if (!canManageHybridRollout(env, actor))
    throw new SerametHttpError(403, "Platform rollout administrator required");
  const tenantId = url.searchParams.get("tenantId");
  if (!tenantId || tenantId.length > 200 || url.searchParams.getAll("tenantId").length !== 1)
    throw new SerametHttpError(400, "Exactly one target restaurant is required");
  if (request.method === "GET") {
    let stored: Awaited<ReturnType<typeof readDeploymentRecord>>;
    try {
      stored = await readDeploymentRecord(db, tenantId);
    } catch {
      return Response.json(
        { ok: false, code: "DEPLOYMENT_RECORD_INVALID", message: "Deployment record is invalid" },
        { status: 503, headers: noStore },
      );
    }
    const branches = await db
      .prepare(
        "SELECT id, name FROM branches WHERE tenant_id=? AND active=1 AND lifecycle_state='ACTIVE' ORDER BY id",
      )
      .bind(tenantId)
      .all<{ id: string; name: string }>();
    const rows = [];
    for (const branch of branches.results ?? [])
      rows.push({
        branchId: branch.id,
        name: branch.name,
        stage: branchStage(stored.record, branch.id),
        evidence: await collectDeploymentEvidence(db, env, tenantId, branch.id, stored.record),
      });
    return Response.json(
      { ok: true, revision: stored.record?.revision ?? 0, branches: rows },
      { headers: noStore },
    );
  }
  if (request.method !== "PUT") throw new SerametHttpError(405, "Method not allowed");
  let input: DeploymentUpdate;
  try {
    input = deploymentUpdateSchema.parse(await request.json());
  } catch {
    throw new SerametHttpError(400, "Invalid deployment change");
  }
  const result = await changeStage(db, env, actor, tenantId, input);
  const handoverRequested =
    result.ok && !authorityAllowed(input.toStage)
      ? await requestHandoverAfterDemotion(db, actor, tenantId, input)
      : false;
  return Response.json(result.ok ? { ...result, handoverRequested } : result, {
    status: result.status,
    headers: noStore,
  });
}

/**
 * Moving a branch below the authority stage is the switch-off, so a hub that holds the branch's
 * sales is asked to hand them back (it uploads what it holds, then releases). Authority is only
 * checked when it is granted, so without this the hub would keep selling after the switch-off.
 */
async function requestHandoverAfterDemotion(
  db: D1Database,
  actor: ServerActor,
  tenantId: string,
  input: DeploymentUpdate,
) {
  const current = await branchAuthority(db, tenantId, input.branchId);
  // A grant still waiting for its hub's confirmation is cancelled the same way.
  if (current.mode !== "LOCAL" && !current.pendingGrant) return false;
  try {
    await revokeBranchAuthority(
      db,
      // The platform administrator acts on this restaurant's branch.
      { ...actor, tenantId },
      {
        branchId: input.branchId,
        reason: `Deployment stage moved back to ${input.toStage}: ${input.reason}`.slice(0, 300),
        expectedEpoch: current.epoch,
        forced: false,
      },
    );
    return true;
  } catch (error) {
    // Authority changed meanwhile (already handed back or revoked): nothing left to ask for.
    if ((error as { code?: string }).code === "AUTHORITY_CHANGED") return false;
    throw error;
  }
}
