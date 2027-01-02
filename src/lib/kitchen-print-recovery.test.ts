import { describe, expect, it } from "vitest";
import { kitchenPrintAutoEligible, kitchenPrintRecoveryItems } from "./kitchen-print-recovery";

describe("durable KOT recovery visibility", () => {
  const obligations = [
    { id: "original-pending", branchId: "westlands", status: "PENDING" },
    { id: "amendment-claimed", branchId: "westlands", status: "CLAIMED" },
    { id: "reprint-uncertain", branchId: "westlands", status: "UNCERTAIN" },
    { id: "delivered", branchId: "westlands", status: "BRIDGE_ACCEPTED" },
    { id: "other-branch", branchId: "ngong", status: "PENDING" },
  ] as const;

  it("surfaces only unresolved tickets for the cashier's authorized branch", () => {
    expect(kitchenPrintRecoveryItems(obligations, "westlands").map((item) => item.id)).toEqual([
      "original-pending",
      "amendment-claimed",
      "reprint-uncertain",
    ]);
    expect(kitchenPrintRecoveryItems(obligations, "ngong").map((item) => item.id)).toEqual([
      "other-branch",
    ]);
  });

  it("clears a warning only when the server records bridge acceptance", () => {
    const settled = obligations.map((item) =>
      item.id === "original-pending" ? { ...item, status: "BRIDGE_ACCEPTED" as const } : item,
    );
    expect(kitchenPrintRecoveryItems(settled, "westlands")).toHaveLength(2);
    expect(kitchenPrintRecoveryItems(settled, "other-branch")).toHaveLength(0);
  });
});

describe("unconfirmed kitchen tickets retire once their order moves on", () => {
  const ticket = (id: string, orderId: string) =>
    ({ id, orderId, branchId: "westlands", status: "UNCERTAIN" }) as const;
  const tickets = [
    ticket("open", "ORD-1"),
    ticket("billed", "ORD-2"),
    ticket("yesterday", "ORD-3"),
    ticket("prepaid", "ORD-4"),
    ticket("ready", "ORD-5"),
    ticket("served", "ORD-6"),
  ];
  const orders = [
    { id: "ORD-1", status: "SENT_TO_KITCHEN", businessDate: "2026-11-10" },
    { id: "ORD-2", status: "BILL_REQUESTED", businessDate: "2026-11-10" },
    { id: "ORD-3", status: "SENT_TO_KITCHEN", businessDate: "2026-11-09" },
    { id: "ORD-4", status: "PAID", businessDate: "2026-11-10" },
    { id: "ORD-5", status: "READY", businessDate: "2026-11-10" },
    { id: "ORD-6", status: "SERVED", businessDate: "2026-11-10" },
  ] as const;

  it("keeps tickets for today's orders until the food is ready or served", () => {
    expect(
      kitchenPrintRecoveryItems(tickets, "westlands", { orders, today: "2026-11-10" }).map(
        (item) => item.id,
      ),
    ).toEqual(["open", "billed", "prepaid"]);
  });

  it("keeps every unconfirmed ticket when order details aren't available", () => {
    expect(kitchenPrintRecoveryItems(tickets, "westlands")).toHaveLength(6);
  });
});

it("retains a mixed-production paid ticket for review without scheduling automatic printing", () => {
  const food = {
    id: "food",
    name: "Food",
    category: "Food",
    quantity: 1,
    unitPrice: 100,
    productionStation: "KITCHEN",
  };
  const drink = { ...food, id: "drink", productionStation: "BAR" };
  const order = {
    id: "paid",
    status: "PAID" as const,
    lines: [
      { ...food, productionStatus: "SERVED" as const },
      { ...drink, productionStatus: "NEW" as const },
    ],
  };
  const ready = {
    id: "ready",
    orderId: order.id,
    branchId: "westlands",
    status: "PENDING" as const,
    lines: [food],
  };
  const mixed = { ...ready, id: "mixed", lines: [food, drink] };
  const fresh = { ...ready, id: "fresh", lines: [drink] };
  expect(
    kitchenPrintRecoveryItems([ready, mixed, fresh], "westlands", { orders: [order] }).map(
      (item) => item.id,
    ),
  ).toEqual(["mixed", "fresh"]);
  expect(kitchenPrintAutoEligible(mixed, order)).toBe(false);
  expect(kitchenPrintAutoEligible(fresh, order)).toBe(true);
});
