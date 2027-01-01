import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerActor } from "@/lib/seramet-auth";
import { applyServerMutation } from "@/lib/seramet-repository";
import {
  createEmptyTransactionState,
  type OrderDraft,
  type TransactionOrder,
  type TransactionState,
} from "@/lib/transaction-engine";
import { withRiderDelivery } from "@/delivery/delivery-charge";
import { deliveryRows } from "@/delivery/delivery-list";
import {
  createDefaultDemoPlatformState,
  DEMO_NGONG_BRANCH_ID,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import { allPermissionCodes } from "@/platform/permissions";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import { kitchenScreenMarksReady } from "./kds-availability";
import {
  fallbackPrepMinutes,
  ordersDueReady,
  prepDueAt,
  readyForPickup,
} from "./ready-without-screen";

const tenantId = DEMO_TENANT_ID;
// In the demo data Westlands has a kitchen screen and Ngong Road only prints its tickets.
const screenBranch = { id: DEMO_WESTLANDS_BRANCH_ID, name: "Westlands" };
const printerBranch = { id: DEMO_NGONG_BRANCH_ID, name: "Ngong Road" };
type Branch = typeof screenBranch;

let platform = createDefaultDemoPlatformState();
beforeEach(() => {
  platform = createDefaultDemoPlatformState();
  // Glovo sends its orders out with the restaurant's own riders.
  const glovo = platform.orderChannels.find((row) => row.id === "channel-demo-glovo")!;
  glovo.metadata = { ...glovo.metadata, deliverySettings: withRiderDelivery(undefined, true) };
  setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
});
afterEach(() => setConfigurationRepositoryForTests(undefined));

function actor(branch: Branch): ServerActor {
  return {
    id: "user-demo-amina",
    name: "Amina",
    tenantId,
    roleIds: ["cashier"],
    permissions: [...allPermissionCodes],
    assignedBranchIds: [branch.id],
    assignedBranches: [branch],
    branchScope: { type: "BRANCH" },
    branchId: branch.id,
    branch: branch.name,
    role: "Cashier",
  } as ServerActor;
}

function draft(branch: Branch): OrderDraft {
  return {
    tenantId,
    branchId: branch.id,
    branch: branch.name,
    customer: "App customer",
    channel: "Glovo",
    cashier: "Amina",
    lines: [
      {
        id: "ln-1",
        productId: "p1",
        name: "Chicken wrap",
        category: "Main Meals",
        quantity: 1,
        unitPrice: 950,
        productionStation: "MAIN KITCHEN",
      },
    ],
  };
}

/** A Glovo order in the kitchen with an on-duty rider assigned, at the given branch. */
function assignedOrder(branch: Branch, externalOrderId = "G-5001") {
  const run = (state: TransactionState, action: string, payload: object) =>
    applyServerMutation(state, action, payload, actor(branch));
  let state = paymentOrchestrator.openDrawer(createEmptyTransactionState(tenantId), {
    tenantId,
    branchId: branch.id,
    employeeId: "drawer-holder",
    openingFloatMinor: 0,
    currency: "KES",
    actor: "drawer-holder",
  });
  state = run(state, "addRider", {
    name: "Test Rider",
    branchId: branch.id,
    branch: branch.id,
    shift: "09:30-22:00",
  });
  state = run(state, "setRiderDuty", { employeeId: state.employees[0]!.id, onDuty: true });
  state = run(state, "upsertAndSendKitchen", {
    draft: draft(branch),
    appOrder: { externalOrderId },
  });
  const orderId = state.orders[0]!.id;
  state = run(state, "assignDeliveryRider", { orderId, rider: "Test Rider" });
  return { state, orderId, run };
}

describe("KI-495-READY-WITHOUT-SCREEN: a branch whose kitchen has no screen", () => {
  it("knows which branches mark orders ready on a kitchen screen", () => {
    expect(kitchenScreenMarksReady({ kitchenMode: "KDS_ONLY" })).toBe(true);
    expect(kitchenScreenMarksReady({ kitchenMode: "KDS_AND_PRINTER" })).toBe(true);
    expect(kitchenScreenMarksReady({ kitchenMode: "PRINTER_ONLY" })).toBe(false);
    expect(kitchenScreenMarksReady({ kitchenMode: "NO_DEDICATED_KITCHEN_SYSTEM" })).toBe(false);
    expect(kitchenScreenMarksReady({})).toBe(false);
  });

  it("still waits for the kitchen screen where there is one", () => {
    const { state, orderId, run } = assignedOrder(screenBranch);
    expect(state.orders[0]!.status).toBe("SENT_TO_KITCHEN");
    expect(() => run(state, "setDeliveryStatus", { orderId, status: "PICKED_UP" })).toThrow(
      /not ready for pickup/,
    );
    expect(() => run(state, "setDeliveryStatus", { orderId, status: "OUT_FOR_DELIVERY" })).toThrow(
      /not ready for pickup/,
    );
    expect(() => run(state, "markOrderReady", { orderId })).toThrow(/kitchen screen/);
  });

  it("lets the rider take the order and records that this made it ready", () => {
    const { state, orderId, run } = assignedOrder(printerBranch);
    const row = (current: TransactionState) =>
      deliveryRows(current.orders, platform.orderChannels, "KES")[0]!;
    expect(row(state).status).toBe("Preparing");

    const picked = run(state, "setDeliveryStatus", { orderId, status: "PICKED_UP" });
    const order = picked.orders[0]!;
    expect(order.status).toBe("READY");
    expect(order.delivery?.status).toBe("PICKED_UP");
    expect(order.lines.every((line) => line.productionStatus === "READY")).toBe(true);
    // The delivery app is told it is ready, as when the kitchen marks it.
    expect(order.externalSource?.readyAt).toBeDefined();
    expect(picked.auditEvents.map((event) => event.action)).toEqual(
      expect.arrayContaining(["Marked order ready without a kitchen screen"]),
    );
    expect(
      picked.auditEvents.find(
        (event) => event.action === "Marked order ready without a kitchen screen",
      )?.after,
    ).toMatch(/sending it out with the rider/);
    expect(row(picked).status).toBe("Picked up");
  });

  it("can go straight out for delivery, recording the pickup", () => {
    const { state, orderId, run } = assignedOrder(printerBranch, "G-5002");
    const out = run(state, "setDeliveryStatus", { orderId, status: "OUT_FOR_DELIVERY" });
    expect(out.orders[0]!.delivery).toMatchObject({ status: "OUT_FOR_DELIVERY" });
    expect(out.orders[0]!.delivery?.pickedUpAt).toBeDefined();
    expect(out.orders[0]!.status).toBe("READY");
    const done = run(out, "setDeliveryStatus", { orderId, status: "DELIVERED" });
    expect(done.orders[0]!.delivery?.status).toBe("DELIVERED");
  });

  it("refuses to send out items that never reached the kitchen", () => {
    const { state, orderId, run } = assignedOrder(printerBranch, "G-5004");
    const withAddition = structuredClone(state);
    withAddition.orders[0]!.lines.push({
      id: "ln-2",
      name: "Chips",
      category: "Sides",
      quantity: 1,
      unitPrice: 200,
      productionStation: "MAIN KITCHEN",
      productionStatus: "NEW",
    });
    expect(() => run(withAddition, "setDeliveryStatus", { orderId, status: "PICKED_UP" })).toThrow(
      /Send the added items/,
    );
  });

  it("is marked ready from the till when its preparation time is up", () => {
    const { state, orderId, run } = assignedOrder(printerBranch, "G-5003");
    const ready = run(state, "markOrderReady", { orderId });
    expect(ready.orders[0]!.status).toBe("READY");
    expect(
      ready.auditEvents.find(
        (event) => event.action === "Marked order ready without a kitchen screen",
      )?.after,
    ).toMatch(/confirmed at the till/);
    // Nothing left to mark: asking again changes nothing.
    expect(run(ready, "markOrderReady", { orderId }).auditEvents).toHaveLength(
      ready.auditEvents.length,
    );
    expect(readyForPickup(ready.orders[0]!)).toBe(true);
  });
});

describe("when an order's preparation time is up", () => {
  const sentAt = "2027-01-01T12:00:00.000Z";
  const order = (patch: Partial<TransactionOrder> = {}): TransactionOrder =>
    ({
      id: "ORD-1",
      branchId: printerBranch.id,
      branch: printerBranch.name,
      status: "SENT_TO_KITCHEN",
      createdAt: sentAt,
      lines: [
        {
          id: "l1",
          name: "Pilau",
          category: "Mains",
          quantity: 1,
          unitPrice: 500,
          productionStation: "KITCHEN",
          productionStatus: "NEW",
          sentAt,
        },
      ],
      ...patch,
    }) as TransactionOrder;

  it("uses the app's ready time, else the sent time plus the usual preparation", () => {
    expect(prepDueAt(order())).toBe(Date.parse(sentAt) + fallbackPrepMinutes * 60_000);
    const app = order({
      externalSource: { estimatedReadyAt: "2027-01-01T12:35:00.000Z" } as never,
    });
    expect(prepDueAt(app)).toBe(Date.parse("2027-01-01T12:35:00.000Z"));
  });

  it("times items added later from when they were sent", () => {
    const added = "2027-01-01T12:45:00.000Z";
    const withAddition = order();
    withAddition.lines[0]!.productionStatus = "READY";
    withAddition.lines.push({
      ...withAddition.lines[0]!,
      id: "l2",
      productionStatus: "NEW",
      sentAt: added,
    });
    expect(prepDueAt(withAddition)).toBe(Date.parse(added) + fallbackPrepMinutes * 60_000);
  });

  it("asks only about orders still cooking, at this branch, and not hours later", () => {
    const due = Date.parse(sentAt) + fallbackPrepMinutes * 60_000;
    expect(ordersDueReady([order()], printerBranch.id, due - 1)).toEqual([]);
    expect(ordersDueReady([order()], printerBranch.id, due).map((row) => row.id)).toEqual([
      "ORD-1",
    ]);
    expect(ordersDueReady([order()], screenBranch.id, due)).toEqual([]);
    expect(ordersDueReady([order({ status: "READY" })], printerBranch.id, due)).toEqual([]);
    expect(ordersDueReady([order({ status: "HELD" })], printerBranch.id, due)).toEqual([]);
    expect(ordersDueReady([order()], printerBranch.id, due + 7 * 60 * 60_000)).toEqual([]);
  });

  it("counts a billed order by its kitchen lines", () => {
    const billed = order({ status: "BILL_REQUESTED" });
    expect(readyForPickup(billed)).toBe(false);
    billed.lines[0]!.productionStatus = "READY";
    expect(readyForPickup(billed)).toBe(true);
    expect(readyForPickup(order({ status: "OPEN" }))).toBe(false);
  });
});
