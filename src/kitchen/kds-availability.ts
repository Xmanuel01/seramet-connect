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
  return mode === "KDS_ONLY" || mode === "KDS_AND_PRINTER" ? "ENABLED" : "DISABLED";
}
