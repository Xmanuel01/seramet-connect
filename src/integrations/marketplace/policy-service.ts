import { z } from "zod";
import { authorizeBranchRead, SerametHttpError, type ServerActor } from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import type { D1Database } from "@/server/database/d1";
import { marketplacePolicySchema } from "./policies";
import { parseMarketplaceConnectionConfig } from "./types";

const inputSchema = z
  .object({
    connectionId: z.string().min(1),
    revision: z.string().min(1),
    policy: marketplacePolicySchema,
    reason: z.string().trim().min(8).max(500),
  })
  .strict();

async function load(db: D1Database, actor: ServerActor, connectionId: string) {
  if (!actor.permissions.includes(permissions.settingsIntegrationManage))
    throw new SerametHttpError(403, "Integration settings permission is required");
  const row = await db
    .prepare(
      "SELECT branch_id,provider_id,payload_json FROM provider_connections WHERE tenant_id=? AND id=?",
    )
    .bind(actor.tenantId, connectionId)
    .first<{ branch_id: string; provider_id: string; payload_json: string }>();
  if (!row?.branch_id) throw new SerametHttpError(404, "Branch connection not found");
  authorizeBranchRead(actor, actor.tenantId, row.branch_id);
  const provider = getConfigurationRepository()
    .listProviders()
    .find((item) => item.id === row.provider_id);
  if (provider?.category !== "DELIVERY")
    throw new SerametHttpError(400, "A marketplace connection is required");
  const payload = z.record(z.string(), z.unknown()).parse(JSON.parse(row.payload_json));
  const configuration = z.record(z.string(), z.unknown()).parse(payload["configuration"] ?? {});
  return { row, payload, configuration, provider };
}

function policyOf(configuration: Record<string, unknown>, providerId: string, canReject: boolean) {
  const parsed = parseMarketplaceConnectionConfig(configuration);
  return marketplacePolicySchema.parse({
    unmappedItemPolicy:
      !canReject && parsed.unmappedItemPolicy === "AUTO_REJECT"
        ? "MANAGER_REVIEW"
        : parsed.unmappedItemPolicy,
    ...(providerId === "provider-delivery-uber-eats"
      ? { uberOrderApi: configuration["uberOrderApi"] ?? "DELIVERY" }
      : {}),
    defaultPrepMinutes: parsed.defaultPrepMinutes,
    maximumPrepMinutes: parsed.maximumPrepMinutes,
    slaWarningMinutes: parsed.slaWarningMinutes,
    defaultPauseDuration: parsed.defaultPauseDuration,
    defaultPauseDelayMinutes: parsed.defaultPauseDelayMinutes,
    defaultUnavailableDuration: parsed.defaultUnavailableDuration,
  });
}

async function revision(payload: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function readMarketplacePolicy(
  db: D1Database,
  actor: ServerActor,
  connectionId: string,
) {
  const { row, configuration, provider } = await load(db, actor, connectionId);
  const canReject = provider.capabilities.includes("REJECT_ORDER");
  return {
    policy: policyOf(configuration, row.provider_id, canReject),
    canReject,
    revision: await revision(row.payload_json),
  };
}

export async function saveMarketplacePolicy(db: D1Database, actor: ServerActor, input: unknown) {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success)
    throw new SerametHttpError(400, parsed.error.issues[0]?.message ?? "Invalid policy");
  const { connectionId, reason } = parsed.data;
  const { row, payload, configuration, provider } = await load(db, actor, connectionId);
  const canReject = provider.capabilities.includes("REJECT_ORDER");
  const before = policyOf(configuration, row.provider_id, canReject);
  const policy = marketplacePolicySchema.parse({ ...before, ...parsed.data.policy });
  if (policy.uberOrderApi && !before.uberOrderApi)
    throw new SerametHttpError(400, "Only Uber Eats stores have an Uber order API");
  if (!canReject && policy.unmappedItemPolicy === "AUTO_REJECT")
    throw new SerametHttpError(400, "This provider cannot reject unmapped orders automatically");
  if (
    policy.unmappedItemPolicy === "USE_EXTERNAL_DESCRIPTION" &&
    before.unmappedItemPolicy !== "USE_EXTERNAL_DESCRIPTION"
  )
    throw new SerametHttpError(400, "Choose manager review or map the menu before acceptance");
  // An identical retry is a no-op, including its audit record.
  if (JSON.stringify(before) === JSON.stringify(policy))
    return { policy, canReject, revision: await revision(row.payload_json) };
  if (parsed.data.revision !== (await revision(row.payload_json)))
    throw new SerametHttpError(409, "Store settings changed. Reload before saving.");
  const stamp = new Date().toISOString();
  const next = JSON.stringify({
    ...payload,
    configuration: { ...configuration, ...policy },
    marketplacePolicyRevision: crypto.randomUUID(),
  });
  // Compare-and-swap preserves concurrent menu/link edits. The audit is conditional on this
  // unique revision and shares the database batch transaction with the update.
  const results = await db.batch([
    db
      .prepare(
        "UPDATE provider_connections SET payload_json=?,updated_at=? WHERE tenant_id=? AND id=? AND branch_id=? AND payload_json=?",
      )
      .bind(next, stamp, actor.tenantId, connectionId, row.branch_id, row.payload_json),
    db
      .prepare(
        `INSERT INTO audit_events
      (tenant_id,id,branch_id,actor_id,device_id,action,entity_type,entity_id,reason,correlation_id,session_id,metadata_json,created_at)
      SELECT ?,?,?,?,?, 'MARKETPLACE_POLICY_UPDATED','PROVIDER_CONNECTION',?,?,?,?,?,?
      FROM provider_connections WHERE tenant_id=? AND id=? AND payload_json=?`,
      )
      .bind(
        actor.tenantId,
        crypto.randomUUID(),
        row.branch_id,
        actor.id,
        actor.deviceId ?? null,
        connectionId,
        reason,
        crypto.randomUUID(),
        actor.sessionId ?? null,
        JSON.stringify({ source: "SETTINGS", before, after: policy }),
        stamp,
        actor.tenantId,
        connectionId,
        next,
      ),
  ]);
  if (results[0]?.meta?.changes !== 1)
    throw new SerametHttpError(409, "Store settings changed. Reload before saving.");
  return { policy, canReject, revision: await revision(next) };
}
