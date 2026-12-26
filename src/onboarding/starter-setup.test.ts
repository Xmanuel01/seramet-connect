import { describe, expect, it } from "vitest";
import { standardRestaurantChart } from "./starter-setup";

describe("standard restaurant chart", () => {
  it("gives every new business a rider delivery account, so rider delivery fees can be invoiced", () => {
    const rider = standardRestaurantChart.find(
      (account) => account.mappingKey === "DELIVERY_PAYABLE",
    );
    expect(rider).toMatchObject({ code: "2300", accountType: "LIABILITY" });
  });

  it("uses each account code and mapping once", () => {
    const codes = standardRestaurantChart.map((account) => account.code);
    const keys = standardRestaurantChart.map((account) => account.mappingKey);
    expect(new Set(codes).size).toBe(codes.length);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
