import { describe, expect, it } from "vitest";
import { branchReference, explicitPosBranch } from "./transaction-branch-scope";
import type { ServerActor } from "@/lib/seramet-auth";

const actor: ServerActor = {
  id: "owner",
  name: "Owner",
  tenantId: "restaurant",
  roleIds: [],
  permissions: [],
  assignedBranchIds: ["west", "east"],
  assignedBranches: [
    { id: "west", name: "West" },
    { id: "east", name: "East" },
  ],
  branchScope: { type: "BRANCH", branchId: "west" },
  branchId: "west",
  role: "Account Owner",
  branch: "West",
};
const input = {
  actor,
  selectedBranchId: "west",
  requestedScope: "BRANCH",
  draft: { tenantId: "restaurant", branchId: "west", branch: "West" },
};

describe("explicit POS transaction branch", () => {
  it("uses the canonical ID and permits the matching named branch", () => {
    expect(branchReference({ branchId: "west", branch: "All Branches" })).toBe("west");
    expect(explicitPosBranch(input)).toBe("west");
  });

  it("rejects the reported All Branches request before persistence", () => {
    expect(() =>
      explicitPosBranch({ ...input, draft: { ...input.draft, branch: "All Branches" } }),
    ).toThrow(/Select a specific branch/);
    expect(() => explicitPosBranch({ ...input, requestedScope: "ALL" })).toThrow(
      /Select a specific branch/,
    );
    expect(() => explicitPosBranch({ ...input, selectedBranchId: null })).toThrow(
      /Select a specific branch/,
    );
  });

  it("rejects contradictory branch and tenant references, even for owners with access to both branches", () => {
    expect(() =>
      explicitPosBranch({ ...input, draft: { ...input.draft, branchId: "east" } }),
    ).toThrow(/does not belong/);
    expect(() =>
      explicitPosBranch({ ...input, draft: { ...input.draft, branch: "East" } }),
    ).toThrow(/does not belong/);
    expect(() =>
      explicitPosBranch({ ...input, draft: { ...input.draft, tenantId: "different" } }),
    ).toThrow(/does not belong/);
    expect(() =>
      explicitPosBranch({
        ...input,
        existingOrderId: "order",
        existing: { branchId: "east", branch: "East" },
      }),
    ).toThrow(/another branch/);
  });

  it("does not silently create a new order when a supplied existing identity has disappeared", () => {
    expect(() => explicitPosBranch({ ...input, existingOrderId: "missing" })).toThrow(
      /no longer available/,
    );
  });
});
