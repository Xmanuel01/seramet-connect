import { describe, expect, it } from "vitest";
import { equalSplit } from "@/payments/tip-payouts";

describe("equal shares of tips", () => {
  it.each([
    [30_000, 3, [10_000, 10_000, 10_000]],
    [25_000, 6, [4_200, 4_200, 4_200, 4_200, 4_100, 4_100]],
    [10_050, 3, [3_450, 3_300, 3_300]],
    [100, 3, [100, 0, 0]],
    [500, 0, []],
  ])("%d among %d in whole shillings", (amount, people, shares) => {
    expect(equalSplit(amount, people, 100)).toEqual(shares);
    if (people) expect(shares.reduce((sum, share) => sum + share, 0)).toBe(amount);
  });
});
