import { plainStatus } from "@/lib/plain-status";
import { toMajor } from "@/lib/currency";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { CheckCircle2, Factory, Play, Plus, Printer, RefreshCw, XCircle } from "lucide-react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip } from "@/components/app/page-parts";
import { ResponsiveTable } from "@/components/app/ResponsiveTable";
import { Btn, Panel, PanelHead, Status, TD, TH } from "@/components/app/ui";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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
  const [completion, setCompletion] = useState<ProductionBatchRow | null>(null);
  const [cancellation, setCancellation] = useState<ProductionBatchRow | null>(null);
  const [notice, setNotice] = useState("");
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
    try {
      await operation();
      setNotice(success);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "That didn't work. Try again.");
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  };

  const startBatch = (batch: ProductionBatchRow) =>
    run(
      () =>
        control.command(`/api/seramet/production/batches/${encodeURIComponent(batch.id)}/start`),
      `${batch.recipe_name} production started.`,
    );

  return (
    <AppShell
      title="Production"
      subtitle={branchLabel}
      actions={
        <>
          <Btn
            disabled={!rows.length}
            onClick={() => printProductionSheet(rows, branchNames, branchLabel)}
          >
            <Printer className="h-4 w-4" /> Print sheet
          </Btn>
          <Btn disabled={!authoritative || busy} onClick={() => void control.refresh()}>
            <RefreshCw className="h-4 w-4" /> Refresh
          </Btn>
          <Btn
            title={
              !canPlan
                ? "Choose one branch, and ask the account owner if your role can plan production"
                : undefined
            }
            variant="primary"
            disabled={!canPlan || busy}
            onClick={() => {
              planIntent.current = crypto.randomUUID();
              setPlanOpen(true);
            }}
          >
            <Plus className="h-4 w-4" /> New production run
          </Btn>
        </>
      }
    >
      <TotalsStrip
        items={[
          { label: "Runs today", value: todayRows.length },
          { label: "Being made", value: inProgress },
          { label: "Value made today", value: formatMoneyMinor(outputValueMinor, currency) },
        ]}
      />

      {(notice || control.error || !authoritative || isAllBranches) && (
        <div className="mt-3 rounded-md border border-border bg-secondary/50 px-3 py-2 text-[12px] text-muted-foreground">
          {notice ||
            control.error ||
            (!authoritative
              ? "Can't reach Seramet right now. Check your connection, then refresh."
              : "Choose one branch at the top of the page to plan or start a run.")}
        </div>
      )}

      <Panel className="mt-4">
        <PanelHead title="Production runs" sub="Stock changes when a run is finished." />
        <ResponsiveTable className="w-full min-w-[860px]" phoneRow={{ end: 6, under: [1, 2] }}>
          <thead>
            <tr>
              <TH>Item</TH>
              <TH className="text-right">Planned</TH>
              <TH className="text-right">Made</TH>
              <TH className="text-right">Difference</TH>
              <TH className="text-right">Value</TH>
              <TH>Store</TH>
              <TH>Status</TH>
              <TH>Actions</TH>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="align-top hover:bg-secondary/50">
                <TD>
                  <div className="font-semibold">{row.output_item_name}</div>
                  <div className="mt-0.5 text-[12px] font-normal text-muted-foreground">
                    {[
                      row.recipe_name === row.output_item_name ? "" : row.recipe_name,
                      row.business_date,
                      isAllBranches ? (branchNames.get(row.branch_id) ?? "") : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </TD>
                <TD className="num text-right">
                  {formatQuantity(row.planned_quantity_minor)} {row.unit_symbol ?? ""}
                </TD>
                <TD
                  className="num text-right"
                  {...(row.actual_output_quantity_minor === null ? { "data-phone-empty": "" } : {})}
                >
                  {row.actual_output_quantity_minor === null
                    ? "—"
                    : `${formatQuantity(row.actual_output_quantity_minor)} ${row.unit_symbol ?? ""}`}
                </TD>
                <TD
                  className={`num text-right font-semibold ${varianceClass(row.yield_variance_bps)}`}
                >
                  {row.yield_variance_bps === null
                    ? "—"
                    : `${(row.yield_variance_bps / 100).toFixed(1)}%`}
                </TD>
                <TD className="num text-right">
                  {row.status === "COMPLETED"
                    ? formatMoneyMinor(row.output_value_minor, currency)
                    : "—"}
                </TD>
                <TD>{row.warehouse_name}</TD>
                <TD>
                  <Status>{row.status.replaceAll("_", " ")}</Status>
                  {row.started_at && (
                    <div data-phone-more className="mt-1 text-[11px] text-muted-foreground">
                      Started {formatDateTime(row.started_at)}
                    </div>
                  )}
                </TD>
                <TD>
                  <div className="flex min-w-[150px] flex-wrap gap-2">
                    {row.linked_prep_id && ["PLANNED", "IN_PROGRESS"].includes(row.status) && (
                      <Link to="/prep" className="text-[11px] font-semibold text-primary underline">
                        Manage in Prep
                      </Link>
                    )}
                    {!row.linked_prep_id && row.status === "PLANNED" && (
                      <button
                        type="button"
                        disabled={!canStart || busy}
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-primary disabled:opacity-40"
                        onClick={() => void startBatch(row)}
                      >
                        <Play className="h-3 w-3" /> Start
                      </button>
                    )}
                    {!row.linked_prep_id && row.status === "IN_PROGRESS" && (
                      <button
                        type="button"
                        disabled={!canComplete || busy}
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-primary disabled:opacity-40"
                        onClick={() => setCompletion(row)}
                      >
                        <CheckCircle2 className="h-3 w-3" /> Finish
                      </button>
                    )}
                    {["PLANNED", "IN_PROGRESS"].includes(row.status) && (
                      <button
                        type="button"
                        disabled={!canCancel || busy}
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-danger disabled:opacity-40"
                        onClick={() => setCancellation(row)}
                      >
                        <XCircle className="h-3 w-3" /> Cancel
                      </button>
                    )}
                    {["COMPLETED", "CANCELLED"].includes(row.status) && (
                      <span className="text-[11px] text-muted-foreground">Closed</span>
                    )}
                  </div>
                </TD>
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <TD colSpan={8} className="py-10 text-center text-muted-foreground">
                  {control.status === "loading" ? "Loading…" : "No production runs yet."}
                </TD>
              </tr>
            )}
          </tbody>
        </ResponsiveTable>
      </Panel>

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
          }, `${cancellation.recipe_name} production run cancelled.`);
        }}
      />
    </AppShell>
  );
}

