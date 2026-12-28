import { z } from "zod";
import type { HybridCapability } from "@/hybrid/rollout-contract";

/**
 * Progressive deployment of the hybrid runtime, branch by branch
 * (docs/hybrid/phase-6/PROGRESSIVE_DEPLOYMENT.md).
 *
 * Every branch has a deployment stage. A branch with no record is at DEVELOPMENT, which allows
 * no hybrid capability that moves transaction authority, so every existing restaurant stays
 * cloud-only until someone deliberately moves its branch forward. Stages advance one at a time,
 * each only when the cloud's own evidence passes the stage's gate; the stages that hand a
 * branch's sales to a hub also need a named owner approval. Any stage can always go back to
 * DEVELOPMENT (the switch-off); moving below PILOT asks a hub holding the branch to hand it back.
 *
 * Stage names follow the approved rollout sequence:
 *   1 DEVELOPMENT  2 ISOLATED_TESTING  3 SHADOW  4 PILOT  5 RECONCILIATION
 *   6 MONITORED_ACTIVATION  7 EXPANSION  8 GENERAL_AVAILABILITY
 */
export const DEPLOYMENT_KEY = "hybrid.deployment.v1";
export const DEPLOYMENT_PROTOCOL_VERSION = 1;

export const deploymentStages = [
  "DEVELOPMENT",
  "ISOLATED_TESTING",
  "SHADOW",
  "PILOT",
  "RECONCILIATION",
  "MONITORED_ACTIVATION",
  "EXPANSION",
  "GENERAL_AVAILABILITY",
] as const;
export type DeploymentStage = (typeof deploymentStages)[number];

export const stageIndex = (stage: DeploymentStage) => deploymentStages.indexOf(stage);

/**
 * Capabilities that let a hub take a branch's transaction authority (offline sales, ingestion
 * of its commands, local day close). Everything else (companion, caching, printing, the read-only
 * cloud stream) never moves authority and is governed by the rollout policy alone.
 */
export const authorityCapabilities: ReadonlySet<HybridCapability> = new Set([
  "cloud-ingest",
  "offline-sales",
  "offline-inventory",
  "hybrid-eod",
  "extended-offline-erp",
]);

/** The first stage at which a hub may hold the branch's transaction authority. */
export const AUTHORITY_STAGE: DeploymentStage = "PILOT";

export function authorityAllowed(stage: DeploymentStage) {
  return stageIndex(stage) >= stageIndex(AUTHORITY_STAGE);
}

/** Stages whose entry hands sales to a hub, or widens that, and so need a named owner approval. */
const OWNER_APPROVED: ReadonlySet<DeploymentStage> = new Set([
  "PILOT",
  "MONITORED_ACTIVATION",
  "EXPANSION",
  "GENERAL_AVAILABILITY",
]);

const identifier = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value);

const ownerApproval = z
  .object({
    approvedBy: z.string().trim().min(2).max(200),
    statement: z.string().trim().min(8).max(500),
  })
  .strict();

const branchStageEntry = z
  .object({
    branchId: identifier,
    stage: z.enum(deploymentStages),
    changedAt: z.string().max(40),
    changedBy: identifier,
    reason: z.string().max(500),
    ownerApproval: ownerApproval.optional(),
  })
  .strict();

export const deploymentRecordSchema = z
  .object({
    protocolVersion: z.literal(DEPLOYMENT_PROTOCOL_VERSION),
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    branches: z.array(branchStageEntry).max(512),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.branches.map((entry) => entry.branchId)).size === value.branches.length,
    "Duplicate branch",
  );
export type DeploymentRecord = z.infer<typeof deploymentRecordSchema>;

export const deploymentUpdateSchema = z
  .object({
    expectedRevision: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER - 1),
    branchId: identifier,
    toStage: z.enum(deploymentStages),
    reason: z.string().trim().min(8).max(500),
    ownerApproval: ownerApproval.optional(),
  })
  .strict();
export type DeploymentUpdate = z.infer<typeof deploymentUpdateSchema>;

export const emptyDeployment = (): DeploymentRecord => ({
  protocolVersion: DEPLOYMENT_PROTOCOL_VERSION,
  revision: 0,
  branches: [],
});

export function branchStage(record: DeploymentRecord | null, branchId: string): DeploymentStage {
  return record?.branches.find((entry) => entry.branchId === branchId)?.stage ?? "DEVELOPMENT";
}

