import type { ConfigurationRepository } from "@/platform/repositories/configuration-repository";

/** Branch setting: dispatch gets a ticket with the whole order, to pack and check it. */
export const DISPATCH_WHOLE_ORDER = "dispatchWholeOrder";

export function dispatchGetsWholeOrder(metadata: Record<string, unknown> | undefined) {
  return metadata?.[DISPATCH_WHOLE_ORDER] === true;
}

/**
 * The station whose tickets carry the whole order, or undefined. Needs the setting, a dispatch
 * station and an enabled printer for it: a ticket nothing can print would only block the till.
 */
export function wholeOrderDispatchStation(
  repository: Pick<ConfigurationRepository, "getBranch" | "snapshot" | "listDevices">,
  tenantId: string,
  branchId: string,
): string | undefined {
  if (!dispatchGetsWholeOrder(repository.getBranch(tenantId, branchId).metadata)) return undefined;
  const station = repository
    .snapshot()
    .stations.find(
      (row) =>
        row.tenantId === tenantId &&
        row.branchId === branchId &&
        row.active &&
        row.stationType === "DISPATCH",
    );
  if (!station) return undefined;
  const printed = repository
    .listDevices(tenantId, branchId)
    .some(
      (device) =>
        device.enabled &&
        device.printing?.enabled !== false &&
        device.printing?.stations.includes(station.code),
    );
  return printed ? station.code : undefined;
}
