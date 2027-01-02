import { useState } from "react";
import type { CookbookRecipe } from "@/cookbook/use-cookbook";
import { quantityInput, scaleCookbook, sourceQuantityLabel, type ScaleRequest } from "./scaling";

type ScalableRecipe = Pick<
  CookbookRecipe,
  "yield_quantity_minor" | "yield_unit_symbol" | "ingredients"
>;

/** How much is being cooked, and each ingredient for that amount. Nothing is saved. */
export function useScaledRecipe(recipe: ScalableRecipe) {
  const [request, setRequest] = useState<ScaleRequest>({
    mode: "yield",
    ingredientIndex: 0,
    target: quantityInput(recipe.yield_quantity_minor),
  });
  const scaled = scaleCookbook(recipe, request);
  const lines = recipe.ingredients.map((ingredient, index) => ({
    id: String(ingredient["id"] ?? index),
    name: ingredientName(ingredient),
    // An amount that can't be worked out stays as the recipe has it, and says so.
    amount: [
      scaled.quantities[index] == null
        ? sourceQuantityLabel(ingredient["quantity_minor"])
        : quantityInput(scaled.quantities[index]),
      ingredient["unit_symbol"],
    ]
      .filter(Boolean)
      .join(" "),
    note: [
      Number(ingredient["waste_factor_bps"] ?? 0) > 0 &&
        `+ ${Number(ingredient["waste_factor_bps"]) / 100}% waste`,
      scaled.quantities[index] == null && "as written, not changed",
    ]
      .filter(Boolean)
      .join(" · "),
  }));
  const makes =
    scaled.yieldQuantity === null
      ? ""
      : `${quantityInput(scaled.yieldQuantity)} ${recipe.yield_unit_symbol ?? ""}`.trim();
  return { recipe, request, setRequest, error: scaled.error, lines, makes };
}

function ingredientName(ingredient: Record<string, unknown>) {
  return String(
    ingredient["inventory_item_name"] ?? ingredient["sub_recipe_name"] ?? "Unknown ingredient",
  );
}
