import { describe, expect, it } from "vitest";
import { clockTimeBefore, handedOverTooSoon, orderedAtOf } from "@/lib/order-time";

describe("when the customer ordered", () => {
  const nairobi = "Africa/Nairobi";

  it("reads a clock time in the branch's time zone as its latest occurrence", () => {
    const now = new Date("2027-01-01T11:53:14.000Z"); // 14:53 in Nairobi
    expect(clockTimeBefore("13:05", nairobi, now)).toBe("2027-01-01T10:05:00.000Z");
    expect(clockTimeBefore("14:53", nairobi, now)).toBe("2027-01-01T11:53:00.000Z");
    // Just after midnight, 23:50 is last night, also across the new year.
    expect(clockTimeBefore("23:50", nairobi, new Date("2026-12-31T21:10:00.000Z"))).toBe(
      "2026-12-31T20:50:00.000Z",
    );
    for (const wrong of ["", "25:00", "9:5"])
      expect(() => clockTimeBefore(wrong, nairobi, now)).toThrow(/Enter the time/);
  });

  it("asks only about an order handed over right after it was entered", () => {
    const order = { createdAt: "2027-01-01T11:53:14.139Z" };
    const after = (seconds: number) => Date.parse(order.createdAt) + seconds * 1_000;
    expect(handedOverTooSoon(order, after(29))).toBe(true);
    expect(handedOverTooSoon(order, after(20 * 60))).toBe(false);
    const known = { ...order, orderedAt: "2027-01-01T10:05:00.000Z" };
    expect(handedOverTooSoon(known, after(29))).toBe(false);
    expect(orderedAtOf(known)).toBe(known.orderedAt);
    expect(orderedAtOf(order)).toBe(order.createdAt);
  });
});
