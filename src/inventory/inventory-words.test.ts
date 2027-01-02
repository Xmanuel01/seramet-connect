import { describe, expect, it } from "vitest";
import {
  amountToBuy,
  codeFrom,
  reasonWords,
  stockLevel,
  typedAmount,
  wastageReasons,
  whenWords,
} from "./inventory-words";

describe("inventory words", () => {
  it("calls stock low only when an order level is set", () => {
    expect(stockLevel(0, null)).toBe("OUT");
    expect(stockLevel(2, 5)).toBe("LOW");
    expect(stockLevel(5, 5)).toBe("LOW");
    expect(stockLevel(6, 5)).toBe("OK");
    expect(stockLevel(1, 0)).toBe("OK");
  });

  it("suggests filling up once the order level is reached, not before", () => {
    expect(amountToBuy({ available: 2, orderAt: 5, fillTo: 20 })).toBe(18);
    expect(amountToBuy({ available: 42, orderAt: 10, fillTo: 50 })).toBe(0);
    expect(amountToBuy({ available: 42, orderAt: 0, fillTo: 50 })).toBe(8);
    expect(amountToBuy({ available: 0, orderAt: null, fillTo: null })).toBe(0);
  });

  it("reads typed amounts, and tells an empty box from a zero", () => {
    expect(typedAmount("2.5")).toBe(2_500_000);
    expect(typedAmount("0")).toBe(0);
    expect(typedAmount(" ")).toBeNull();
    expect(typedAmount("two")).toBeNull();
    expect(typedAmount("-1")).toBeNull();
    expect(typedAmount("-1", { negative: true })).toBe(-1_000_000);
  });

  it("names days and old reason codes plainly", () => {
    const now = new Date("2027-01-02T12:00:00");
    expect(whenWords("2027-01-02", now)).toBe("today");
    expect(whenWords("2027-01-01", now)).toBe("yesterday");
    expect(whenWords("2026-12-25", now)).toBe("25 Dec 2026");
    expect(reasonWords(wastageReasons, "SPOILAGE")).toBe("Spoiled");
    expect(reasonWords(wastageReasons, "FELL_DOWN")).toBe("Fell down");
    expect(codeFrom(" Meat & Poultry ")).toBe("MEAT-POULTRY");
  });
});
