import { useId } from "react";
import { Btn } from "@/components/app/ui";
import { filterFieldClass, filterLabelClass } from "@/components/app/page-parts";
import type { useScaledRecipe } from "@/cookbook/use-scaled-recipe";
import { quantityInput } from "./scaling";

export function ScaledIngredients({ scale }: { scale: ReturnType<typeof useScaledRecipe> }) {
  const { recipe, request, setRequest, error, lines, makes } = scale;
  const id = useId();
  const byIngredient = request.mode === "ingredient";
  const anchor = recipe.ingredients[request.ingredientIndex];
  const unit = byIngredient ? anchor?.["unit_symbol"] : recipe.yield_unit_symbol;
  return (
    <section aria-label="Ingredients" className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {byIngredient && (
          <label className={filterLabelClass}>
            Ingredient
            <select
              className={filterFieldClass}
              value={request.ingredientIndex}
              onChange={(event) => {
                const ingredientIndex = Number(event.target.value);
                setRequest({
                  mode: "ingredient",
                  ingredientIndex,
                  target: quantityInput(recipe.ingredients[ingredientIndex]?.["quantity_minor"]),
                });
              }}
            >
              {lines.map((line, index) => (
                <option key={line.id} value={index}>
                  {line.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className={filterLabelClass}>
          {byIngredient ? "How much do you have?" : "How many?"}
          {unit ? ` (${String(unit)})` : ""}
          <input
            className={filterFieldClass}
            type="number"
            inputMode="decimal"
            min="0.000001"
            step="0.000001"
            value={request.target}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? `${id}-error` : undefined}
            onChange={(event) => setRequest({ ...request, target: event.target.value })}
          />
        </label>
      </div>
      {error && (
        <p id={`${id}-error`} role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
      {byIngredient && makes && (
        <p className="text-[14px] font-semibold" aria-live="polite">
          Makes {makes}
        </p>
      )}
      {lines.length ? (
        <ul className="divide-y divide-border border-y border-border text-[14px]">
          {lines.map((line) => (
            <li key={line.id} className="flex justify-between gap-3 py-2">
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {line.name}
                {line.note && (
                  <span className="block text-[12px] text-muted-foreground">{line.note}</span>
                )}
              </span>
              <span className="num shrink-0 font-semibold">{line.amount}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-muted-foreground">No ingredients yet.</p>
      )}
      {lines.length > 0 && (
        <Btn
          variant="ghost"
          className="justify-self-start px-0"
          onClick={() =>
            setRequest({
              mode: byIngredient ? "yield" : "ingredient",
              ingredientIndex: 0,
              target: quantityInput(
                byIngredient
                  ? recipe.yield_quantity_minor
                  : recipe.ingredients[0]?.["quantity_minor"],
              ),
            })
          }
        >
          {byIngredient ? "Use how many instead" : "Start from an ingredient"}
        </Btn>
      )}
    </section>
  );
}
