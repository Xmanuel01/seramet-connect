import { afterEach, beforeEach, expect, it } from "vitest";
import { businessDateForTimestamp } from "@/lib/business-date";
import { applyServerMutation } from "@/lib/seramet-repository";
import { createEmptyTransactionState, TransactionEngine } from "@/lib/transaction-engine";
import type { ServerActor } from "@/lib/seramet-auth";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID as tenantId,
  DEMO_WESTLANDS_BRANCH_ID as branchId,
} from "@/platform/demo/default-demo-data";
import { allPermissionCodes, mutationPermission, permissions } from "@/platform/permissions";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import { withRiderDelivery } from "./delivery-charge";
import { riderOnDuty } from "./rider-duty";

const actor = {
  tenantId,
  branchId,
  branch: "Westlands",
  id: "dispatcher",
  name: "Dispatcher",
  role: "Supervisor",
  roleIds: [],
  assignedBranchIds: [branchId],
  assignedBranches: [],
  permissions: [...allPermissionCodes],
  branchScope: { type: "BRANCH", branchId },
} as unknown as ServerActor;

beforeEach(() => {
  const platform = createDefaultDemoPlatformState();
  platform.orderChannels.push({
    ...platform.orderChannels[0]!,
    id: "custom-delivery",
    tenantId,
    code: "NEIGHBOURHOOD",
    displayName: "Neighbourhood Dispatch",
    channelType: "OTHER",
    requiresCustomer: false,
    requiresAddress: false,
    requiresTable: false,
    enabled: true,
    metadata: { deliverySettings: withRiderDelivery(undefined, true) },
  });
  setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
});
afterEach(() => setConfigurationRepositoryForTests());

const today = () => businessDateForTimestamp(new Date(), "Africa/Nairobi");
function deliveryWithRider() {
  let state = applyServerMutation(
    createEmptyTransactionState(tenantId),
    "addRider",
    { name: "Test Rider", branchId, branch: branchId, shift: "09:30-22:00" },
    actor,
  );
  state = applyServerMutation(
    state,
    "holdOrder",
    {
      draft: {
        tenantId,
        branchId,
        branch: "Westlands",
        channel: "NEIGHBOURHOOD",
        customer: "Guest",
        cashier: "Cashier",
        delivery: { status: "UNASSIGNED", recipientName: "Guest", address: "Test Road 1" },
        lines: [{ id: "l", name: "Pilau", category: "Food", quantity: 1, unitPrice: 900 }],
      },
    },
    actor,
  );
  return { state, riderId: state.employees[0]!.id, orderId: state.orders[0]!.id };
}

it("gives a delivery only to a rider who is on duty", () => {
  const { state, riderId, orderId } = deliveryWithRider();
  const assign = (from: typeof state) =>
    applyServerMutation(from, "assignDeliveryRider", { orderId, rider: "Test Rider" }, actor);
  const duty = (from: typeof state, onDuty: boolean) =>
    applyServerMutation(from, "setRiderDuty", { employeeId: riderId, onDuty }, actor);

  expect(() => assign(state)).toThrow(/on duty first/);
  const on = duty(state, true);
  expect(riderOnDuty(on, riderId, today())).toBe(true);
  expect(assign(on).orders[0]!.delivery).toMatchObject({ rider: "Test Rider", status: "ASSIGNED" });
  // Pressing it twice changes nothing.
  expect(duty(on, true)).toBe(on);

  const off = duty(on, false);
  expect(() => assign(off)).toThrow(/on duty first/);
  const back = duty(off, true);
  expect(back.attendanceRecords).toHaveLength(1);
  expect(back.attendanceRecords[0]).toMatchObject({ minutesLate: 0, overtimeMinutes: 0 });
  expect(assign(back).orders[0]!.delivery?.rider).toBe("Test Rider");
});

it("is for roster riders only, and needs permission to dispatch deliveries", () => {
  const { state } = deliveryWithRider();
  state.employees.push({ ...state.employees[0]!, id: "chef", role: "Chef", name: "Chef" });
  expect(() => TransactionEngine.setRiderDuty(state, "chef", true, "x")).toThrow(/active rider/);
  expect(() => TransactionEngine.setRiderDuty(state, "nobody", true, "x")).toThrow(/active rider/);
  expect(mutationPermission["setRiderDuty"]).toBe(permissions.deliveryDispatch);
});
