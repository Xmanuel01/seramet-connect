import { plainStatus } from "@/lib/plain-status";
import { formatMoney, toMajor } from "@/lib/currency";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordFacts, RecordList } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { quantityInput } from "@/cookbook/scaling";
import { QUANTITY_SCALE } from "@/inventory/quantity";
import {
  type ProductionBatchRow,
  type ProductionRecipeOption,
  type ProductionStationOption,
  type ProductionWarehouseOption,
  useProductionControlCentre,
} from "@/inventory/use-production-control-centre";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { permissions } from "@/platform/permissions";

const views = [
  { key: "OPEN", label: "Open" },
  { key: "DONE", label: "Done" },
] as const;

const runWords: Record<ProductionBatchRow["status"], string> = {
  PLANNED: "Planned",
  IN_PROGRESS: "Being made",
  COMPLETED: "Done",
  CANCELLED: "Cancelled",
};

export const Route = createFileRoute("/production")({
  head: () => ({
    meta: [
      { title: "Production - Seramet" },
      {
        name: "description",
        content: "Plan what the kitchen makes in bulk and record what came out.",
      },
    ],
  }),
  component: Production,
});

function Production() {
  const { activeTenantId, branchId, currentUser, isAllBranches } = useAppContext();
  return (
    <ProductionWorkspace key={`${activeTenantId}:${branchId}:${currentUser.id}:${isAllBranches}`} />
  );
}

