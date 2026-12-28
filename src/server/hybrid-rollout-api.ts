import {
  authenticateSerametRequest,
  SerametHttpError,
  type SerametEnv,
  type ServerActor,
} from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import type { D1Database } from "@/server/database/d1";
import { rolloutRulesWithinStages, type DeploymentRecord } from "@/hybrid/progressive-deployment";
import { readDeploymentRecord } from "@/server/hybrid-deployment-api";
import { readBoundedText } from "@/server/bounded-body";
import {
  emptyRollout,
  HYBRID_POLICY_KEY,
  HYBRID_PROTOCOL_VERSION,
  phaseOneStatus,
  requestedCapabilities,
  rolloutPolicySchema,
  rolloutUpdateSchema,
  type HybridCapability,
  type PersistedRollout,
  type RolloutUpdate,
} from "@/hybrid/rollout-contract";

const statusPath = "/api/seramet/hybrid/status";
const adminPath = "/api/seramet/platform/hybrid/rollout";
const noStore = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const payloadLimit = 128 * 1024;

export function canManageHybridRollout(
  env: Pick<SerametEnv, "SERAMET_PLATFORM_ADMINS">,
  actor: ServerActor,
) {
  return (
    actor.authLevel === "FULL" &&
    !actor.credentialChangeRequired &&
    actor.permissions.includes(permissions.platformTenantsProvision) &&
    (env.SERAMET_PLATFORM_ADMINS ?? "")
      .split(",")
      .map((value) => value.trim())
      .includes(`${actor.tenantId}:${actor.id}`)
  );
}

async function assertActiveTenant(db: D1Database, tenantId: string) {
  const found = await db
    .prepare("SELECT id FROM tenants WHERE id=? AND active=1")
    .bind(tenantId)
    .first();
  if (!found) throw new SerametHttpError(404, "Active restaurant not found");
}

async function assertActiveBranch(db: D1Database, tenantId: string, branchId: string) {
  const found = await db
    .prepare(
      "SELECT id FROM branches WHERE tenant_id=? AND id=? AND active=1 AND lifecycle_state='ACTIVE'",
    )
    .bind(tenantId, branchId)
    .first();
  if (!found) throw new SerametHttpError(403, "Branch is not active in this restaurant");
}

async function assertTrustedDevice(
  db: D1Database,
  tenantId: string,
  branchId: string,
  deviceId: string,
) {
  const found = await db
    .prepare(
      `SELECT id FROM hardware_devices WHERE tenant_id=? AND branch_id=? AND id=?
      AND trust_status='ACTIVE' AND lifecycle_state='ACTIVE' AND revoked_at IS NULL`,
    )
    .bind(tenantId, branchId, deviceId)
    .first();
  if (!found) throw new SerametHttpError(403, "Device is not active in this branch");
}

type RolloutRecord =
  | {
      corrupt: false;
      rollout: PersistedRollout;
      rawPolicy: string | null;
      rawEnabled: number | null;
    }
  | { corrupt: true; rawPolicy: string; rawEnabled: number; recoveredRevision: number };

async function readRolloutRecord(db: D1Database, tenantId: string): Promise<RolloutRecord> {
  const row = await db
    .prepare("SELECT enabled,configuration_json FROM feature_flags WHERE tenant_id=? AND key=?")
    .bind(tenantId, HYBRID_POLICY_KEY)
    .first<{ enabled: number; configuration_json: string }>();
  if (!row)
    return { corrupt: false, rollout: emptyRollout(tenantId), rawPolicy: null, rawEnabled: null };
  try {
    if (row.enabled !== 0 && row.enabled !== 1) throw new Error("Invalid flag state");
    const policy = rolloutPolicySchema.parse(JSON.parse(row.configuration_json));
    if (policy.revision === 0) throw new Error("Invalid persisted revision");
    return {
      corrupt: false,
      rollout: { tenantId, enabled: row.enabled === 1, policy },
      rawPolicy: row.configuration_json,
      rawEnabled: row.enabled,
    };
  } catch {
    return {
      corrupt: true,
      rawPolicy: row.configuration_json,
      rawEnabled: row.enabled,
      recoveredRevision: recoverRevision(row.configuration_json),
    };
  }
}

