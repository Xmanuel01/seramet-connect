import type { SetupStructure } from "@/onboarding/use-setup-centre";

export type BranchCreationView = {
  /** The add-branch form is offered. The server still checks every rule when it is sent. */
  canAdd: boolean;
  /** Why the form isn't offered, in words the person can act on. */
  reason: string | null;
  /** Brands to choose from. Empty when the business has one brand: the branch joins it. */
  brandChoices: Array<{ id: string; name: string }>;
  /** Defaults for a new branch, taken from the business's existing branches. */
  defaults: { timezone: string; cutoff: string };
};

/**
 * How the setup screen offers "Add a branch". It follows the server's answer
 * (`branchCreation`) instead of the first branch's go-live state, which stays CONFIGURING until
 * the whole business goes live and used to hide the form from restaurants that were trading.
 */
export function branchCreationView(structure: SetupStructure): BranchCreationView {
  const activeBrands = structure.brands.filter((brand) => Boolean(brand.active));
  const reference =
    structure.branches.find((branch) => branch.isBootstrap) ?? structure.branches[0];
  const defaults = {
    timezone: reference?.timezone ?? "",
    cutoff: reference ? String(reference.businessDayCutoffMinutes) : "",
  };
  const brandChoices =
    activeBrands.length > 1 ? activeBrands.map(({ id, name }) => ({ id, name })) : [];
  if (!activeBrands.length) {
    return { canAdd: false, reason: "Add a brand before adding a branch.", brandChoices, defaults };
  }
  const decision = structure.branchCreation;
  if (decision && !decision.allowed) {
    return {
      canAdd: false,
      reason: decision.reason ?? "Branches can't be added right now.",
      brandChoices,
      defaults,
    };
  }
  return { canAdd: true, reason: null, brandChoices, defaults };
}