function ProductionWorkspace() {
  const {
    branchId,
    branchLabel,
    branchRecords,
    currency,
    currentUser,
    hasPermission,
    isAllBranches,
  } = useAppContext();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const control = useProductionControlCentre(authoritative);
  const [planOpen, setPlanOpen] = useState(false);
  const [view, setView] = useState<(typeof views)[number]["key"]>("OPEN");
  const [openId, setOpenId] = useState("");
  const [completion, setCompletion] = useState<ProductionBatchRow | null>(null);
  const [cancellation, setCancellation] = useState<ProductionBatchRow | null>(null);
  const [notice, setNotice] = useState("");
  /** Why the last press didn't work; shown inside the dialog it was pressed in. */
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const actionLock = useRef(false);
  const planIntent = useRef("");

  const branchNames = useMemo(
    () => new Map(branchRecords.map((branch) => [branch.id, branch.name])),
    [branchRecords],
  );
  const activeData = control.data.find((row) => row.branchId === branchId);
  const rows = useMemo(
    () =>
      control.data
        .flatMap((row) => row.production.batches)
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    [control.data],
  );
  const todayRows = rows.filter((row) => {
    const businessDate = control.data.find(
      (branch) => branch.branchId === row.branch_id,
    )?.businessDate;
    return businessDate === row.business_date && row.status !== "CANCELLED";
  });
  const completedToday = todayRows.filter((row) => row.status === "COMPLETED");
  const outputValueMinor = completedToday.reduce(
    (sum, row) => sum + Number(row.output_value_minor ?? 0),
    0,
  );
  const inProgress = rows.filter((row) => row.status === "IN_PROGRESS").length;

  const canPlan = authoritative && !isAllBranches && hasPermission(permissions.productionPlan);
  const readyToPlan =
    control.status === "ready" &&
    Boolean(activeData?.production.recipes.length) &&
    Boolean(activeData?.production.warehouses.length);
  const canStart =
    control.status === "ready" &&
    authoritative &&
    !isAllBranches &&
    hasPermission(permissions.productionStart);
  const canComplete =
    control.status === "ready" &&
    authoritative &&
    !isAllBranches &&
    hasPermission(permissions.productionComplete);
  const canCancel =
    control.status === "ready" &&
    authoritative &&
    !isAllBranches &&
    hasPermission(permissions.productionAdjust);

  const run = async (operation: () => Promise<unknown>, success: string) => {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    setNotice("");
    setProblem("");
    try {
      await operation();
      setNotice(success);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "That didn't work. Try again.");
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  };

  const startBatch = (batch: ProductionBatchRow) =>
    run(
      () =>
        control.command(`/api/seramet/production/batches/${encodeURIComponent(batch.id)}/start`),
      `${batch.recipe_name} started.`,
    );

  const isOpen = (row: ProductionBatchRow) => ["PLANNED", "IN_PROGRESS"].includes(row.status);
  const shown = rows.filter((row) => isOpen(row) === (view === "OPEN"));
  const amount = (value: number | null, row: ProductionBatchRow) =>
    value === null ? "" : `${formatQuantity(value)} ${row.unit_symbol ?? ""}`.trim();
  const made = (row: ProductionBatchRow) =>
    amount(
      row.status === "COMPLETED" ? row.actual_output_quantity_minor : row.planned_quantity_minor,
      row,
    );
  const today = (row: ProductionBatchRow) =>
    control.data.find((branch) => branch.branchId === row.branch_id)?.businessDate ===
    row.business_date;
  const day = (row: ProductionBatchRow) =>
    today(row) ? "Today" : formatDate(`${row.business_date}T12:00:00Z`);
  const status = (row: ProductionBatchRow) => (
    <Status
      className={
        row.status === "COMPLETED"
          ? "bg-success-soft text-success"
          : row.status === "IN_PROGRESS"
            ? "bg-info-soft text-info"
            : undefined
      }
    >
      {runWords[row.status]}
    </Status>
  );
  const loading = control.data.length ? false : control.status === "error" ? "failed" : true;

  return (
    <AppShell title="Production">
      <div className="grid gap-3">
        <TotalsStrip
          items={[
            { label: "Today", value: todayRows.length },
            { label: "Being made", value: inProgress },
            { label: "Made today", value: formatMoneyMinor(outputValueMinor, currency) },
          ]}
          loading={loading}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ViewChips
            label="Which runs"
            views={views}
            value={view}
            onChange={(next) => {
              setView(next);
              setOpenId("");
            }}
          />
          <div className="grid grid-cols-2 gap-2 max-sm:w-full sm:flex">
            <Btn
              className="sm:order-2"
              variant="primary"
              disabled={!canPlan || busy}
              onClick={() => {
                planIntent.current = crypto.randomUUID();
                setProblem("");
                setPlanOpen(true);
              }}
            >
              New run
            </Btn>
            <Btn
              disabled={!shown.length}
              onClick={() => printProductionSheet(shown, branchNames, branchLabel)}
            >
              Print
            </Btn>
          </div>
        </div>
        {(notice || problem || control.error || !authoritative || isAllBranches) && (
          <p role="status" className="text-[13px] font-medium">
            {notice ||
              problem ||
              control.error ||
              (isAllBranches
                ? "Choose one branch to start or plan a run."
                : "No connection. Check the internet.")}
          </p>
        )}
        <RecordList
          label="Production runs"
          one="run"
          rows={shown}
          name={(row) => row.output_item_name}
          nameLabel="What"
          openId={openId}
          onOpen={(id) => {
            setNotice("");
            setProblem("");
            setOpenId(id);
          }}
          columns={[
            { label: view === "DONE" ? "Made" : "Make", cell: made },
            { label: "Store", cell: (row) => row.warehouse_name },
            { label: "Day", cell: day },
            { label: "Status", cell: status },
          ]}
          phone={(row) => ({
            title: row.output_item_name,
            sub: [
              made(row),
              row.warehouse_name,
              !today(row) && day(row),
              isAllBranches && branchNames.get(row.branch_id),
            ]
              .filter(Boolean)
              .join(" · "),
            amount: "",
            status: status(row),
          })}
          heading={(row) => ({
            title: row.output_item_name,
            description: row.recipe_name === row.output_item_name ? "" : row.recipe_name,
          })}
          emptyText={view === "DONE" ? "No runs here." : "Nothing planned."}
          loading={loading}
          notice={notice || problem}
          sheetHidden={Boolean(completion || cancellation)}
          details={(row) => (
            <RecordFacts
              facts={[
                ["Planned", amount(row.planned_quantity_minor, row)],
                ["Made", amount(row.actual_output_quantity_minor, row)],
                [
                  "Difference",
                  row.yield_variance_bps === null
                    ? undefined
                    : `${row.yield_variance_bps > 0 ? "+" : ""}${(row.yield_variance_bps / 100).toFixed(1)}%`,
                ],
                [
                  "Value",
                  row.status === "COMPLETED"
                    ? formatMoneyMinor(row.output_value_minor, currency)
                    : undefined,
                ],
                ["Store", row.warehouse_name],
                ["Day", day(row)],
                ["Started", row.started_at ? formatDateTime(row.started_at) : undefined],
                ["Branch", isAllBranches ? branchNames.get(row.branch_id) : undefined],
              ]}
            />
          )}
          actions={(row) =>
            isOpen(row) ? (
              <div className="grid gap-2">
                {row.linked_prep_id ? (
                  <Link
                    to="/prep"
                    className="grid min-h-11 place-items-center rounded-md bg-primary text-[13px] font-semibold text-primary-foreground md:min-h-9"
                  >
                    Open in Prep
                  </Link>
                ) : row.status === "PLANNED" ? (
                  <Btn
                    variant="primary"
                    disabled={!canStart || busy}
                    onClick={() => void startBatch(row)}
                  >
                    Start
                  </Btn>
                ) : (
                  <Btn
                    variant="primary"
                    disabled={!canComplete || busy}
                    onClick={() => {
                      setProblem("");
                      setCompletion(row);
                    }}
                  >
                    Finish
                  </Btn>
                )}
                {/* Once started, what was used has to be recorded, so only a planned run can go. */}
                {row.status === "PLANNED" && (
                  <Btn
                    variant="danger"
                    disabled={!canCancel || busy}
                    onClick={() => {
                      setProblem("");
                      setCancellation(row);
                    }}
                  >
                    Cancel run
                  </Btn>
                )}
              </div>
            ) : null
          }
        />
      </div>

      {planOpen && !readyToPlan && (
        <Dialog open onOpenChange={setPlanOpen}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle>Before your first run</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 text-sm">
              {control.status !== "ready" ? (
                <p>{control.error || "Still loading. Try again in a moment."}</p>
              ) : (
                <>
                  {!activeData?.production.recipes.length && (
                    <p>
                      Add a recipe for something you prepare and keep in stock.{" "}
                      <Link to="/recipes" className="text-primary underline">
                        Set up recipes
                      </Link>
                    </p>
                  )}
                  {!activeData?.production.warehouses.length && (
                    <p>
                      Add a store for this branch.{" "}
                      <Link to="/warehouses" className="text-primary underline">
                        Set up stores
                      </Link>
                    </p>
                  )}
                </>
              )}
              <Btn
                onClick={() => {
                  void control.refresh();
                }}
              >
                Check again
              </Btn>
            </div>
          </DialogContent>
        </Dialog>
      )}
      <PlanProductionDialog
        key={branchId + ":" + String(planOpen)}
        open={planOpen && readyToPlan}
        busy={busy}
        error={problem}
        recipes={activeData?.production.recipes ?? []}
        warehouses={activeData?.production.warehouses ?? []}
        stations={activeData?.production.stations ?? []}
        onOpenChange={setPlanOpen}
        onSubmit={(draft) =>
          void run(async () => {
            await control.command("/api/seramet/production/batches/plan", {
              branchId,
              warehouseId: draft.warehouseId,
              recipeVersionId: draft.recipe.active_version_id,
              outputItemId: draft.recipe.production_item_id,
              plannedQuantityMicro: toMicro(draft.quantity),
              idempotencyKey: `production-plan:${branchId}:${planIntent.current}`,
              ...(draft.stationId ? { stationId: draft.stationId } : {}),
            });
            setPlanOpen(false);
          }, `Production run planned by ${currentUser.name}.`)
        }
      />

      <CompleteProductionDialog
        key={completion?.id ?? "complete-none"}
        batch={completion}
        busy={busy}
        error={problem}
        onOpenChange={(open) => {
          if (!open) setCompletion(null);
        }}
        onSubmit={(quantity) => {
          if (!completion) return;
          void run(async () => {
            await control.command(
              `/api/seramet/production/batches/${encodeURIComponent(completion.id)}/complete`,
              { actualOutputQuantityMicro: toMicro(quantity) },
            );
            setCompletion(null);
          }, `${completion.recipe_name} done. Stock is updated.`);
        }}
      />

      <CancelProductionDialog
        key={cancellation?.id ?? "cancel-none"}
        batch={cancellation}
        busy={busy}
        error={problem}
        onOpenChange={(open) => {
          if (!open) setCancellation(null);
        }}
        onSubmit={(reason) => {
          if (!cancellation) return;
          void run(async () => {
            await control.command(
              `/api/seramet/production/batches/${encodeURIComponent(cancellation.id)}/cancel`,
              { reason },
            );
            setCancellation(null);
          }, `${cancellation.recipe_name} cancelled.`);
        }}
      />
    </AppShell>
  );
}

