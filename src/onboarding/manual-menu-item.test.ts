import { describe, expect, it } from "vitest";
import { createManualMenuCsv } from "./manual-menu-item";
import { menuImportHeaders } from "./menu-import-schema";
import { manualMenuItemRequestSchema } from "./schemas";

const item = {
  code: "plt-001",
  name: "Beef Pilau",
  categoryCode: "main",
  basePrice: "450.00",
  currency: "KES",
  stationCode: "MAIN",
};

describe("Manual menu creation reuses the authoritative import contract", () => {
  it("produces the canonical current template and a fully identified sellable item", () => {
    const csv = createManualMenuCsv(item);
    const lines = csv.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(menuImportHeaders.join(","));
    const fields = Object.fromEntries(
      menuImportHeaders.map((header, index) => [header, lines[1]!.split(",")[index]]),
    );
    expect(fields).toMatchObject({
      templateVersion: "3",
      itemCode: "PLT-001",
      name: "Beef Pilau",
      categoryCode: "MAIN",
      basePrice: "450.00",
      currency: "KES",
      stationCode: "MAIN",
      sku: "PLT-001",
      sellable: "true",
      available: "true",
    });
  });

  it("rejects missing identifiers and malformed amounts before server validation", () => {
    expect(() => createManualMenuCsv({ ...item, code: "" })).toThrow(/code/);
    expect(() => createManualMenuCsv({ ...item, categoryCode: "" })).toThrow(/category/);
    expect(() => createManualMenuCsv({ ...item, basePrice: "450;DROP" })).toThrow(/price/);
  });

  it("serializes real branch price, online price, tax and recipe settings", () => {
    const csv = createManualMenuCsv({
      ...item,
      branchPrice: "475.00",
      onlinePrice: "520.00",
      taxCode: "VAT",
      unitOfMeasure: "PCS",
      recipeCode: "RCP-PILAU",
      serviceChargeApplicable: true,
    });
    const values = csv.split("\n")[1]!.split(",");
    const row = Object.fromEntries(menuImportHeaders.map((header, i) => [header, values[i]]));
    expect(row).toMatchObject({
      branchPrice: "475.00",
      onlinePrice: "520.00",
      taxCode: "VAT",
      unitOfMeasure: "PCS",
      recipeCode: "RCP-PILAU",
      serviceChargeApplicable: "true",
    });
    expect(() => createManualMenuCsv({ ...item, onlinePrice: "-100" })).toThrow(/Online price/);
  });

  it("escapes spreadsheet formula-looking values before serialization", () => {
    const csv = createManualMenuCsv({ ...item, name: "=HYPERLINK()", description: "+command" });
    expect(csv).toContain("'=HYPERLINK()");
    expect(csv).toContain("'+command");
  });
});

describe("manualMenuItemRequestSchema optional prices", () => {
  const base = {
    branchId: "branch-1",
    requestKey: "manual-request-key-0001",
    code: "PILAU-001",
    name: "Beef Pilau",
    categoryCode: "PILAU",
    basePrice: "900",
    currency: "KES",
    stationCode: "KITCHEN",
  };

  it("accepts blank branch and online prices as no override (form default)", () => {
    const parsed = manualMenuItemRequestSchema.safeParse({
      ...base,
      branchPrice: "",
      onlinePrice: "",
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts valid override prices and rejects malformed ones", () => {
    expect(
      manualMenuItemRequestSchema.safeParse({ ...base, branchPrice: "950", onlinePrice: "1090.5" })
        .success,
    ).toBe(true);
    expect(manualMenuItemRequestSchema.safeParse({ ...base, onlinePrice: "-5" }).success).toBe(
      false,
    );
    expect(manualMenuItemRequestSchema.safeParse({ ...base, branchPrice: "abc" }).success).toBe(
      false,
    );
  });
});
