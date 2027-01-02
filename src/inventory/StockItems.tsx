import { Link, useNavigate } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { TotalsStrip, useWideScreen } from "@/components/app/page-parts";
import { RecordFacts, RecordList, RecordSearch } from "@/components/app/RecordList";
import { buttonClass } from "@/components/app/button-class";
import { Btn } from "@/components/app/ui";
import { useQuietRefresh } from "@/hooks/use-quiet-refresh";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { InventoryImport } from "@/inventory/InventoryImport";
import {
  Field,
  FormDialog,
  LevelStatus,
  PageNote,
  fieldClass,
  openStores,
  useAction,
  useBranchNames,
} from "@/inventory/inventory-ui";
import { amount, codeFrom, stockLevel, type StockLevel } from "@/inventory/inventory-words";
import {
  useInventoryControlCentre,
  type InventoryBranchPayload,
} from "@/inventory/use-inventory-control-centre";
import { useStockByStore } from "@/inventory/use-stock-by-store";
import { useAppContext } from "@/lib/app-context";
import { downloadCsv } from "@/lib/csv-download";
import { formatMoney, toMajor } from "@/lib/currency";
import { matchesSearch } from "@/lib/matches-search";
import { permissions } from "@/platform/permissions";

type StockItem = {
  id: string;
  sku: string;
  name: string;
  categoryId: string;
  categoryName: string;
  supplier: string;
  unit: string;
  quantity: number;
  costMinor: number;
  valueMinor: number;
  level: StockLevel;
};

const PAGE = 50;
const noCategory = "none";

