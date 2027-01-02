import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { AppShell } from "@/components/app/AppShell";
import { ItemCounts } from "@/components/app/ItemCounts";
import { ViewChips } from "@/components/app/page-parts";
import { OrderLevels } from "@/inventory/OrderLevels";
import { StockItems } from "@/inventory/StockItems";

type ItemsView = "items" | "goods" | "reorder";
const views = [
  { key: "items", label: "Stock" },
  { key: "goods", label: "Drinks & goods" },
  { key: "reorder", label: "Order levels" },
] as const;

export const Route = createFileRoute("/inventory-items")({
  validateSearch: (search: Record<string, unknown>): { view?: ItemsView; category?: string } => ({
    // "stores" is the old by-store view, now a filter on Stock.
    view: views.find((view) => view.key === search.view)?.key,
    ...(typeof search.category === "string" && search.category
      ? { category: search.category }
      : {}),
  }),
  head: () => ({
    meta: [
      { title: "Items - Seramet" },
      { name: "description", content: "What you keep in stock and when to buy more." },
    ],
  }),
  component: InventoryItems,
});

function InventoryItems() {
  const navigate = useNavigate({ from: "/inventory-items" });
  const { view = "items", category } = Route.useSearch();
  return (
    <AppShell title="Items">
      <div className="grid gap-3">
        <ViewChips
          label="Which items"
          views={views}
          value={view}
          onChange={(next) => void navigate({ search: { view: next }, replace: true })}
        />
        {view === "items" && <StockItems key={category ?? ""} openCategory={category ?? ""} />}
        {view === "goods" && <ItemCounts kind="GOODS" />}
        {view === "reorder" && <OrderLevels />}
      </div>
    </AppShell>
  );
}
