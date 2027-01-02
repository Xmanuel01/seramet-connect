import { describe, expect, it } from "vitest";
import { costEachMinor, losesMoney, marginPercent, needsCheck } from "./recipe-margin";

const recipe = {
  current_version_id: "v1",
  costing_error: null,
  cost_minor: 34_000,
  yield_quantity_minor: 1_000_000,
  selling_price_minor: 109_000,
};

describe("what a dish leaves after its ingredients", () => {
  it("compares the price of one with the cost of one", () => {
    expect(marginPercent(recipe)).toBeCloseTo(68.8, 1);
    // 25 portions for Ksh 2,500, sold at Ksh 300 each: 100 each, not a loss.
    const batch = {
      ...recipe,
      cost_minor: 250_000,
      yield_quantity_minor: 25_000_000,
      selling_price_minor: 30_000,
    };
    expect(costEachMinor(batch)).toBe(10_000);
    expect(marginPercent(batch)).toBeCloseTo(66.7, 1);
    expect(losesMoney(batch)).toBe(false);
  });

  it("says a dish loses money only when one costs more than it sells for", () => {
    expect(losesMoney({ ...recipe, cost_minor: 120_000 })).toBe(true);
    expect(losesMoney({ ...recipe, cost_minor: 109_000 })).toBe(false);
  });

  it("gives no figure when the cost or the price is not known", () => {
    for (const unknown of [
      { ...recipe, costing_error: "No cost for Beef" },
      { ...recipe, current_version_id: null },
      { ...recipe, yield_quantity_minor: null },
    ]) {
      expect(needsCheck(unknown)).toBe(true);
      expect(costEachMinor(unknown)).toBeNull();
      expect(losesMoney(unknown)).toBe(false);
    }
    expect(marginPercent({ ...recipe, selling_price_minor: null })).toBeNull();
  });
});