/** Best-effort revision from an unreadable record, so a reset never moves the revision backwards. */
function recoverRevision(raw: string) {
  try {
    const revision = (JSON.parse(raw) as { revision?: unknown } | null)?.revision;
    return typeof revision === "number" &&
      Number.isSafeInteger(revision) &&
      revision >= 0 &&
      revision < Number.MAX_SAFE_INTEGER - 1
      ? revision
      : 0;
  } catch {
    return 0;
  }
}

async function readValidRolloutRecord(db: D1Database, tenantId: string) {
  const record = await readRolloutRecord(db, tenantId);
  // Do not accept corrupted or future policy formats or display a false successful status.
  if (record.corrupt)
    throw new SerametHttpError(
      503,
      "Hybrid rollout configuration is invalid; activation unavailable",
    );
  return record;
}

async function readHybridRollout(db: D1Database, tenantId: string) {
  return (await readValidRolloutRecord(db, tenantId)).rollout;
}

async function writeHybridRollout(
  db: D1Database,
  actor: ServerActor,
  tenantId: string,
  input: RolloutUpdate,
): Promise<PersistedRollout> {
  // Require the transaction-capable production adapter; no best-effort partial audit.
  if (!db.transaction) throw new SerametHttpError(503, "Transactional rollout storage unavailable");
  return db.transaction((tx) => applyHybridRollout(tx, actor, tenantId, input));
}

/** Whether every capability is requested for a branch; an unreadable record requests none. */
export async function branchCapabilitiesOn(
  db: D1Database,
  tenantId: string,
  branchId: string,
  capabilities: readonly HybridCapability[],
  deviceId?: string,
) {
  const record = await readRolloutRecord(db, tenantId);
  if (record.corrupt) return false;
  const requested = requestedCapabilities(record.rollout, {
    tenantId,
    branchId,
    ...(deviceId ? { deviceId } : {}),
  });
  return capabilities.every((capability) => requested[capability]);
}

/** Whether a branch may connect a PC that follows the cloud. */
export async function branchSyncState(db: D1Database, tenantId: string, branchId: string) {
  const record = await readRolloutRecord(db, tenantId);
  return (
    !record.corrupt && requestedCapabilities(record.rollout, { tenantId, branchId })["cloud-sync"]
  );
}

/**
 * Branch activation: adds the copy-only capability for one branch, inside the caller's
 * transaction. A platform switch-off, for the restaurant or the branch, always wins.
 */
export async function allowBranchSync(tx: D1Database, actor: ServerActor, branchId: string) {
  await allowBranchCapabilities(
    tx,
    actor,
    branchId,
    ["cloud-sync"],
    "Branch activated with the emailed code",
  );
}

/** Adds capabilities for one branch inside the caller's transaction; a switch-off always wins. */
export async function allowBranchCapabilities(
  tx: D1Database,
  actor: ServerActor,
  branchId: string,
  capabilities: readonly HybridCapability[],
  reason: string,
) {
  const record = await readValidRolloutRecord(tx, actor.tenantId);
  const { rollout } = record;
  const scope = { tenantId: actor.tenantId, branchId };
  const requested = requestedCapabilities(rollout, scope);
  const missing = capabilities.filter((capability) => !requested[capability]);
  if (!missing.length) return;
  const denied = rollout.policy.rules.some(
    (rule) =>
      missing.includes(rule.capability) &&
      !rule.enabled &&
      !rule.deviceId &&
      (!rule.branchId || rule.branchId === branchId),
  );
  if (denied || (record.rawPolicy !== null && !rollout.enabled))
    throw new SerametHttpError(
      409,
      "Seramet has paused this for your restaurant. Contact support.",
    );
  await applyHybridRollout(tx, actor, actor.tenantId, {
    expectedRevision: rollout.policy.revision,
    enabled: true,
    rules: [
      ...rollout.policy.rules,
      ...missing.map((capability) => ({ capability, branchId, enabled: true })),
    ],
    reason,
  });
}

