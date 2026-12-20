import { describe, expect, it } from "vitest";
import { branchCreationView } from "@/onboarding/branch-creation";
import type { SetupStructure } from "@/onboarding/use-setup-centre";

const firstBranch: SetupStructure["branches"][number] = {
  id: "branch-1",
  brandId: "brand-1",
  code: "MAIN",
  name: "Main",
  timezone: "Africa/Nairobi",
  businessDayCutoffMinutes: 240,
  active: true,
  lifecycleState: "CONFIGURING",
  isBootstrap: true,
  version: 1,
  negativeStockPolicy: "BLOCK",
  inventoryEnabled: true,
  recipesRequired: true,
  paymentsRequired: true,
  printingRequired: true,
  kdsRequired: false,
};

function structure(overrides: Partial<SetupStructure> = {}): SetupStructure {
  return {
    brands: [{ id: "brand-1", code: "MAIN", name: "Restaurant", active: 1 }],
    branches: [firstBranch],
    branchCreation: { allowed: true, reason: null },
    ...overrides,
  };
}

describe("add-branch form", () => {
  it("is offered while the first branch is still CONFIGURING when the server allows it", () => {
    const view = branchCreationView(structure());
    expect(view.canAdd).toBe(true);
    expect(view.reason).toBeNull();
  });

  it("asks for no brand when the business has one, and takes defaults from the first branch", () => {
    const view = branchCreationView(structure());
    expect(view.brandChoices).toEqual([]);
    expect(view.defaults).toEqual({ timezone: "Africa/Nairobi", cutoff: "240" });
  });

  it("lists active brands only when there is a real choice", () => {
    const view = branchCreationView(
      structure({
        brands: [
          { id: "brand-1", code: "MAIN", name: "Restaurant", active: 1 },
          { id: "brand-2", code: "CAFE", name: "Cafe", active: 1 },
          { id: "brand-3", code: "OLD", name: "Old", active: 0 },
        ],
      }),
    );
    expect(view.brandChoices).toEqual([
      { id: "brand-1", name: "Restaurant" },
      { id: "brand-2", name: "Cafe" },
    ]);
  });

  it("shows the server's reason when a branch can't be added yet", () => {
    const view = branchCreationView(
      structure({
        branchCreation: {
          allowed: false,
          reason: "Complete the first branch's guided onboarding before adding another branch",
        },
      }),
    );
    expect(view.canAdd).toBe(false);
    expect(view.reason).toMatch(/onboarding/);
  });

  it("needs a brand first", () => {
    const view = branchCreationView(structure({ brands: [] }));
    expect(view.canAdd).toBe(false);
    expect(view.reason).toMatch(/brand/);
  });
});