/** What the cloud can prove about a branch when someone asks to move it forward. */
export type DeploymentEvidence = {
  environment: string;
  /** An enrolled, unrevoked installation for the branch. */
  activeInstallation: boolean;
  /** Days with a reconciliation run, and how many of those balanced (latest run per day). */
  reconciledDays: number;
  balancedDays: number;
  /** Unresolved sync conflicts and unverified payment references for the branch. */
  openConflicts: number;
  pendingPaymentReferences: number;
  /** Other branches of this restaurant at MONITORED_ACTIVATION or later. */
  activatedBranches: number;
};

/** Policy thresholds for the gates; overridable per deployment, never per restaurant. */
export type GateThresholds = { reconciliationDays: number; activatedBranchesForGa: number };
export const defaultGateThresholds: GateThresholds = {
  reconciliationDays: 7,
  activatedBranchesForGa: 1,
};

export type GateResult = { allowed: boolean; blockers: string[] };

/** The stage after this one; a production branch goes straight from DEVELOPMENT to SHADOW. */
export function nextStage(from: DeploymentStage, environment: string) {
  return from === "DEVELOPMENT" && environment === "production"
    ? "SHADOW"
    : deploymentStages[stageIndex(from) + 1];
}

export function evaluateStageChange(input: {
  from: DeploymentStage;
  to: DeploymentStage;
  evidence: DeploymentEvidence;
  ownerApproval?: { approvedBy: string; statement: string } | undefined;
  thresholds?: GateThresholds;
}): GateResult {
  const { from, to, evidence } = input;
  const thresholds = input.thresholds ?? defaultGateThresholds;
  // Going back is always allowed: it is how a branch is switched off.
  if (stageIndex(to) <= stageIndex(from)) return { allowed: true, blockers: [] };
  const blockers: string[] = [];
  const next = nextStage(from, evidence.environment);
  if (to !== next && to !== "ISOLATED_TESTING")
    blockers.push(`Stages advance one at a time; the next stage after ${from} is ${next}`);
  if (OWNER_APPROVED.has(to) && !input.ownerApproval)
    blockers.push(`${to} hands sales to a branch hub and needs the owner's named approval`);
  const clean = () => {
    if (evidence.openConflicts > 0)
      blockers.push(`${evidence.openConflicts} synchronisation conflict(s) are still open`);
    if (evidence.pendingPaymentReferences > 0)
      blockers.push(`${evidence.pendingPaymentReferences} payment reference(s) are unverified`);
  };
  switch (to) {
    case "ISOLATED_TESTING":
      if (evidence.environment === "production")
        blockers.push("Isolated testing runs on staging; production branches start at SHADOW");
      break;
    case "SHADOW":
      if (!evidence.activeInstallation) blockers.push("The branch has no enrolled installation");
      break;
    case "PILOT":
      if (!evidence.activeInstallation) blockers.push("The branch has no enrolled installation");
      clean();
      break;
    case "RECONCILIATION":
      clean();
      if (evidence.reconciledDays < 1)
        blockers.push("No business day has been reconciled between the hub and the cloud yet");
      break;
    case "MONITORED_ACTIVATION":
    case "EXPANSION":
      clean();
      if (evidence.balancedDays < thresholds.reconciliationDays)
        blockers.push(
          `${evidence.balancedDays} of the required ${thresholds.reconciliationDays} reconciled days balanced`,
        );
      if (evidence.balancedDays < evidence.reconciledDays)
        blockers.push(
          `${evidence.reconciledDays - evidence.balancedDays} reconciled day(s) did not balance`,
        );
      break;
    case "GENERAL_AVAILABILITY":
      clean();
      if (evidence.activatedBranches < thresholds.activatedBranchesForGa)
        blockers.push("No other branch has completed monitored activation yet");
      break;
    case "DEVELOPMENT":
      break;
  }
  return { allowed: blockers.length === 0, blockers };
}

/** Authority-bearing rollout rules must stay within each branch's stage. */
export function rolloutRulesWithinStages(
  rules: ReadonlyArray<{ capability: HybridCapability; branchId?: string; enabled: boolean }>,
  record: DeploymentRecord | null,
  activeBranchIds: readonly string[],
): string[] {
  const problems: string[] = [];
  for (const rule of rules) {
    if (!rule.enabled || !authorityCapabilities.has(rule.capability)) continue;
    const branches = rule.branchId ? [rule.branchId] : activeBranchIds;
    for (const branchId of branches) {
      const stage = branchStage(record, branchId);
      if (!authorityAllowed(stage))
        problems.push(
          `${rule.capability} for branch ${branchId} needs deployment stage ${AUTHORITY_STAGE} (it is at ${stage})`,
        );
    }
  }
  return problems;
}