async function applyHybridRollout(
  tx: D1Database,
  actor: ServerActor,
  tenantId: string,
  input: RolloutUpdate,
): Promise<PersistedRollout> {
  await assertActiveTenant(tx, tenantId);
  const record = await readRolloutRecord(tx, tenantId);
  // An unreadable record can only be replaced by the disabled reset (enabled:false, rules:[]),
  // so the emergency switch-off always works without a manual database edit. It is guarded
  // by compare-and-set on the stored raw values instead of the unreadable revision.
  if (record.corrupt && (input.enabled || input.rules.length))
    throw new SerametHttpError(
      503,
      "Hybrid rollout configuration is invalid; reset it with enabled:false and no rules",
    );
  if (!record.corrupt && record.rollout.policy.revision !== input.expectedRevision) {
    throw new SerametHttpError(409, "Rollout revision changed; refresh and retry");
  }
  // Validate all target scopes. A disabled master switch can always clear stale rules.
  const branches = new Set(
    input.rules.filter((value) => value.branchId).map((value) => value.branchId!),
  );
  for (const branch of branches) await assertActiveBranch(tx, tenantId, branch);
  const devices = new Map<string, { branchId: string; deviceId: string }>();
  for (const entry of input.rules) {
    if (entry.branchId && entry.deviceId) {
      devices.set(JSON.stringify([entry.branchId, entry.deviceId]), {
        branchId: entry.branchId,
        deviceId: entry.deviceId,
      });
    }
  }
  for (const device of devices.values())
    await assertTrustedDevice(tx, tenantId, device.branchId, device.deviceId);
  // Phase 6: capabilities that move transaction authority stay within each branch's
  // deployment stage (docs/hybrid/phase-6/PROGRESSIVE_DEPLOYMENT.md). Switching off is free.
  if (input.enabled) {
    const active = await tx
      .prepare(
        "SELECT id FROM branches WHERE tenant_id=? AND active=1 AND lifecycle_state='ACTIVE'",
      )
      .bind(tenantId)
      .all<{ id: string }>();
    let deployment: DeploymentRecord | null = null;
    try {
      deployment = (await readDeploymentRecord(tx, tenantId)).record;
    } catch {
      deployment = null;
    }
    const problems = rolloutRulesWithinStages(
      input.rules,
      deployment,
      (active.results ?? []).map((row) => row.id),
    );
    if (problems.length) throw new SerametHttpError(409, problems.join("; "));
  }
  const next: PersistedRollout = {
    tenantId,
    enabled: input.enabled,
    policy: {
      protocolVersion: HYBRID_PROTOCOL_VERSION,
      revision: record.corrupt
        ? Math.max(record.recoveredRevision, input.expectedRevision) + 1
        : input.expectedRevision + 1,
      rules: input.rules,
    },
  };
  const timestamp = new Date().toISOString();
  const result =
    record.rawPolicy === null
      ? await tx
          .prepare(
            `INSERT INTO feature_flags (tenant_id,key,enabled,configuration_json,updated_by,updated_at)
           VALUES (?,?,?,?,?,?) ON CONFLICT(tenant_id,key) DO NOTHING`,
          )
          .bind(
            tenantId,
            HYBRID_POLICY_KEY,
            Number(input.enabled),
            JSON.stringify(next.policy),
            actor.id,
            timestamp,
          )
          .run()
      : await tx
          .prepare(
            `UPDATE feature_flags SET enabled=?,configuration_json=?,updated_by=?,updated_at=?
           WHERE tenant_id=? AND key=? AND configuration_json=? AND enabled=?`,
          )
          .bind(
            Number(input.enabled),
            JSON.stringify(next.policy),
            actor.id,
            timestamp,
            tenantId,
            HYBRID_POLICY_KEY,
            record.rawPolicy,
            record.rawEnabled,
          )
          .run();
  if (!result.success || result.meta?.changes !== 1)
    throw new SerametHttpError(409, "Rollout revision changed; refresh and retry");
  const audit = await tx
    .prepare(
      `INSERT INTO audit_events (tenant_id,id,branch_id,actor_id,device_id,action,entity_type,entity_id,reason,correlation_id,session_id,metadata_json,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      tenantId,
      crypto.randomUUID(),
      null,
      actor.id,
      null,
      record.corrupt ? "HYBRID_ROLLOUT_RESET" : "HYBRID_ROLLOUT_CHANGED",
      "FEATURE_FLAG",
      HYBRID_POLICY_KEY,
      input.reason,
      crypto.randomUUID(),
      actor.sessionId ?? null,
      JSON.stringify({
        actorTenantId: actor.tenantId,
        previous: record.corrupt
          ? {
              corrupt: true,
              enabled: record.rawEnabled,
              rawPolicy: record.rawPolicy.slice(0, 4096),
            }
          : record.rollout,
        next,
      }),
      timestamp,
    )
    .run();
  if (!audit.success || audit.meta?.changes !== 1)
    throw new SerametHttpError(503, "Rollout audit could not be recorded");
  return next;
}

async function readUpdate(request: Request): Promise<RolloutUpdate> {
  const text = await readBoundedText(request, payloadLimit);
  if (text === null) throw new SerametHttpError(413, "Rollout payload too large");
  try {
    return rolloutUpdateSchema.parse(JSON.parse(text));
  } catch {
    throw new SerametHttpError(400, "Invalid rollout configuration");
  }
}

export async function handleHybridRolloutApi(
  request: Request,
  env: SerametEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== statusPath && url.pathname !== adminPath) return null;
  if (!env.SERAMET_DB) throw new SerametHttpError(503, "Hybrid configuration storage unavailable");
  const db = env.SERAMET_DB;
  const actor = await authenticateSerametRequest(request, env);

  if (url.pathname === statusPath) {
    if (request.method !== "GET") throw new SerametHttpError(405, "Method not allowed");
    if (url.searchParams.size) throw new SerametHttpError(400, "Use authenticated branch context");
    // Only authenticated active branch/device identity is used. No client-selected scope.
    if (!actor.branchId || !actor.assignedBranchIds.includes(actor.branchId))
      throw new SerametHttpError(403, "Assigned branch required");
    await assertActiveTenant(db, actor.tenantId);
    await assertActiveBranch(db, actor.tenantId, actor.branchId);
    if (actor.deviceId)
      await assertTrustedDevice(db, actor.tenantId, actor.branchId, actor.deviceId);
    const rollout = await readHybridRollout(db, actor.tenantId);
    return Response.json(
      phaseOneStatus(rollout, {
        tenantId: actor.tenantId,
        branchId: actor.branchId,
        ...(actor.deviceId ? { deviceId: actor.deviceId } : {}),
      }),
      { headers: noStore },
    );
  }

  if (!canManageHybridRollout(env, actor))
    throw new SerametHttpError(403, "Platform rollout administrator required");
  if (request.method !== "GET" && request.method !== "PUT")
    throw new SerametHttpError(405, "Method not allowed");
  const tenantId = url.searchParams.get("tenantId");
  if (
    !tenantId ||
    tenantId.length > 200 ||
    tenantId.trim() !== tenantId ||
    url.searchParams.size !== 1 ||
    url.searchParams.getAll("tenantId").length !== 1
  )
    throw new SerametHttpError(400, "Exactly one target restaurant is required");
  if (request.method === "GET") {
    await assertActiveTenant(db, tenantId);
    return Response.json(await readHybridRollout(db, tenantId), { headers: noStore });
  }
  return Response.json(await writeHybridRollout(db, actor, tenantId, await readUpdate(request)), {
    headers: noStore,
  });
}
