import { describe, expect, it } from "vitest";
import { orderInDates } from "@/lib/orders-interface";
import type { TransactionOrder } from "@/lib/transaction-engine";
import type { OrderChannelDefinition } from "@/platform/types";
import { deliveriesOfDay, deliveryRows, deliveryTotals } from "./delivery-list";

const settings = (fulfilment: string) => ({
  deliverySettings: {
    fulfilment,
    beneficiary: "RIDER",
    allowManual: false,
    allowOrderAmount: true,
    rates: [],
  },
});
const channel = (code: string, displayName: string, channelType: string, metadata = {}) =>
  ({ id: code.toLowerCase(), code, displayName, channelType, metadata }) as OrderChannelDefinition;
const channels = [
  channel("DINE_IN", "Dine in", "DINE_IN"),
  channel("TAKEAWAY", "Take away", "TAKEAWAY", settings("RESTAURANT")),
  channel("GLOVO", "Glovo", "MARKETPLACE"),
  channel("UBER_EATS", "Uber Eats", "MARKETPLACE", settings("RESTAURANT")),
  channel("DELIVERY", "Our delivery", "OWN_DELIVERY"),
];
const order = (id: string, code: string, patch: Partial<TransactionOrder> = {}) =>
  ({
    id,
    tenantId: "one",
    branchId: "west",
    channel: code,
    customer: "Guest",
    status: "SENT_TO_KITCHEN",
    total: 1000,
    createdAt: "2026-12-29T10:00:00.000Z",
    lines: [],
    ...patch,
  }) as unknown as TransactionOrder;
const fee = (amountMinor: number) => ({
  status: "UNASSIGNED" as const,
  charge: { amountMinor, beneficiary: "RIDER" as const, source: "ORDER" as const },
});
const ids = (orders: TransactionOrder[]) =>
  deliveryRows(orders, channels, "KES").map((row) => row.order.id);

describe("which orders are deliveries", () => {
  it("lists a takeaway sent out with a rider, but not one the customer collects", () => {
    expect(
      ids([
        order("fee", "TAKEAWAY", { delivery: fee(20000) }),
        order("address", "TAKEAWAY", { delivery: { status: "UNASSIGNED", address: "Ring Road" } }),
        order("collected", "TAKEAWAY", {
          delivery: { status: "UNASSIGNED", recipientName: "Ann", phone: "0700000000" },
        }),
        order("plain", "TAKEAWAY"),
        order("table", "DINE_IN"),
      ]),
    ).toEqual(["fee", "address"]);
  });

  it("lists own-delivery and app orders, and leaves out customer pickups", () => {
    const rows = deliveryRows(
      [
        order("own", "DELIVERY"),
        order("glovo", "GLOVO"),
        order("uber", "UBER_EATS"),
        order("pickup", "GLOVO", {
          externalSource: { fulfilmentType: "PICKUP" } as TransactionOrder["externalSource"],
        }),
      ],
      channels,
      "KES",
    );
    expect(rows.map((row) => [row.order.id, row.carrier, row.rider])).toEqual([
      ["own", "OWN_DELIVERY", "Unassigned"],
      ["glovo", "PROVIDER_DELIVERY", "Glovo rider"],
      ["uber", "OWN_DELIVERY", "Unassigned"],
    ]);
  });

  it("keeps a delivery whose channel was removed", () => {
    expect(ids([order("old", "GONE", { delivery: fee(100) }), order("other", "GONE")])).toEqual([
      "old",
    ]);
  });

  it("shows an app order as handed over once its rider took it", () => {
    const [row] = deliveryRows([order("a", "GLOVO", { status: "SERVED" })], channels, "KES");
    expect(row!.status).toBe("Handed to rider");
  });
});

describe("delivery totals", () => {
  it("shows each branch its own current business day until dates are chosen", () => {
    const now = new Date("2026-12-30T00:00:00.000Z"); // 03:00 in Nairobi
    const sold = { createdAt: "2026-12-29T20:00:00.000Z" }; // 23:00 the evening before
    expect(orderInDates(sold, null, "Africa/Nairobi", 240, now)).toBe(true);
    expect(orderInDates(sold, null, "Africa/Nairobi", 0, now)).toBe(false);
    const day = { from: "2026-12-29", to: "2026-12-29" };
    expect(orderInDates(sold, day, "Africa/Nairobi", 0, now)).toBe(true);
    expect(orderInDates(sold, { from: "", to: "2026-12-28" }, "Africa/Nairobi", 0, now)).toBe(
      false,
    );
  });

  it("adds order totals and fees by source, leaving out held, cancelled and refunded", () => {
    const totals = deliveryTotals(
      deliveryRows(
        [
          order("a", "TAKEAWAY", { total: 600, delivery: fee(20000) }),
          order("b", "UBER_EATS", { total: 2050, delivery: fee(10000) }),
          order("c", "UBER_EATS", { total: 0.1 }),
          order("d", "UBER_EATS", { total: 0.2 }),
          order("e", "GLOVO", { total: 900, status: "CANCELLED" }),
          order("f", "GLOVO", { total: 900, status: "REFUNDED" }),
          order("g", "GLOVO", { total: 900, status: "HELD" }),
        ],
        channels,
        "KES",
      ),
    );
    expect(totals).toEqual({
      count: 4,
      totalMinor: 265030,
      feeMinor: 30000,
      leftOut: 3,
      sources: [
        { source: "Take away", count: 1, totalMinor: 60000, feeMinor: 20000 },
        { source: "Uber Eats", count: 3, totalMinor: 205030, feeMinor: 10000 },
      ],
    });
  });

  it("uses the branch's own business day", () => {
    const scope = {
      tenantId: "one",
      branchId: "west",
      businessDate: "2026-12-29",
      timeZone: "Africa/Nairobi",
      cutoffMinutes: 240,
      currency: "KES",
      channels,
    };
    const rows = deliveriesOfDay(
      [
        order("late", "GLOVO", { createdAt: "2026-12-30T00:30:00.000Z" }),
        order("next", "GLOVO", { createdAt: "2026-12-30T01:00:00.000Z" }),
        order("elsewhere", "GLOVO", { branchId: "east" }),
        order("other tenant", "GLOVO", { tenantId: "two" }),
      ],
      scope,
    );
    expect(rows.map((row) => row.order.id)).toEqual(["late"]);
  });
});