function PlanProductionDialog({
  open,
  busy,
  recipes,
  warehouses,
  stations,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  busy: boolean;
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
  const resolvedQuantity = quantity || (recipe ? formatQuantity(recipe.yield_quantity_minor) : "");

  const chooseRecipe = (nextId: string) => {
    setRecipeId(nextId);
    const selected = recipes.find((candidate) => candidate.id === nextId);
    if (!selected) return;
    setQuantity(formatQuantity(selected.yield_quantity_minor));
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
          <DialogTitle>Plan production run</DialogTitle>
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
                  {option.name} → {option.output_item_name}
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
          <Field label="Station (optional)">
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
          <p className="rounded-md bg-secondary/50 p-3 text-[12px] text-muted-foreground">
            Stock changes only when you finish the run.
          </p>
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
              Plan run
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
  onOpenChange,
  onSubmit,
}: {
  batch: ProductionBatchRow | null;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (quantity: string) => void;
}) {
  const [quantity, setQuantity] = useState(
    batch ? formatQuantity(batch.planned_quantity_minor) : "",
  );
  return (
    <Dialog open={Boolean(batch)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Finish production run</DialogTitle>
        </DialogHeader>
        {batch && (
          <div className="space-y-4">
            <div className="rounded-md bg-secondary/50 p-3 text-sm">
              <div className="font-semibold">{batch.output_item_name}</div>
              <div className="mt-1 text-[12px] text-muted-foreground">
                Planned {formatQuantity(batch.planned_quantity_minor)} {batch.unit_symbol ?? ""}
              </div>
            </div>
            <Field label="Amount made">
              <input
                className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm"
                type="number"
                min="0.000001"
                step="0.001"
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
              />
            </Field>
            <div className="rounded-md border border-border p-3 text-[12px] text-muted-foreground">
              The ingredients come out of stock and what you made goes in. You can't cancel this
              afterwards.
            </div>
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
  onOpenChange,
  onSubmit,
}: {
  batch: ProductionBatchRow | null;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <Dialog open={Boolean(batch)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Cancel production run</DialogTitle>
        </DialogHeader>
        {batch && (
          <div className="space-y-4">
            <div className="text-sm">
              Cancel <strong>{batch.output_item_name}</strong>? Stock stays as it is.
            </div>
            <Field label="Reason">
              <textarea
                className="min-h-24 w-full rounded-md border border-border bg-background p-3 text-sm"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder="Why is this run being cancelled?"
              />
            </Field>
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
      <span className="mb-1.5 block text-[11px] font-bold uppercase tracking-[0.1em] text-muted-foreground">
        {label}
      </span>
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

function varianceClass(value: number | null) {
  if (value === null) return "text-muted-foreground";
  if (value < -500) return "text-danger";
  if (value < 0) return "text-warning";
  return "text-success";
}

function formatMoneyMinor(value: number, currency: string) {
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(toMajor(Number(value), currency));
}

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
<h1>Seramet Production Sheet</h1>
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
