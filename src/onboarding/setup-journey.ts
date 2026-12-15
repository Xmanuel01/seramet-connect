import type { SetupSection, SetupStage, SetupStageStatus } from "@/onboarding/types";

/**
 * The ten steps an owner walks through to get a restaurant running, in plain words. Each step
 * gathers one or more of Setup Centre's sections; their progress is combined so the owner sees
 * one status per step instead of eighteen technical ones.
 */
export const setupJourney = [
  { key: "business", label: "Your business", sections: ["BUSINESS_PROFILE"] },
  { key: "branches", label: "Branches and hours", sections: ["BRANCHES"] },
  { key: "team", label: "Your team", sections: ["USERS_ROLES"] },
  { key: "menu", label: "Menu", sections: ["MENU", "RECIPES_UOM"] },
  {
    key: "stock",
    label: "Stock and suppliers",
    sections: ["INVENTORY", "SUPPLIERS", "OPENING_STOCK"],
  },
  { key: "taxes", label: "Taxes and accounts", sections: ["TAX_SERVICE", "ACCOUNTING"] },
  { key: "payments", label: "Payments", sections: ["PAYMENTS"] },
  { key: "delivery", label: "Delivery apps", sections: ["DELIVERY_INTEGRATIONS"] },
  {
    key: "kitchen",
    label: "Kitchen and printing",
    sections: ["KITCHEN_STATIONS", "PRINTERS_DEVICES", "DOCUMENTS"],
  },
  { key: "launch", label: "Test and go live", sections: ["TESTING", "READINESS", "GO_LIVE"] },
] as const satisfies readonly {
  key: string;
  label: string;
  sections: readonly SetupSection[];
}[];

export type SetupJourneyStep = (typeof setupJourney)[number];
export type JourneyStepState = "DONE" | "BLOCKED" | "IN_PROGRESS" | "NOT_STARTED";

/** Plain names for each Setup Centre section, used where a step holds more than one. */
export const setupSectionNames: Record<SetupSection, string> = {
  BUSINESS_PROFILE: "Business details",
  BRANCHES: "Branches",
  USERS_ROLES: "Team and roles",
  MENU: "Menu items",
  INVENTORY: "Stock items",
  RECIPES_UOM: "Recipes and units",
  SUPPLIERS: "Suppliers",
  ACCOUNTING: "Accounts",
  TAX_SERVICE: "Tax and service charge",
  PAYMENTS: "Payment methods",
  DELIVERY_INTEGRATIONS: "Delivery apps",
  KITCHEN_STATIONS: "Kitchen stations",
  PRINTERS_DEVICES: "Printers and devices",
  DOCUMENTS: "Receipts and documents",
  OPENING_STOCK: "Opening stock",
  TESTING: "Test runs",
  READINESS: "Final checks",
  GO_LIVE: "Go live",
};

/** The journey step that holds a section. */
export function journeyStepFor(section: SetupSection): SetupJourneyStep {
  return (
    setupJourney.find((step) => (step.sections as readonly SetupSection[]).includes(section)) ??
    setupJourney[0]
  );
}

const done: SetupStageStatus[] = ["COMPLETE", "READY"];

/** One status for a step from its sections' stages. Sections with no stage are ignored. */
export function journeyStepState(
  step: SetupJourneyStep,
  stages: readonly SetupStage[],
): { state: JourneyStepState; blockers: number; warnings: number } {
  const own = stages.filter((stage) =>
    (step.sections as readonly SetupSection[]).includes(stage.section),
  );
  const blockers = own.reduce((sum, stage) => sum + stage.blockers, 0);
  const warnings = own.reduce((sum, stage) => sum + stage.warnings, 0);
  if (!own.length) return { state: "NOT_STARTED", blockers, warnings };
  if (own.every((stage) => done.includes(stage.status)))
    return { state: "DONE", blockers, warnings };
  if (own.some((stage) => stage.status === "BLOCKED"))
    return { state: "BLOCKED", blockers, warnings };
  if (own.every((stage) => stage.status === "NOT_STARTED"))
    return { state: "NOT_STARTED", blockers, warnings };
  return { state: "IN_PROGRESS", blockers, warnings };
}

/** Every step with its state, the number done, and the first step still to do. */
export function setupJourneyProgress(stages: readonly SetupStage[]) {
  const steps = setupJourney.map((step) => ({ ...step, ...journeyStepState(step, stages) }));
  const next = steps.find((step) => step.state !== "DONE");
  return { steps, done: steps.filter((step) => step.state === "DONE").length, next };
}
