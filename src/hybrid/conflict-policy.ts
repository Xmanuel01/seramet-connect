import { ownershipOf } from "@/hybrid/data-ownership";

/**
 * Conflict classification (docs/hybrid/phase-4/CONFLICT_RESOLUTION_POLICY.md).
 *
 * A conflict is anything that stops a command the till committed from being accepted by the
 * cloud as it is. None of them is resolved by overwriting: a financially significant command
 * is never dropped and never "won" by either side automatically. It is kept with its payload,
 * the commands that depend on it wait with it, and an authorised person decides: correct the
 * cause and retry (the original command, under its original key, so it can still only count
 * once), or dismiss it with a reason and post a compensating correction through the normal
 * workflow. Every decision is audited.
 */
export const conflictTypes = [
  /** The replay produced different money, stock or status than the till recorded. */
  "BUSINESS_DIVERGENCE",
  /** The shared rules refused the command in the cloud (invalid state transition, validation). */
  "BUSINESS_RULE_REJECTED",
  /** The command falls in a business day or financial period the cloud has closed. */
  "CLOSED_PERIOD",
  /** The person is no longer active, assigned to the branch, or permitted the action. */
  "PERMISSION_REVOKED",
  /** The command was committed under an authority epoch the cloud has since fenced. */
  "AUTHORITY_FENCED",
  /** The command names a record another writer owns or changed concurrently. */
  "RECORD_OWNERSHIP",
  /** The till's clock was implausible for the command (ahead of the cloud or before its lease). */
  "CLOCK_SKEW",
  /** The command depends on a record created by a command that is itself held for review. */
  "DEPENDENCY_BLOCKED",
  /** A payment reference was recorded twice, or does not match the provider's record. */
  "PAYMENT_REFERENCE",
] as const;
export type ConflictType = (typeof conflictTypes)[number];

export const conflictSeverities = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;
export type ConflictSeverity = (typeof conflictSeverities)[number];

export const conflictDomains = [
  "ORDERS",
  "PAYMENTS",
  "INVENTORY",
  "FINANCE",
  "KITCHEN",
  "DELIVERY",
  "AUTHORITY",
  "CONFIGURATION",
] as const;
export type ConflictDomain = (typeof conflictDomains)[number];

export type ConflictClassification = {
  type: ConflictType;
  severity: ConflictSeverity;
  domain: ConflictDomain;
  /** AUTOMATIC: resolves without a person (retry when the cause clears). MANUAL: review. */
  resolution: "AUTOMATIC" | "MANUAL";
  /** What the reviewer is offered. */
  allowed: ReadonlyArray<"RETRY" | "DISMISS">;
};

const workflowDomain: Record<string, ConflictDomain> = {
  order: "ORDERS",
  kitchen: "KITCHEN",
  billing: "FINANCE",
  payment: "PAYMENTS",
  drawer: "PAYMENTS",
  refund: "PAYMENTS",
  inventory: "INVENTORY",
  delivery: "DELIVERY",
};

export function domainOfWorkflow(workflow: string | undefined): ConflictDomain {
  return (workflow && workflowDomain[workflow]) || "ORDERS";
}

export function domainOfEntity(entityType: string): ConflictDomain {
  const module = ownershipOf(entityType)?.module ?? "";
  if (/payment/i.test(module) && !/finance/i.test(module)) return "PAYMENTS";
  if (/finance/i.test(module)) return "FINANCE";
  if (/inventory/i.test(module)) return "INVENTORY";
  if (/kitchen/i.test(module)) return "KITCHEN";
  if (/delivery/i.test(module)) return "DELIVERY";
  return "ORDERS";
}

const financialDomains: ReadonlySet<ConflictDomain> = new Set(["PAYMENTS", "FINANCE"]);

export function classifyConflict(input: {
  type: ConflictType;
  domain: ConflictDomain;
}): ConflictClassification {
  const financial = financialDomains.has(input.domain);
  switch (input.type) {
    case "BUSINESS_DIVERGENCE":
      return {
        ...input,
        severity: financial ? "CRITICAL" : "HIGH",
        resolution: "MANUAL",
        allowed: ["RETRY", "DISMISS"],
      };
    case "AUTHORITY_FENCED":
      return {
        ...input,
        severity: "CRITICAL",
        resolution: "MANUAL",
        allowed: ["RETRY", "DISMISS"],
      };
    case "CLOSED_PERIOD":
    case "PERMISSION_REVOKED":
    case "CLOCK_SKEW":
    case "PAYMENT_REFERENCE":
      return { ...input, severity: "HIGH", resolution: "MANUAL", allowed: ["RETRY", "DISMISS"] };
    case "BUSINESS_RULE_REJECTED":
    case "RECORD_OWNERSHIP":
      return {
        ...input,
        severity: financial ? "HIGH" : "MEDIUM",
        resolution: "MANUAL",
        allowed: ["RETRY", "DISMISS"],
      };
    case "DEPENDENCY_BLOCKED":
      // Released by retrying (or dismissing) the command it waits for; never decided alone.
      return { ...input, severity: "MEDIUM", resolution: "AUTOMATIC", allowed: ["RETRY"] };
  }
}

/**
 * Maps a refusal from the shared rules or the database during replay to a conflict type.
 * Anything unrecognised is a business-rule rejection: conservative, never discarded.
 */
export function conflictTypeForReplayError(error: { code?: string; message?: string }) {
  const code = error.code ?? "";
  const message = error.message ?? "";
  if (
    /PERIOD_CLOSED|DAY_CLOSED|BUSINESS_DATE_CLOSED/.test(code) ||
    /PERIOD_CLOSED|closed business (period|day)|day is closed|period is closed/i.test(message)
  )
    return "CLOSED_PERIOD" as const;
  if (code === "PERMISSION_DENIED" || code === "FORBIDDEN" || /permission/i.test(message))
    return "PERMISSION_REVOKED" as const;
  if (code === "TENANT_SCOPE_VIOLATION") return "RECORD_OWNERSHIP" as const;
  if (code === "HYBRID_WRITER_FENCED") return "RECORD_OWNERSHIP" as const;
  return "BUSINESS_RULE_REJECTED" as const;
}
