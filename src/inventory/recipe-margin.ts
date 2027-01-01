import { QUANTITY_SCALE } from "@/inventory/quantity";

type Costed = {
  current_version_id: string | null;
  costing_error: string | null;
  cost_minor: number;
  yield_quantity_minor: number | null;
  selling_price_minor: number | null;
};

/** No saved version, or an ingredient without a cost: its figures would mislead. */
export const needsCheck = (recipe: Costed) =>
  !recipe.current_version_id || Boolean(recipe.costing_error) || !recipe.yield_quantity_minor;

/**
 * What one portion (or one kilo) costs. `cost_minor` is for everything the recipe makes, while
 * the price is for one, so the two can only be compared after dividing by the yield.
 */
export const costEachMinor = (recipe: Costed) =>
  needsCheck(recipe)
    ? null
    : Math.round(
        (Number(recipe.cost_minor) * QUANTITY_SCALE) / Number(recipe.yield_quantity_minor),
      );

/** The share of the price that is left after the ingredients, or null when it can't be said. */
export function marginPercent(recipe: Costed) {
  const cost = costEachMinor(recipe);
  const price = Number(recipe.selling_price_minor ?? 0);
  return cost === null || price <= 0 ? null : ((price - cost) / price) * 100;
}

export const losesMoney = (recipe: Costed) => (marginPercent(recipe) ?? 0) < 0;
