import { describe, expect, it } from "vitest";
import { kitchenDisplayAvailability, readConfiguredKitchenMode } from "./kds-availability";
import type { PlatformState } from "@/platform/types";

function branches(mode: unknown): PlatformState["branches"] {
  return [
    { id: "a", tenantId: "tenant", active: true, metadata: { kitchenMode: mode } },
    { id: "b", tenantId: "tenant", active: true, metadata: { kitchenMode: "KDS_AND_PRINTER" } },
    { id: "a", tenantId: "other", active: true, metadata: { kitchenMode: "KDS_ONLY" } },
  ].map((branch) => ({
    ...branch,
    code: branch.id,
    name: branch.id,
    address: "",
    phone: "",
    email: "",
  }));
}

describe("conditional kitchen display", () => {
  it.each([
    ["KDS_ONLY", "ENABLED"],
    ["KDS_AND_PRINTER", "ENABLED"],
    ["PRINTER_ONLY", "DISABLED"],
    ["NO_DEDICATED_KITCHEN_SYSTEM", "DISABLED"],
    [undefined, "UNCONFIGURED"],
    ["invalid", "UNCONFIGURED"],
  ])("resolves %s to %s without affecting another branch", (mode, expected) => {
    const records = branches(mode);
    expect(kitchenDisplayAvailability(records, "tenant", "a", false)).toBe(expected);
    expect(kitchenDisplayAvailability(records, "tenant", "b", false)).toBe("ENABLED");
    expect(kitchenDisplayAvailability(records, "tenant", "a", true)).toBe("SELECT_BRANCH");
    expect(kitchenDisplayAvailability(records, "missing", "a", false)).toBe("UNCONFIGURED");
    expect(kitchenDisplayAvailability(records, "tenant", "missing", false)).toBe("UNCONFIGURED");
  });

  it("never guesses a default mode", () => {
    expect(readConfiguredKitchenMode(undefined)).toBeUndefined();
    expect(readConfiguredKitchenMode("PRINTER")).toBeUndefined();
  });
});
