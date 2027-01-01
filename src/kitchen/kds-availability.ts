import type { KitchenOperatingMode } from "@/lib/seramet-print-service";
import type { PlatformState } from "@/platform/types";

export type KitchenDisplayAvailability = "ENABLED" | "DISABLED" | "UNCONFIGURED" | "SELECT_BRANCH";

export function barScreenEnabled(metadata?: Record<string, unknown>) {
  const capabilities = metadata?.["capabilities"];
  return (
    typeof capabilities === "object" &&
    capabilities !== null &&
    "BAR_MODULE" in capabilities &&
    capabilities.BAR_MODULE === true
  );
}

export function readConfiguredKitchenMode(value: unknown): KitchenOperatingMode | undefined {
  switch (value) {
    case "KDS_ONLY":
    case "KDS_AND_PRINTER":
    case "PRINTER_ONLY":
    case "NO_DEDICATED_KITCHEN_SYSTEM":
      return value;
    default:
      return undefined;
  }
}

/**
 * Whether staff mark orders ready on a kitchen screen at this branch. Only a branch set up with a
 * kitchen screen (KDS) has anywhere to do that; a branch that prints tickets, or has no kitchen
 * system or no setting at all, never gets a ready step from its kitchen
 * (`src/kitchen/ready-without-screen.ts`).
 */
export function kitchenScreenMarksReady(metadata?: Record<string, unknown>) {
  const mode = readConfiguredKitchenMode(metadata?.["kitchenMode"]);
  return mode === "KDS_ONLY" || mode === "KDS_AND_PRINTER";
}

export function kitchenDisplayAvailability(
  branches: PlatformState["branches"],
  tenantId: string,
  branchId: string,
  isAllBranches: boolean,
): KitchenDisplayAvailability {
  if (isAllBranches) return "SELECT_BRANCH";
  const branch = branches.find(
    (item) => item.tenantId === tenantId && item.id === branchId && item.active,
  );
  const mode = readConfiguredKitchenMode(branch?.metadata["kitchenMode"]);
  if (!mode) return "UNCONFIGURED";
  return kitchenScreenMarksReady(branch?.metadata) ? "ENABLED" : "DISABLED";
}
