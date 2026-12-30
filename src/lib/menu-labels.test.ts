import { describe, expect, it } from "vitest";
import { categoryName, readableItemCode } from "./menu-labels";

describe("menu labels", () => {
  it("turns stored category codes into words and leaves typed names alone", () => {
    expect(categoryName("MAIN_MEALS")).toBe("Main meals");
    expect(categoryName("BBQ")).toBe("BBQ");
    expect(categoryName("Hot Drinks")).toBe("Hot Drinks");
    expect(categoryName("MAIN MEALS")).toBe("MAIN MEALS");
  });
  it("hides only the system's own identifiers", () => {
    expect(readableItemCode("ca630157-b269-48e8-b607-48fb28c9b310")).toBeNull();
    expect(readableItemCode("E2E-001")).toBe("E2E-001");
    expect(readableItemCode(" ")).toBeNull();
    expect(readableItemCode(null)).toBeNull();
  });
});
