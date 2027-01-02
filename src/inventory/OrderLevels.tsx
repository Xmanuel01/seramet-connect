import { useState } from "react";
import { TotalsStrip } from "@/components/app/page-parts";
import { RecordFacts, RecordList, RecordSearch } from "@/components/app/RecordList";
import { Btn } from "@/components/app/ui";
import { quantityInput } from "@/cookbook/scaling";
import { useQuietRefresh } from "@/hooks/use-quiet-refresh";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import {
  BranchField,
  Field,
  FormDialog,
  LevelStatus,
  PageNote,
  fieldClass,
  openStores,
  useAction,
} from "@/inventory/inventory-ui";
import { amount, amountToBuy, stockLevel, typedAmount } from "@/inventory/inventory-words";
import { useInventoryOperations, type ParPolicyRow } from "@/inventory/use-inventory-operations";
import { useAppContext } from "@/lib/app-context";
import { formatMoney, toMajor } from "@/lib/currency";
import { matchesSearch } from "@/lib/matches-search";
import { permissions } from "@/platform/permissions";

type LevelRow = ParPolicyRow & { id: string; branchId: string; buy: number };
const order = { OUT: 0, LOW: 1, OK: 2 };

export function OrderLevels() {
  const { hasPermission } = useAppContext();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const operations = useInventoryOperations(authoritative);
  useQuietRefresh(operations.refresh, authoritative);
  const action = useAction();
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState("");
  const [editing, setEditing] = useState<LevelRow | "new" | null>(null);
  const mayChange = authoritative && hasPermission(permissions.inventoryCostControlManage);

  const levelOf = (row: ParPolicyRow) => stockLevel(row.available_minor, row.reorder_point_minor);
  const rows: LevelRow[] = operations.data
    .flatMap((branch) =>
      branch.parPolicies.map((row) => ({
        ...row,
        id: `${row.warehouse_id}:${row.inventory_item_id}`,
        branchId: branch.branchId,
        buy: amountToBuy({
          available: row.available_minor,
          orderAt: row.reorder_point_minor,
          fillTo: row.target_quantity_minor,
        }),
      })),
    )
    .sort(
      (a, b) =>
        Number(b.buy > 0) - Number(a.buy > 0) ||
        order[levelOf(a)] - order[levelOf(b)] ||
        a.item_name.localeCompare(b.item_name),
    );
  const shown = rows.filter((row) =>
    matchesSearch(search, [row.item_name, row.sku, row.code, row.warehouse_name]),
  );
  const buying = rows.filter((row) => row.buy > 0);
  const severalStores = new Set(rows.map((row) => row.warehouse_id)).size > 1;
  const levels = (row: LevelRow) =>
    row.target_quantity_minor || row.reorder_point_minor
      ? [
          `Order at ${amount(row.reorder_point_minor, row.unit_symbol)}`,
          `fill to ${amount(row.target_quantity_minor, row.unit_symbol)}`,
        ].join(" · ")
      : "No level yet";
  const loading = operations.data.length
    ? false
    : operations.status === "error" || operations.control.status === "error"
      ? "failed"
      : true;

  return (
    <>
      <TotalsStrip
        items={[
          { label: "To buy", value: buying.length, warn: buying.length > 0 },
          {
            label: "Out",
            value: rows.filter((row) => levelOf(row) === "OUT").length,
            warn: rows.some((row) => levelOf(row) === "OUT"),
          },
          {
            label: "Cost to buy",
            value: formatMoney(
              toMajor(buying.reduce((sum, row) => sum + Number(row.suggested_value_minor), 0)),
            ),
          },
        ]}
        loading={loading}
      />
      <div className="flex min-w-0 items-center gap-2">
        <RecordSearch
          label="order levels"
          placeholder="Search item"
          value={search}
          onChange={setSearch}
        />
        {mayChange && (
          <Btn
            variant="primary"
            disabled={operations.control.status !== "ready"}
            onClick={() => {
              action.clear();
              setEditing("new");
            }}
          >
            Set a level
          </Btn>
        )}
      </div>
      <PageNote>
        {action.notice || action.problem || operations.error || operations.control.error}
      </PageNote>
      <RecordList
        label="Order levels"
        one="item"
        rows={shown}
        name={(row) => row.item_name}
        openId={openId}
        onOpen={(id) => {
          action.clear();
          setOpenId(id);
        }}
        columns={[
          ...(severalStores
            ? [{ label: "Store", cell: (row: LevelRow) => row.warehouse_name }]
            : []),
          {
            label: "In stock",
            right: true,
            cell: (row) => amount(row.available_minor, row.unit_symbol),
          },
          {
            label: "Order at",
            right: true,
            cell: (row) => amount(row.reorder_point_minor, row.unit_symbol),
          },
          {
            label: "Fill to",
            right: true,
            cell: (row) => amount(row.target_quantity_minor, row.unit_symbol),
          },
          {
            label: "Buy",
            right: true,
            cell: (row) => (row.buy ? amount(row.buy, row.unit_symbol) : ""),
          },
          { label: "Level", cell: (row) => <LevelStatus level={levelOf(row)} /> },
        ]}
        phone={(row) => ({
          title: row.item_name,
          sub: [severalStores && row.warehouse_name, levels(row)].filter(Boolean).join(" · "),
          amount: row.buy
            ? `Buy ${amount(row.buy, row.unit_symbol)}`
            : amount(row.available_minor, row.unit_symbol),
          status: <LevelStatus level={levelOf(row)} />,
        })}
        heading={(row) => ({ title: row.item_name, description: row.warehouse_name })}
        emptyText={rows.length ? "No items here." : "No items yet."}
        loading={loading}
        notice={action.notice || action.problem}
        sheetHidden={Boolean(editing)}
        details={(row) => (
          <RecordFacts
            facts={[
              ["In stock", amount(row.available_minor, row.unit_symbol)],
              ["Buy", row.buy ? amount(row.buy, row.unit_symbol) : undefined],
              [
                "Cost to buy",
                row.buy && row.suggested_value_minor
                  ? formatMoney(toMajor(Number(row.suggested_value_minor)))
                  : undefined,
              ],
              ["Order at", amount(row.reorder_point_minor, row.unit_symbol)],
              ["Fill to", amount(row.target_quantity_minor, row.unit_symbol)],
              [
                "Most",
                row.maximum_quantity_minor === null
                  ? undefined
                  : amount(row.maximum_quantity_minor, row.unit_symbol),
              ],
              ["Supplier", row.preferred_supplier_name ?? undefined],
            ]}
          />
        )}
        actions={(row) =>
          mayChange ? (
            <Btn
              variant="primary"
              disabled={action.busy}
              onClick={() => {
                action.clear();
                setEditing(row);
              }}
            >
              Change level
            </Btn>
          ) : null
        }
      />
      {mayChange && rows.length > 0 && (
        <Btn
          variant="ghost"
          className="justify-self-center"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              await operations.control.recalculate();
              await operations.refresh({ quiet: true });
            }, "Working it out. This can take a minute.")
          }
        >
          Work out again
        </Btn>
      )}
      {editing && (
        <LevelForm
          key={editing === "new" ? "new" : editing.id}
          row={editing === "new" ? null : editing}
          rows={rows}
          branches={operations.control.data}
          busy={action.busy}
          problem={action.problem}
          onClose={() => setEditing(null)}
          onSave={async (body) => {
            const saved = await action.run(
              () => operations.command("/api/seramet/inventory/par-policies", body),
              "Level saved.",
            );
            if (saved) setEditing(null);
          }}
        />
      )}
    </>
  );
}