export function StockItems({ openCategory }: { openCategory: string }) {
  const { hasPermission, isAllBranches } = useAppContext();
  const navigate = useNavigate();
  const branchName = useBranchNames();
  const wide = useWideScreen(1024);
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const control = useInventoryControlCentre(authoritative);
  const stock = useStockByStore(
    authoritative,
    control.data.map((branch) => branch.branchId).join("|"),
    control.headers,
  );
  useQuietRefresh(
    () => Promise.all([control.refresh({ quiet: true }), stock.refresh()]),
    authoritative,
    { eachMinute: false },
  );
  const action = useAction();
  const [search, setSearch] = useState("");
  const [store, setStore] = useState("");
  const [category, setCategory] = useState(openCategory);
  const [level, setLevel] = useState<"" | "LOW" | "OUT">("");
  const [shownCount, setShownCount] = useState(PAGE);
  const [openId, setOpenId] = useState("");
  const [adding, setAdding] = useState(false);
  const mayChange = authoritative && hasPermission(permissions.inventoryAdjust);

  const items = useMemo(() => allItems(control.data), [control.data]);
  const suppliers = useMemo(() => new Map(items.map((item) => [item.id, item.supplier])), [items]);
  const stores = control.data
    .flatMap((branch) => openStores(branch.warehouses))
    .map((row) => ({
      id: row.id,
      label: isAllBranches ? `${row.name}, ${branchName(row.branch_id)}` : row.name,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const categories = [
    ...new Map(
      control.data.flatMap((branch) => branch.categories).map((row) => [row.id, row.name]),
    ),
  ].sort((a, b) => a[1].localeCompare(b[1]));

  const inStore: StockItem[] = store
    ? stock.rows
        .filter((row) => row.warehouse_id === store)
        .map((row) => ({
          id: row.item_id,
          sku: row.sku ?? row.code,
          name: row.name,
          categoryId: row.category_name ? (row.category_id ?? "") : "",
          categoryName: row.category_name ?? "",
          supplier: suppliers.get(row.item_id) ?? "",
          unit: row.unit_symbol ?? "",
          quantity: row.quantity_minor,
          costMinor: row.average_unit_cost_minor,
          valueMinor: row.total_value_minor,
          level: stockLevel(row.quantity_minor, row.reorder_point_minor),
        }))
    : items;
  const found = inStore.filter(
    (item) =>
      matchesSearch(search, [item.name, item.sku, item.categoryName, item.supplier]) &&
      (!category || (item.categoryId || noCategory) === category) &&
      (!level || item.level === level),
  );
  const shown = found.slice(0, shownCount);
  const narrow = (change: () => void) => {
    change();
    setShownCount(PAGE);
    setOpenId("");
  };
  const loading =
    !control.data.length || (store && stock.status !== "ready")
      ? control.status === "error" || stock.status === "error"
        ? "failed"
        : true
      : false;
  const cost = (item: StockItem) => (item.costMinor ? formatMoney(toMajor(item.costMinor)) : "");

  const importButton = authoritative && (
    <InventoryImport
      onPublished={() => {
        void control.refresh();
        void stock.refresh();
      }}
    />
  );
  const exportButton = (
    <Btn
      disabled={!found.length || stock.status !== "ready"}
      onClick={() => {
        const wanted = new Set(found.map((item) => item.id));
        downloadCsv(`seramet-stock-${new Date().toISOString().slice(0, 10)}.csv`, [
          [
            "branch",
            "store",
            "sku",
            "item",
            "category",
            "supplier",
            "unit",
            "on_hand",
            "reserved",
            "available",
            "order_at",
            "fill_to",
            "unit_cost",
            "worth",
          ],
          ...stock.rows
            .filter((row) => wanted.has(row.item_id) && (!store || row.warehouse_id === store))
            .map((row) => [
              branchName(row.branchId),
              row.warehouse_name,
              row.sku ?? row.code,
              row.name,
              row.category_name ?? "",
              suppliers.get(row.item_id) ?? "",
              row.unit_symbol ?? "",
              row.quantity_minor / 1_000_000,
              row.quantity_reserved_minor / 1_000_000,
              row.quantity_available_minor / 1_000_000,
              row.reorder_point_minor / 1_000_000,
              row.target_quantity_minor / 1_000_000,
              toMajor(row.average_unit_cost_minor),
              toMajor(row.total_value_minor),
            ]),
        ]);
      }}
    >
      Export
    </Btn>
  );

  return (
    <>
      <TotalsStrip
        items={[
          { label: "Items", value: inStore.length },
          {
            label: "Worth",
            value: formatMoney(
              toMajor(inStore.reduce((sum, item) => sum + Number(item.valueMinor), 0)),
            ),
          },
          {
            label: "Low or out",
            value: inStore.filter((item) => item.level !== "OK").length,
            warn: inStore.some((item) => item.level !== "OK"),
          },
        ]}
        loading={loading}
      />
      <div className="flex min-w-0 items-center gap-2">
        <RecordSearch
          label="items"
          placeholder="Search item"
          value={search}
          onChange={(value) => narrow(() => setSearch(value))}
        />
        {mayChange && (
          <Btn
            variant="primary"
            aria-label="New item"
            disabled={control.status !== "ready"}
            onClick={() => {
              action.clear();
              setAdding(true);
            }}
          >
            <Plus className="h-4 w-4" aria-hidden /> New
          </Btn>
        )}
      </div>
      {/* Under the list on a phone. One place in the page, so turning the phone keeps an import open. */}
      <div className="flex gap-2 max-sm:order-last max-sm:justify-center">
        {importButton}
        {exportButton}
      </div>
      <div className="grid max-w-3xl grid-cols-3 gap-2">
        <select
          aria-label="Store"
          className={filterClass}
          value={store}
          onChange={(event) => narrow(() => setStore(event.target.value))}
        >
          <option value="">All stores</option>
          {stores.map((row) => (
            <option key={row.id} value={row.id}>
              {row.label}
            </option>
          ))}
        </select>
        <select
          aria-label="Category"
          className={filterClass}
          value={category}
          onChange={(event) => narrow(() => setCategory(event.target.value))}
        >
          <option value="">Categories</option>
          {categories.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
          <option value={noCategory}>No category</option>
        </select>
        <select
          aria-label="Stock level"
          className={filterClass}
          value={level}
          onChange={(event) => narrow(() => setLevel(event.target.value as typeof level))}
        >
          <option value="">Any level</option>
          <option value="LOW">Low</option>
          <option value="OUT">Out</option>
        </select>
      </div>
      <PageNote>
        {action.notice ||
          control.error ||
          (authoritative ? "" : "No connection. Check the internet.")}
      </PageNote>
      <RecordList
        label="Items"
        one="item"
        rows={shown}
        name={(item) => item.name}
        openId={openId}
        onOpen={(id) => {
          const item = shown.find((row) => row.id === id);
          // Beside the list there is room for a summary; on a phone the item opens at once.
          if (wide || !item) setOpenId(id);
          else void navigate({ to: "/items/$sku", params: { sku: item.sku } });
        }}
        columns={[
          {
            label: "Category",
            cell: (item) => item.categoryName,
            className: "text-muted-foreground",
          },
          { label: "In stock", right: true, cell: (item) => amount(item.quantity, item.unit) },
          { label: "Cost of one", right: true, cell: cost },
          { label: "Worth", right: true, cell: (item) => formatMoney(toMajor(item.valueMinor)) },
          {
            label: "Level",
            cell: (item) => (item.level === "OK" ? null : <LevelStatus level={item.level} />),
          },
        ]}
        phone={(item) => ({
          title: item.name,
          sub: [
            item.categoryName,
            cost(item) && `${cost(item)}${item.unit ? ` a ${item.unit}` : " each"}`,
          ]
            .filter(Boolean)
            .join(" · "),
          amount: amount(item.quantity, item.unit),
          status: item.level === "OK" ? null : <LevelStatus level={item.level} />,
        })}
        heading={(item) => ({ title: item.name, description: item.sku })}
        emptyText={items.length ? "No items here." : "No items yet."}
        loading={loading}
        details={(item) => (
          <RecordFacts
            facts={[
              ...stock.rows
                .filter((row) => row.item_id === item.id)
                .map(
                  (row) =>
                    [
                      isAllBranches
                        ? `${row.warehouse_name}, ${branchName(row.branchId)}`
                        : row.warehouse_name,
                      amount(row.quantity_minor, row.unit_symbol),
                    ] as const,
                ),
              ["Supplier", item.supplier],
            ]}
          />
        )}
        actions={(item) => (
          <div className="grid grid-cols-2 gap-2">
            <Link
              to="/items/$sku"
              params={{ sku: item.sku }}
              className={buttonClass("primary", "col-span-2")}
            >
              Open
            </Link>
            <ItemLinks id={item.id} />
          </div>
        )}
      />
      {found.length > shown.length && (
        <Btn className="justify-self-center" onClick={() => setShownCount((value) => value + PAGE)}>
          Show more ({found.length - shown.length} left)
        </Btn>
      )}
      {adding && (
        <NewItem
          data={control.data}
          busy={action.busy}
          problem={action.problem}
          onClose={() => setAdding(false)}
          onSave={async (body) => {
            const saved = await action.run(
              () => control.command("/api/seramet/inventory/items", body),
              `${String(body["name"])} saved.`,
            );
            if (!saved) return;
            setAdding(false);
            void stock.refresh();
          }}
        />
      )}
    </>
  );
}

/** Correct and Move, for people who may, with the item already chosen. */
export function ItemLinks({ id }: { id: string }) {
  const { hasPermission } = useAppContext();
  return (
    <>
      {hasPermission(permissions.inventoryAdjust) && (
        <Link
          to="/stock-losses"
          search={{ tab: "corrections", item: id }}
          className={buttonClass()}
        >
          Correct stock
        </Link>
      )}
      {hasPermission(permissions.inventoryTransfer) && (
        <Link to="/transfers" search={{ item: id }} className={buttonClass()}>
          Move stock
        </Link>
      )}
    </>
  );
}

const filterClass =
  "h-11 w-full min-w-0 rounded-md border border-border bg-card px-2 text-[13px] text-foreground md:h-9";

/** Each item once, its stock added up over the chosen branches. */
function allItems(data: readonly InventoryBranchPayload[]): StockItem[] {
  const byId = new Map<string, StockItem & { levels: StockLevel[] }>();
  for (const row of data.flatMap((branch) => branch.items)) {
    const level = stockLevel(row.quantity_minor, row.reorder_point_minor);
    const known = byId.get(row.id);
    if (!known) {
      byId.set(row.id, {
        id: row.id,
        sku: row.sku ?? row.code,
        name: row.name,
        categoryId: row.category_name ? (row.category_id ?? "") : "",
        categoryName: row.category_name ?? "",
        supplier: row.preferred_supplier_name ?? "",
        unit: row.base_unit_symbol ?? "",
        quantity: row.quantity_minor,
        costMinor: row.average_unit_cost_minor,
        valueMinor: row.total_value_minor,
        level,
        levels: [level],
      });
      continue;
    }
    known.quantity += row.quantity_minor;
    known.valueMinor += row.total_value_minor;
    known.levels.push(level);
    if (known.quantity > 0)
      known.costMinor = Math.round((known.valueMinor * 1_000_000) / known.quantity);
  }
  return [...byId.values()]
    .map(({ levels, ...item }) => ({
      ...item,
      // Out everywhere is out; short in any branch is low.
      level: levels.every((level) => level === "OUT")
        ? ("OUT" as const)
        : levels.some((level) => level !== "OK")
          ? ("LOW" as const)
          : ("OK" as const),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

const uniqueById = <T extends { id: string }>(rows: T[]) => [
  ...new Map(rows.map((row) => [row.id, row])).values(),
];

function NewItem({
  data,
  busy,
  problem,
  onClose,
  onSave,
}: {
  data: readonly InventoryBranchPayload[];
  busy: boolean;
  problem: string;
  onClose: () => void;
  onSave: (body: Record<string, unknown>) => Promise<void>;
}) {
  const branchName = useBranchNames();
  const units = uniqueById(data.flatMap((branch) => branch.units));
  const categories = uniqueById(data.flatMap((branch) => branch.categories));
  const suppliers = uniqueById(data.flatMap((branch) => branch.procurement.suppliers));
  const stores = data.flatMap((branch) => openStores(branch.warehouses));
  const [name, setName] = useState("");
  const [typedCode, setTypedCode] = useState<string | null>(null);
  const [unitId, setUnitId] = useState("");
  const [storeId, setStoreId] = useState(stores.length === 1 ? stores[0]!.id : "");
  const [categoryId, setCategoryId] = useState("");
  const [supplierId, setSupplierId] = useState("");
  const [boughtIn, setBoughtIn] = useState("");
  const [sku, setSku] = useState("");
  const [description, setDescription] = useState("");
  const [trackExpiry, setTrackExpiry] = useState(false);
  const code = typedCode ?? codeFrom(name);
  const unitOptions = units.map((unit) => (
    <option key={unit.id} value={unit.id}>
      {unit.name} ({unit.symbol})
    </option>
  ));

  if (!stores.length)
    return (
      <FormDialog
        title="New item"
        submit="Close"
        busy={false}
        problem=""
        ready
        onClose={onClose}
        onSubmit={onClose}
      >
        <p className="text-[13px]">
          Add a store first, so the item has somewhere to be kept.{" "}
          <Link to="/warehouses" className="font-semibold text-primary underline">
            Stores
          </Link>
        </p>
      </FormDialog>
    );

  return (
    <FormDialog
      title="New item"
      submit="Save"
      busy={busy}
      problem={problem}
      ready={Boolean(name.trim() && code.trim() && unitId && storeId)}
      onClose={onClose}
      onSubmit={() =>
        void onSave({
          code: code.trim(),
          ...(sku.trim() ? { sku: sku.trim().toUpperCase() } : {}),
          name: name.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
          baseUnitId: unitId,
          purchaseUnitId: boughtIn || unitId,
          defaultWarehouseId: storeId,
          ...(categoryId ? { categoryId } : {}),
          ...(supplierId ? { preferredSupplierId: supplierId } : {}),
          trackInventory: true,
          trackExpiry,
        })
      }
    >
      <Field label="Name">
        <input
          autoFocus
          maxLength={160}
          className={fieldClass}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Counted in">
          <select
            className={fieldClass}
            value={unitId}
            onChange={(event) => setUnitId(event.target.value)}
          >
            <option value="">Choose</option>
            {unitOptions}
          </select>
        </Field>
        <Field label="Store">
          <select
            className={fieldClass}
            value={storeId}
            onChange={(event) => setStoreId(event.target.value)}
          >
            <option value="">Choose</option>
            {stores.map((store) => (
              <option key={store.id} value={store.id}>
                {data.length > 1 ? `${store.name}, ${branchName(store.branch_id)}` : store.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Category">
          <select
            className={fieldClass}
            value={categoryId}
            onChange={(event) => setCategoryId(event.target.value)}
          >
            <option value="">None</option>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Supplier">
          <select
            className={fieldClass}
            value={supplierId}
            onChange={(event) => setSupplierId(event.target.value)}
          >
            <option value="">None</option>
            {suppliers.map((supplier) => (
              <option key={supplier.id} value={supplier.id}>
                {supplier.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <details>
        <summary className="min-h-9 cursor-pointer content-center text-[13px] font-semibold">
          More
        </summary>
        <div className="grid grid-cols-2 gap-3 pt-1">
          <Field label="Bought in">
            <select
              className={fieldClass}
              value={boughtIn}
              onChange={(event) => setBoughtIn(event.target.value)}
            >
              <option value="">The same unit</option>
              {unitOptions}
            </select>
          </Field>
          <Field label="Code">
            <input
              maxLength={40}
              className={fieldClass}
              value={code}
              onChange={(event) => setTypedCode(event.target.value.toUpperCase())}
            />
          </Field>
          <Field label="SKU">
            <input
              maxLength={40}
              className={fieldClass}
              value={sku}
              onChange={(event) => setSku(event.target.value)}
            />
          </Field>
          <Field label="Description">
            <input
              maxLength={1000}
              className={fieldClass}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </Field>
          <label className="col-span-2 flex min-h-11 items-center gap-2 text-[13px]">
            <input
              type="checkbox"
              checked={trackExpiry}
              onChange={(event) => setTrackExpiry(event.target.checked)}
              className="h-5 w-5 accent-primary"
            />
            Has an expiry date
          </label>
        </div>
      </details>
    </FormDialog>
  );
}
