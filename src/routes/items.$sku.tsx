import { createFileRoute, Link } from "@tanstack/react-router";
import { ChevronLeft } from "lucide-react";
import { useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { Btn, LoadingRecords, Panel } from "@/components/app/ui";
import { useQuietRefresh } from "@/hooks/use-quiet-refresh";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { ItemLinks } from "@/inventory/StockItems";
import {
  Field,
  FormDialog,
  LevelStatus,
  PageNote,
  PlainList,
  fieldClass,
  useAction,
  useBranchNames,
} from "@/inventory/inventory-ui";
import {
  amount,
  movementWords,
  signedAmount,
  stockLevel,
  whenWords,
} from "@/inventory/inventory-words";
import { useInventoryControlCentre } from "@/inventory/use-inventory-control-centre";
import { useInventoryItemDetail } from "@/inventory/use-inventory-item-detail";
import { useAppContext } from "@/lib/app-context";
import { formatMoney, toMajor } from "@/lib/currency";
import { plainStatus } from "@/lib/plain-status";
import { permissions } from "@/platform/permissions";

export const Route = createFileRoute("/items/$sku")({
  head: () => ({
    meta: [
      { title: "Item - Seramet" },
      { name: "description", content: "One item: what is in stock, and what happened to it." },
    ],
  }),
  component: ItemPage,
});

const views = [
  { key: "STOCK", label: "Stock" },
  { key: "HISTORY", label: "History" },
  { key: "USED", label: "Used in" },
] as const;

function ItemPage() {
  const { sku } = Route.useParams();
  const { hasPermission, isAllBranches } = useAppContext();
  const branchName = useBranchNames();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const detail = useInventoryItemDetail(authoritative, sku);
  const control = useInventoryControlCentre(authoritative);
  useQuietRefresh(detail.refresh, authoritative);
  const action = useAction();
  const [view, setView] = useState<(typeof views)[number]["key"]>("STOCK");
  const [category, setCategory] = useState<string | null>(null);

  const back = (
    <Link
      to="/inventory-items"
      search={{ view: "items" }}
      className="inline-flex min-h-9 items-center gap-1 justify-self-start text-[13px] font-semibold text-primary"
    >
      <ChevronLeft className="h-4 w-4" aria-hidden /> All items
    </Link>
  );
  const item = detail.data[0]?.item;
  if (!item)
    return (
      <AppShell title="Item">
        <div className="grid gap-3">
          {back}
          <Panel className="max-w-3xl">
            {detail.status === "ready" ? (
              <p className="px-4 py-10 text-center text-[13px] text-muted-foreground">
                This item isn't in this branch.
              </p>
            ) : (
              <LoadingRecords failed={detail.status === "error"} />
            )}
          </Panel>
        </div>
      </AppShell>
    );

  const unit = item.base_unit_symbol ?? "";
  const balances = detail.data.flatMap((branch) =>
    branch.balances.map((row) => ({ ...row, branchId: branch.branchId })),
  );
  const movements = detail.data
    .flatMap((branch) => branch.movements.map((row) => ({ ...row, branchId: branch.branchId })))
    .sort((a, b) =>
      String(b.occurred_at ?? b.business_date ?? "").localeCompare(
        String(a.occurred_at ?? a.business_date ?? ""),
      ),
    );
  const recipes = [
    ...new Map(
      detail.data.flatMap((branch) => branch.recipes).map((row) => [row.id, row]),
    ).values(),
  ];
  const inStock = balances.reduce((sum, row) => sum + row.quantity_minor, 0);
  const valueMinor = balances.reduce((sum, row) => sum + row.total_value_minor, 0);
  const costMinor = inStock > 0 ? Math.round((valueMinor * 1_000_000) / inStock) : 0;
  const short = balances.some(
    (row) => stockLevel(row.quantity_minor, row.reorder_point_minor) !== "OK",
  );
  const categories = [
    ...new Map(
      control.data.flatMap((branch) => branch.categories).map((row) => [row.id, row.name]),
    ),
  ].sort((a, b) => a[1].localeCompare(b[1]));
  const categoryName = categories.find(([id]) => id === item.category_id)?.[1];
  const boughtIn = control.data
    .flatMap((branch) => branch.units)
    .find((row) => row.id === item.purchase_unit_id);
  const mayChange = hasPermission(permissions.inventoryAdjust);
  const facts = [
    ["Supplier", item.preferred_supplier_name ?? "None"],
    ["Bought in", boughtIn?.name ?? unit],
    ["Expiry dates", item.track_expiry ? "Yes" : "No"],
    ["Barcode", item.barcode ?? ""],
    ["Description", item.description ?? ""],
    ["SKU", item.sku ?? item.code],
  ].filter(([, value]) => value);

  return (
    <AppShell title={item.name}>
      <div className="grid gap-3">
        {back}
        <TotalsStrip
          items={[
            { label: "In stock", value: amount(inStock, unit), warn: short || inStock <= 0 },
            {
              label: unit ? `Cost of 1 ${unit}` : "Cost of one",
              value: costMinor ? formatMoney(toMajor(costMinor)) : "—",
            },
            { label: "Worth", value: formatMoney(toMajor(valueMinor)) },
          ]}
        />
        <div className="grid max-w-3xl grid-cols-2 gap-2 sm:flex">
          <ItemLinks id={item.id} />
        </div>
        <PageNote>{action.notice}</PageNote>
        <ViewChips label="What to show" views={views} value={view} onChange={setView} />
        {view === "STOCK" && (
          <>
            <PlainList
              label="Stock by store"
              emptyText="None in stock yet."
              rows={balances.map((row) => {
                const level = stockLevel(row.quantity_minor, row.reorder_point_minor);
                return {
                  id: `${row.branchId}:${row.warehouse_id}`,
                  title: row.warehouse_name,
                  sub: [
                    isAllBranches && branchName(row.branchId),
                    Number(row.reorder_point_minor ?? 0) > 0 &&
                      `Order at ${amount(row.reorder_point_minor, unit)}`,
                    Number(row.target_quantity_minor ?? 0) > 0 &&
                      `fill to ${amount(row.target_quantity_minor, unit)}`,
                    row.quantity_reserved_minor > 0 &&
                      `${amount(row.quantity_reserved_minor, unit)} reserved`,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                  right: amount(row.quantity_minor, unit),
                  status: level === "OK" ? null : <LevelStatus level={level} />,
                };
              })}
            />
            <Panel className="max-w-3xl px-4 py-2">
              <dl className="divide-y divide-border text-[13px]">
                <div className="flex min-h-11 items-center justify-between gap-3">
                  <dt className="text-muted-foreground">Category</dt>
                  <dd className="flex items-center gap-3 font-semibold">
                    {categoryName ?? (control.data.length ? "None" : "")}
                    {mayChange && control.data.length > 0 && (
                      <Btn
                        aria-label="Change category"
                        onClick={() => {
                          action.clear();
                          setCategory(categoryName ? (item.category_id ?? "") : "");
                        }}
                      >
                        Change
                      </Btn>
                    )}
                  </dd>
                </div>
                {facts.map(([label, value]) => (
                  <div key={label} className="flex justify-between gap-3 py-2.5">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="text-right font-semibold [overflow-wrap:anywhere]">{value}</dd>
                  </div>
                ))}
              </dl>
            </Panel>
          </>
        )}
        {view === "HISTORY" && (
          <PlainList
            label="History"
            emptyText="Nothing has happened yet."
            rows={movements.map((row) => ({
              id: row.id,
              title: movementWords(row.movement_type),
              sub: [
                whenWords(row.occurred_at ?? row.business_date),
                balances.find((store) => store.warehouse_id === row.warehouse_id)?.warehouse_name,
                row.reason && plainStatus(row.reason),
                row.total_cost_minor ? formatMoney(toMajor(Math.abs(row.total_cost_minor))) : "",
              ]
                .filter(Boolean)
                .join(" · "),
              right: signedAmount(row.quantity_minor, unit),
            }))}
          />
        )}
        {view === "USED" && (
          <PlainList
            label="Used in"
            emptyText="No recipe uses it."
            rows={recipes.map((recipe) => ({
              id: recipe.id,
              title: recipe.name,
              sub: `Makes ${amount(recipe.yield_quantity_minor, recipe.yield_unit_symbol)}`,
              right: amount(recipe.quantity_minor, recipe.component_unit_symbol ?? unit),
            }))}
          />
        )}
      </div>
      {category !== null && (
        <FormDialog
          title="Change category"
          submit="Save"
          busy={action.busy}
          problem={action.problem}
          ready={category !== (categoryName ? item.category_id : "")}
          onClose={() => setCategory(null)}
          onSubmit={() =>
            void action
              .run(async () => {
                await control.command(
                  `/api/seramet/inventory/items/${encodeURIComponent(item.id)}/category`,
                  { categoryId: category || null },
                );
                await detail.refresh();
              }, "Category changed.")
              .then((saved) => saved && setCategory(null))
          }
        >
          <Field label={`Category of ${item.name}`}>
            <select
              className={fieldClass}
              value={category}
              onChange={(event) => setCategory(event.target.value)}
            >
              <option value="">None</option>
              {categories.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </Field>
          <Link to="/categories" className="text-[13px] font-semibold text-primary underline">
            Add or edit categories
          </Link>
        </FormDialog>
      )}
    </AppShell>
  );
}