function LevelForm({
  row,
  rows,
  branches,
  busy,
  problem,
  onClose,
  onSave,
}: {
  row: LevelRow | null;
  /** The levels already set, so choosing an item shows its own. */
  rows: readonly LevelRow[];
  branches: ReturnType<typeof useInventoryOperations>["control"]["data"];
  busy: boolean;
  problem: string;
  onClose: () => void;
  onSave: (body: Record<string, unknown>) => Promise<void>;
}) {
  const [branchId, setBranchId] = useState(row?.branchId ?? branches[0]?.branchId ?? "");
  const branch = branches.find((candidate) => candidate.branchId === branchId);
  const stores = openStores(branch?.warehouses);
  const [storeId, setStoreId] = useState(row?.warehouse_id ?? stores[0]?.id ?? "");
  const [itemId, setItemId] = useState(row?.inventory_item_id ?? "");
  const [levels, setLevels] = useState(() => levelsOf(row));
  const set = (change: Partial<typeof levels>) => setLevels((value) => ({ ...value, ...change }));
  const choose = (nextStore: string, nextItem: string) => {
    setStoreId(nextStore);
    setItemId(nextItem);
    setLevels(
      levelsOf(
        rows.find(
          (known) => known.warehouse_id === nextStore && known.inventory_item_id === nextItem,
        ) ?? null,
      ),
    );
  };
  const unit =
    row?.unit_symbol ?? branch?.items.find((item) => item.id === itemId)?.base_unit_symbol ?? "";
  const inUnit = (label: string) => (unit ? `${label} (${unit})` : label);

  const orderAt = typedAmount(levels.orderAt);
  const fillTo = typedAmount(levels.fillTo);
  const least = typedAmount(levels.least || "0");
  const safety = typedAmount(levels.safety || "0");
  const most = levels.most.trim() ? typedAmount(levels.most) : undefined;
  const hint =
    orderAt !== null && fillTo !== null && fillTo < orderAt
      ? "Fill to has to be at least Order at."
      : most != null && least !== null && most < least
        ? "Most has to be at least Least."
        : "";
  const ready =
    Boolean(branchId && storeId && itemId) &&
    orderAt !== null &&
    fillTo !== null &&
    least !== null &&
    safety !== null &&
    most !== null &&
    !hint;
  const box = (key: "orderAt" | "fillTo" | "least" | "most" | "safety") => (
    <input
      inputMode="decimal"
      autoComplete="off"
      className={`${fieldClass} num`}
      value={levels[key]}
      onChange={(event) => set({ [key]: event.target.value })}
    />
  );

  return (
    <FormDialog
      title={row ? `${row.item_name}, ${row.warehouse_name}` : "Set a level"}
      submit="Save"
      busy={busy}
      problem={problem || hint}
      ready={ready}
      onClose={onClose}
      onSubmit={() =>
        void onSave({
          branchId,
          warehouseId: storeId,
          inventoryItemId: itemId,
          minimumQuantityMicro: least,
          reorderPointMicro: orderAt,
          targetQuantityMicro: fillTo,
          ...(most === undefined ? {} : { maximumQuantityMicro: most }),
          safetyStockMicro: safety,
          recommendationMode: levels.mode,
        })
      }
    >
      {!row && (
        <>
          <BranchField
            branchIds={branches.map((candidate) => candidate.branchId)}
            value={branchId}
            onChange={(next) => {
              setBranchId(next);
              choose(
                openStores(branches.find((candidate) => candidate.branchId === next)?.warehouses)[0]
                  ?.id ?? "",
                "",
              );
            }}
          />
          <Field label="Item">
            <select
              className={fieldClass}
              value={itemId}
              onChange={(event) => choose(storeId, event.target.value)}
            >
              <option value="">Choose</option>
              {(branch?.items ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Store">
            <select
              className={fieldClass}
              value={storeId}
              onChange={(event) => choose(event.target.value, itemId)}
            >
              {stores.map((store) => (
                <option key={store.id} value={store.id}>
                  {store.name}
                </option>
              ))}
            </select>
          </Field>
        </>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label={inUnit("Order at")}>{box("orderAt")}</Field>
        <Field label={inUnit("Fill to")}>{box("fillTo")}</Field>
      </div>
      <details>
        <summary className="min-h-9 cursor-pointer content-center text-[13px] font-semibold">
          More
        </summary>
        <div className="grid grid-cols-3 gap-3 pt-1">
          <Field label="Least">{box("least")}</Field>
          <Field label="Most">{box("most")}</Field>
          <Field label="Safety stock">{box("safety")}</Field>
        </div>
      </details>
    </FormDialog>
  );
}

const levelsOf = (row: ParPolicyRow | null) => ({
  orderAt: row ? quantityInput(row.reorder_point_minor) : "",
  fillTo: row ? quantityInput(row.target_quantity_minor) : "",
  least: row?.minimum_quantity_minor ? quantityInput(row.minimum_quantity_minor) : "",
  most: row && row.maximum_quantity_minor !== null ? quantityInput(row.maximum_quantity_minor) : "",
  safety: row?.safety_stock_minor ? quantityInput(row.safety_stock_minor) : "",
  mode: row?.recommendation_mode ?? "RECOMMEND",
});
