import { z } from "zod";

/** Protocol identifiers, not tenant-specific business configuration. */
export const HYBRID_POLICY_KEY = "hybrid.rollout.v1";
export const HYBRID_PROTOCOL_VERSION = 1;
export const isReservedHybridFlag = (key: string) => key.trim().toLowerCase().startsWith("hybrid.");

export const hybridCapabilities = [
  "companion",
  "local-cache",
  "local-compute",
  "local-printing",
  "local-kitchen-network",
  "offline-sales",
  "offline-inventory",
  "hybrid-eod",
  "extended-offline-erp",
  // Phase 2: cloud event stream and synchronisation API for an enrolled local installation.
  "cloud-sync",
  // Phase 4: the cloud accepts an installation's offline commands (ingestion, branch authority
  // leases, delegation, payment reference verification, reconciliation). Also needs the
  // platform switch HYBRID_INGEST_ENABLED in the Worker environment.
  "cloud-ingest",
] as const;
export type HybridCapability = (typeof hybridCapabilities)[number];

const identifier = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value);
const rule = z
  .object({
    capability: z.enum(hybridCapabilities),
    branchId: identifier.optional(),
    deviceId: identifier.optional(),
    enabled: z.boolean(),
  })
  .strict()
  .refine((value) => !value.deviceId || !!value.branchId, "Device rules require a branch");

// Bounds protect a privileged API from oversized configuration; they are not business defaults.
const rules = z
  .array(rule)
  .max(256)
  .superRefine((values, context) => {
    const seen = new Set<string>();
    for (const [index, value] of values.entries()) {
      const key = JSON.stringify([
        value.capability,
        value.branchId ?? null,
        value.deviceId ?? null,
      ]);
      if (seen.has(key)) {
        context.addIssue({ code: "custom", message: "Duplicate capability scope", path: [index] });
      }
      seen.add(key);
    }
  });

export const rolloutPolicySchema = z
  .object({
    protocolVersion: z.literal(HYBRID_PROTOCOL_VERSION),
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    rules,
  })
  .strict();

export const rolloutUpdateSchema = z
  .object({
    expectedRevision: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER - 1),
    enabled: z.boolean(),
    rules,
    reason: z.string().trim().min(8).max(500),
  })
  .strict();

export type RolloutPolicy = z.infer<typeof rolloutPolicySchema>;
export type RolloutUpdate = z.infer<typeof rolloutUpdateSchema>;
export type RolloutScope = { tenantId: string; branchId: string; deviceId?: string };

export type PersistedRollout = { tenantId: string; enabled: boolean; policy: RolloutPolicy };

export function emptyRollout(tenantId: string): PersistedRollout {
  return {
    tenantId,
    enabled: false,
    policy: { protocolVersion: HYBRID_PROTOCOL_VERSION, revision: 0, rules: [] },
  };
}

/** Default deny; an explicit denial at any matching scope overrides every allowance.
 * The master switch disables the tenant regardless of its individual rules.
 * Policy intent is NOT transaction authority or permission to run an unshipped adapter.
 */
export function requestedCapabilities(rollout: PersistedRollout, scope: RolloutScope) {
  return Object.fromEntries(
    hybridCapabilities.map((capability) => {
      const matching = rollout.policy.rules.filter(
        (entry) =>
          entry.capability === capability &&
          (!entry.branchId || entry.branchId === scope.branchId) &&
          (!entry.deviceId || entry.deviceId === scope.deviceId),
      );
      return [
        capability,
        rollout.tenantId === scope.tenantId &&
          rollout.enabled &&
          matching.some((entry) => entry.enabled) &&
          !matching.some((entry) => !entry.enabled),
      ];
    }),
  ) as Record<HybridCapability, boolean>;
}

/**
 * Capabilities whose server-side implementation is released. Phase 2 released the cloud side
 * of synchronisation (read-only event stream, enrollment, checkpoints); Phase 4 the cloud side of
 * ingestion, which a tenant still has to request per branch or device and the platform has to
 * switch on. Every local execution capability on the till stays unreleased here.
 */
export const releasedHybridCapabilities: readonly HybridCapability[] = [
  "cloud-sync",
  "cloud-ingest",
  // Tills sell through their branch hub (docs/hybrid/phase-6/POS_HUB_ROUTING.md). A tenant can
  // request it for a branch only at deployment stage PILOT or later (owner approval), and a till
  // still sells through the hub only while that hub holds the branch's authority lease. Being
  // effective here never grants execution by itself: it only lets the till look for its hub.
  "offline-sales",
];

/** No phase-one adapter is shipped. Later phases register their certified adapters
 * server-side; a rollout record or client claim alone must never grant execution.
 * Do not use this status endpoint to authorize financial writes.
 */
export function phaseOneStatus(rollout: PersistedRollout, scope: RolloutScope) {
  const requested = requestedCapabilities(rollout, scope);
  return {
    protocolVersion: HYBRID_PROTOCOL_VERSION,
    revision: rollout.policy.revision,
    scope,
    mode: "cloud" as const,
    capabilities: hybridCapabilities.map((capability) => ({
      capability,
      requested: requested[capability],
      effective: requested[capability] && releasedHybridCapabilities.includes(capability),
      reason: !requested[capability]
        ? "POLICY_DISABLED"
        : releasedHybridCapabilities.includes(capability)
          ? "ENABLED"
          : "IMPLEMENTATION_NOT_RELEASED",
    })),
  };
}
