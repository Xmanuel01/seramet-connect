import { describe, expect, it } from "vitest";
import { elapsedTime, isCurrentServiceDay, orderTiming } from "./service-timing";
import type { TransactionOrder } from "./transaction-engine";
const now = Date.parse("2026-12-12T12:00:00Z");
const order = {
  id: "o1",
  status: "SENT_TO_KITCHEN",
  createdAt: "2026-12-12T11:00:00Z",
  lines: [{ id: "a", sentAt: "2026-12-12T11:45:00Z", productionStatus: "NEW" }],
} as TransactionOrder;
describe("service timers", () => {
  it("uses kitchen dispatch time rather than draft creation time", () => {
    expect(orderTiming(order, now)).toMatchObject({ elapsed: "15:00", late: false });
    expect(orderTiming(order, now + 5 * 60_000)).toMatchObject({ late: true });
  });
  it("uses the oldest unready item and clears when ready, served or cancelled", () => {
    for (const status of ["READY", "SERVED", "CANCELLED"] as const)
      expect(orderTiming({ ...order, status }, now)).toBeNull();
    expect(
      orderTiming(
        { ...order, lines: order.lines.map((line) => ({ ...line, productionStatus: "READY" })) },
        now,
      ),
    ).toBeNull();
  });
  it("honors scheduled ready time", () => {
    const scheduled = {
      ...order,
      externalSource: { scheduledReadyAt: "2026-12-12T12:30:00Z" },
    } as TransactionOrder;
    expect(orderTiming(scheduled, now)?.late).toBe(false);
    expect(orderTiming(scheduled, now + 30 * 60_000)?.late).toBe(true);
  });
  it("handles missing and future timestamps without negative durations", () => {
    expect(elapsedTime("invalid", now)).toBeNull();
    expect(elapsedTime("2026-12-12T13:00:00Z", now)).toBe("0:00");
  });
});

describe("front of house business day", () => {
  it("stops prior-day timers without deleting the original record", () => {
    expect(isCurrentServiceDay("2026-12-14T18:00:00Z", "2026-12-15", "Africa/Nairobi", 0)).toBe(
      false,
    );
  });

  it("honors the branch cutoff across midnight", () => {
    const timestamp = "2026-12-14T22:30:00Z";
    expect(isCurrentServiceDay(timestamp, "2026-12-14", "Africa/Nairobi", 120)).toBe(true);
    expect(isCurrentServiceDay(timestamp, "2026-12-15", "Africa/Nairobi", 0)).toBe(true);
  });

  it("does not start a timer from an invalid timestamp", () => {
    expect(isCurrentServiceDay("invalid", "2026-12-15", "Africa/Nairobi", 0)).toBe(false);
  });
});