function PlanProductionDialog({
  open,
  busy,
  error,
  recipes,
  warehouses,
  stations,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  busy: boolean;
  error: string;
  recipes: ProductionRecipeOption[];
  warehouses: ProductionWarehouseOption[];
  stations: ProductionStationOption[];
  onOpenChange: (open: boolean) => void;
  onSubmit: (draft: {
    recipe: ProductionRecipeOption;
    warehouseId: string;
    stationId: string;
    quantity: string;
  }) => void;
}) {
  const [recipeId, setRecipeId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [stationId, setStationId] = useState("");
  const [quantity, setQuantity] = useState("");
  const recipe = recipes.find((candidate) => candidate.id === recipeId) ?? recipes[0];
  const resolvedQuantity = quantity || (recipe ? quantityInput(recipe.yield_quantity_minor) : "");

  const chooseRecipe = (nextId: string) => {
    setRecipeId(nextId);
    const selected = recipes.find((candidate) => candidate.id === nextId);
    if (!selected) return;
    setQuantity(quantityInput(selected.yield_quantity_minor));
    if (
      selected.default_warehouse_id &&
      warehouses.some((warehouse) => warehouse.id === selected.default_warehouse_id)
    ) {
      setWarehouseId(selected.default_warehouse_id);
    }
  };

  const resolvedWarehouse =
    warehouses.find((row) => row.id === warehouseId)?.id ??
    warehouses.find((row) => row.id === recipe?.default_warehouse_id)?.id ??
    warehouses[0]?.id ??
    "";
  const valid = Boolean(recipe && resolvedWarehouse && Number(resolvedQuantity) > 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>New run</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <Field label="Recipe">
            <select
              className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm"
              value={recipe?.id ?? ""}
              onChange={(event) => chooseRecipe(event.target.value)}
            >
              {recipes.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name === option.output_item_name
                    ? option.name
                    : `${option.name} → ${option.output_item_name}`}
                </option>
              ))}
            </select>
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Amount to make">
              <input
                className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm"
                type="number"
                min="0.000001"
                step="0.001"
                value={resolvedQuantity}
                onChange={(event) => setQuantity(event.target.value)}
              />
            </Field>
            <Field label="Unit">
              <div className="flex h-10 items-center rounded-md border border-border bg-secondary/40 px-3 text-sm">
                {recipe?.yield_unit_symbol ?? recipe?.yield_unit_id ?? "—"}
              </div>
            </Field>
          </div>
          <Field label="Store">
            <select
              className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm"
              value={resolvedWarehouse}
              onChange={(event) => setWarehouseId(event.target.value)}
            >
              {warehouses.map((warehouse) => (
                <option key={warehouse.id} value={warehouse.id}>
                  {warehouse.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Station">
            <select
              className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm"
              value={stationId}
              onChange={(event) => setStationId(event.target.value)}
            >
              <option value="">No station</option>
              {stations.map((station) => (
                <option key={station.id} value={station.id}>
                  {station.name}
                </option>
              ))}
            </select>
          </Field>
          {error && (
            <p role="alert" className="text-[13px] font-medium text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Btn disabled={busy} onClick={() => onOpenChange(false)}>
              Cancel
            </Btn>
            <Btn
              variant="primary"
              disabled={busy || !valid}
              onClick={() =>
                recipe &&
                onSubmit({
                  recipe,
                  warehouseId: resolvedWarehouse,
                  stationId,
                  quantity: resolvedQuantity,
                })
              }
            >
              Add
            </Btn>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function CompleteProductionDialog({
  batch,
  busy,
  error,
  onOpenChange,
  onSubmit,
}: {
  batch: ProductionBatchRow | null;
  busy: boolean;
  error: string;
  onOpenChange: (open: boolean) => void;
  onSubmit: (quantity: string) => void;
}) {
  const [quantity, setQuantity] = useState(
    batch ? quantityInput(batch.planned_quantity_minor) : "",
  );
  return (
    <Dialog open={Boolean(batch)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Finish {batch?.output_item_name}</DialogTitle>
        </DialogHeader>
        {batch && (
          <div className="space-y-4">
            <Field
              label={`How much was made?${batch.unit_symbol ? ` (${batch.unit_symbol})` : ""}`}
            >
              <input
                className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm"
                type="number"
                min="0.000001"
                step="0.001"
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
              />
            </Field>
            <p className="text-[13px] text-muted-foreground">
              The ingredients come out of stock. You can't undo this.
            </p>
            {error && (
              <p role="alert" className="text-[13px] font-medium text-danger">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Btn disabled={busy} onClick={() => onOpenChange(false)}>
                Back
              </Btn>
              <Btn
                variant="primary"
                disabled={busy || !(Number(quantity) > 0)}
                onClick={() => onSubmit(quantity)}
              >
                Finish and update stock
              </Btn>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function CancelProductionDialog({
  batch,
  busy,
  error,
  onOpenChange,
  onSubmit,
}: {
  batch: ProductionBatchRow | null;
  busy: boolean;
  error: string;
  onOpenChange: (open: boolean) => void;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <Dialog open={Boolean(batch)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Cancel {batch?.output_item_name}?</DialogTitle>
        </DialogHeader>
        {batch && (
          <div className="space-y-4">
            <Field label="Why?">
              <textarea
                className="min-h-24 w-full rounded-md border border-border bg-background p-3 text-sm"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </Field>
            {error && (
              <p role="alert" className="text-[13px] font-medium text-danger">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Btn disabled={busy} onClick={() => onOpenChange(false)}>
                Back
              </Btn>
              <Btn
                variant="primary"
                disabled={busy || reason.trim().length < 2}
                onClick={() => onSubmit(reason.trim())}
              >
                Cancel run
              </Btn>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[12px] font-semibold">{label}</span>
      {children}
    </label>
  );
}

function toMicro(value: string) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error("Enter an amount above zero.");
  }
  const scaled = Math.round(number * QUANTITY_SCALE);
  if (!Number.isSafeInteger(scaled) || scaled <= 0) {
    throw new Error("That amount is too large.");
  }
  return scaled;
}

function formatQuantity(value: number) {
  return (Number(value) / QUANTITY_SCALE).toLocaleString(undefined, {
    maximumFractionDigits: 3,
  });
}

function formatMoneyMinor(value: number, currency: string) {
  return formatMoney(toMajor(Number(value), currency), currency);
}

const formatDate = (value: string) =>
  new Date(value).toLocaleDateString([], { day: "numeric", month: "short", timeZone: "UTC" });

function formatDateTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function shortId(value: string) {
  return value.length > 12 ? `${value.slice(0, 8)}…` : value;
}

function printProductionSheet(
  rows: ProductionBatchRow[],
  branchNames: Map<string, string>,
  branchLabel: string,
) {
  const printable = window.open("", "_blank", "width=1000,height=760");
  if (!printable) return;
  printable.opener = null;
  const body = rows
    .slice(0, 100)
    .map(
      (row) => `<tr>
        <td>${escapeHtml(shortId(row.id))}</td>
        <td>${escapeHtml(branchNames.get(row.branch_id) ?? row.branch_id)}</td>
        <td>${escapeHtml(row.output_item_name)}</td>
        <td>${escapeHtml(formatQuantity(row.planned_quantity_minor))} ${escapeHtml(row.unit_symbol ?? "")}</td>
        <td>${row.actual_output_quantity_minor === null ? "—" : escapeHtml(formatQuantity(row.actual_output_quantity_minor))}</td>
        <td>${escapeHtml(plainStatus(row.status))}</td>
        <td>${escapeHtml(row.business_date)}</td>
      </tr>`,
    )
    .join("");
  printable.document.write(`<!doctype html>
<html><head><title>Seramet Production Sheet</title>
<style>
body{font-family:Arial,sans-serif;padding:28px;color:#111}h1{font-size:20px;margin:0}p{color:#555;font-size:12px}
table{width:100%;border-collapse:collapse;margin-top:18px;font-size:11px}th,td{border:1px solid #bbb;padding:7px;text-align:left}
th{background:#f3f3f3}@media print{body{padding:0}}
</style></head><body>
<h1>Production</h1>
<p>${escapeHtml(branchLabel)} · Printed ${escapeHtml(new Date().toLocaleString())}</p>
<table><thead><tr><th>Run</th><th>Branch</th><th>Item</th><th>Planned</th><th>Produced</th><th>Status</th><th>Business date</th></tr></thead>
<tbody>${body}</tbody></table>
<script>window.onload=()=>{window.print();}</script>
</body></html>`);
  printable.document.close();
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => {
    const replacements: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    };
    return replacements[character] ?? character;
  });
}
