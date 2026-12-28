import type { ServerActor } from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";

/**
 * A branch PC acting for its own printer: it takes a kitchen ticket to print and records what
 * happened. Nobody signs in as it. The cloud accepts it only from that same PC, only for these
 * two commands; everything else still needs a member of staff.
 */
const PRINT_AGENT_ACTIONS = new Set([
  "claimKitchenPrintObligations",
  "settleKitchenPrintObligation",
]);

export const printAgentId = (syncDeviceId: string) => `print-agent:${syncDeviceId}`;

export const isPrintAgentCommand = (
  syncDeviceId: string,
  command: { actorId: string; action: string },
) => command.actorId === printAgentId(syncDeviceId) && PRINT_AGENT_ACTIONS.has(command.action);

export function printAgentActor(device: {
  tenantId: string;
  branchId: string;
  syncDeviceId: string;
  hardwareDeviceId: string;
}): ServerActor {
  const { tenantId, branchId } = device;
  return {
    id: printAgentId(device.syncDeviceId),
    name: "Till printer",
    tenantId,
    deviceId: device.hardwareDeviceId,
    roleIds: [],
    permissions: [permissions.ordersUpdate],
    assignedBranchIds: [branchId],
    assignedBranches: [{ id: branchId, name: branchId, isPrimary: true }],
    primaryBranchId: branchId,
    branchScope: { type: "BRANCH", branchId },
    branchId,
    branch: branchId,
    role: "Device",
    authLevel: "POS_PIN",
    salesTerminal: true,
  };
}
