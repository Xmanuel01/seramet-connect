import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordFacts, RecordList } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { permissions } from "@/platform/permissions";
import {
  type PrepLibrary,
  type PrepStation,
  type PrepTask,
  type PrepWarehouse,
  usePrep,
} from "@/prep/use-prep";

const views = [
  { key: "TODO", label: "To do" },
  { key: "DONE", label: "Done" },
] as const;

export const Route = createFileRoute("/prep")({
  head: () => ({
    meta: [
      { title: "Prep List - Seramet" },
      {
        name: "description",
        content: "What the kitchen should prepare today, by station.",
      },
    ],
  }),
  component: Prep,
});

function Prep() {
  const { activeTenantId, branchId, currentUser, isAllBranches } = useAppContext();
  return <PrepWorkspace key={`${activeTenantId}:${branchId}:${currentUser.id}:${isAllBranches}`} />;
}

function PrepWorkspace() {
  const { branchId, branchLabel, hasPermission, isAllBranches } = useAppContext();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const prep = usePrep(authoritative && !isAllBranches);
  const [notice, setNotice] = useState("");
  /** Why the last press didn't work; shown inside the dialog it was pressed in. */
  const [failure, setFailure] = useState("");
  const [creating, setCreating] = useState(false);
  const [view, setView] = useState<(typeof views)[number]["key"]>("TODO");
  const [openId, setOpenId] = useState("");
  const [busy, setBusy] = useState(false);
  const actionLock = useRef(false);
  const [detail, setDetail] = useState<PrepTask | null>(null);
  const [adjusting, setAdjusting] = useState<PrepTask | null>(null);
  const [approving, setApproving] = useState<PrepTask | null>(null);
  const [completing, setCompleting] = useState<PrepTask | null>(null);
  const [dismissing, setDismissing] = useState<PrepTask | null>(null);

  const tasks = useMemo(
    () => (prep.data?.branchId === branchId ? prep.data.tasks : []),
    [branchId, prep.data],
  );
  const count = (...statuses: PrepTask["status"][]) =>
    tasks.filter((task) => statuses.includes(task.status)).length;
  const closed = (task: PrepTask) => ["COMPLETED", "DISMISSED"].includes(task.status);
  const shown = tasks
    .filter((task) => closed(task) === (view === "DONE"))
    .sort(
      (a, b) =>
        (a.dueAt ?? "9999").localeCompare(b.dueAt ?? "9999") ||
        a.recipeName.localeCompare(b.recipeName),
    );

  const canPlan =
    prep.status === "ready" &&
    authoritative &&
    !isAllBranches &&
    hasPermission(permissions.productionPlan);
  const canStart =
    prep.status === "ready" &&
    authoritative &&
    !isAllBranches &&
    hasPermission(permissions.productionStart);
  const canComplete =
    prep.status === "ready" &&
    authoritative &&
    !isAllBranches &&
    hasPermission(permissions.productionComplete);
  const canDismiss =
    prep.status === "ready" &&
    authoritative &&
    !isAllBranches &&
    hasPermission(permissions.productionAdjust);

  const run = async (operation: () => Promise<unknown>, success: string) => {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(true);
    setNotice("");
    setFailure("");
    try {
      const outcome = await operation();
      setNotice(typeof outcome === "string" && outcome ? outcome : success);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "That didn't work. Try again.");
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  };

  const start = (task: PrepTask) =>
    void run(
      () =>
        prep.command("/api/seramet/prep/" + encodeURIComponent(task.id) + "/start", {
          expectedRevision: task.revision,
        }),
      task.recipeName + " started.",
    );
  const due = (task: PrepTask) => (task.dueAt ? formatDue(task.dueAt) : "");
  const problem = (task: PrepTask) =>
    closed(task) || task.status === "STARTED"
      ? ""
      : !task.cookbookPublished
        ? "No method"
        : !task.recipeVersionCurrent
          ? "Recipe changed"
          : "";
  const status = (task: PrepTask) => {
    const label = problem(task) || taskWords[task.status];
    return (
      <Status
        className={
          problem(task)
            ? "bg-warning-soft text-warning"
            : label === "Done"
              ? "bg-success-soft text-success"
              : label === "Being made"
                ? "bg-info-soft text-info"
                : undefined
        }
      >
        {label}
      </Status>
    );
  };

  return (
    <AppShell title="Prep">
      <div className="grid gap-3">
        <TotalsStrip
          items={[
            { label: "To do", value: count("RECOMMENDED", "ADJUSTED", "APPROVED") },
            { label: "Being made", value: count("STARTED") },
            { label: "Done", value: count("COMPLETED") },
          ]}
          loading={prep.data ? false : prep.status === "error" ? "failed" : true}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ViewChips
            label="Which prep"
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
                setFailure("");
                setCreating(true);
              }}
            >
              New prep
            </Btn>
            <Btn disabled={!tasks.length} onClick={() => printPrepSheet(prep.data, branchLabel)}>
              Print
            </Btn>
          </div>
        </div>
        {(notice || failure || prep.error || !authoritative || isAllBranches) && (
          <p role="status" className="text-[13px] font-medium">
            {notice ||
              failure ||
              prep.error ||
              (isAllBranches ? "Choose one branch first." : "No connection. Check the internet.")}
          </p>
        )}
        <RecordList
          label="Prep"
          one="item"
          rows={shown}
          name={(task) => task.recipeName}
          openId={openId}
          onOpen={(id) => {
            setNotice("");
            setFailure("");
            setOpenId(id);
          }}
          columns={[
            { label: "Make", cell: (task) => quantity(amountOf(task), task) },
            { label: "By", cell: due },
            { label: "Station", cell: (task) => task.stationName ?? "" },
            { label: "Status", cell: status },
          ]}
          phone={(task) => ({
            title: task.recipeName,
            sub: [
              `${task.status === "COMPLETED" ? "Made" : "Make"} ${quantity(amountOf(task), task)}`,
              due(task) && `by ${due(task)}`,
              task.stationName,
            ]
              .filter(Boolean)
              .join(" · "),
            amount: "",
            status: status(task),
          })}
          heading={(task) => ({ title: task.recipeName, description: task.stationName ?? "" })}
          emptyText={view === "DONE" ? "Nothing done yet today." : "Nothing to prepare."}
          loading={prep.data || isAllBranches ? false : prep.status === "error" ? "failed" : true}
          notice={notice || failure}
          sheetHidden={Boolean(detail || adjusting || approving || completing || dismissing)}
          details={(task) => (
            <RecordFacts
              facts={[
                [task.status === "COMPLETED" ? "Made" : "Make", quantity(amountOf(task), task)],
                ["Ready now", quantity(task.preparedAvailableMicro, task)],
                [
                  "Likely needed",
                  task.quality === "INSUFFICIENT_DATA"
                    ? "Too few sales to say"
                    : quantity(task.forecastRequiredMicro, task),
                ],
                ["By", due(task)],
                ["From", task.warehouseName ?? undefined],
                ["Why", task.dismissalReason ?? task.adjustmentReason ?? undefined],
              ]}
            />
          )}
          actions={(task) => {
            const open = ["RECOMMENDED", "ADJUSTED"].includes(task.status);
            const ready = !problem(task) && task.effectiveTargetMicro > 0;
            return (
              <div className="grid gap-2">
                {problem(task) && (
                  <p className="text-[13px] font-medium text-warning">
                    {task.cookbookPublished
                      ? "The recipe has changed. Suggest again for a new amount."
                      : "Write how to make it first."}
                  </p>
                )}
                {!task.cookbookPublished && !closed(task) && (
                  <Link
                    to="/cookbook"
                    search={{ recipe: task.recipeId }}
                    className="grid min-h-11 place-items-center rounded-md border border-border bg-card text-[13px] font-semibold md:min-h-9"
                  >
                    Open the cookbook
                  </Link>
                )}
                {open && canPlan && ready && (
                  <Btn
                    variant="primary"
                    disabled={busy}
                    onClick={() => {
                      setFailure("");
                      setApproving(task);
                    }}
                  >
                    {canStart ? "Start" : "Approve"}
                  </Btn>
                )}
                {open && !canPlan && ready && (
                  <p className="text-[13px] text-muted-foreground">Waiting for approval.</p>
                )}
                {task.status === "APPROVED" && canStart && ready && (
                  <Btn variant="primary" disabled={busy} onClick={() => start(task)}>
                    Start
                  </Btn>
                )}
                {task.status === "STARTED" && canComplete && (
                  <Btn
                    variant="primary"
                    disabled={busy}
                    onClick={() => {
                      setFailure("");
                      setCompleting(task);
                    }}
                  >
                    Finish
                  </Btn>
                )}
                <Btn onClick={() => setDetail(task)}>How to make it</Btn>
                {open && canPlan && (
                  <Btn
                    disabled={busy}
                    onClick={() => {
                      setFailure("");
                      setAdjusting(task);
                    }}
                  >
                    Change amount
                  </Btn>
                )}
                {(open || task.status === "APPROVED") && canDismiss && (
                  <Btn
                    variant="danger"
                    disabled={busy}
                    onClick={() => {
                      setFailure("");
                      setDismissing(task);
                    }}
                  >
                    Remove
                  </Btn>
                )}
              </div>
            );
          }}
        />
        {view === "TODO" && !isAllBranches && (
          <Btn
            variant="ghost"
            className="justify-self-center"
            disabled={!canPlan || busy}
            onClick={() => void run(() => prep.regenerate(), "Prep list updated.")}
          >
            Suggest again
          </Btn>
        )}
      </div>

      {creating && (
        <ManualPrepDialog
          recipes={prep.data?.branchId === branchId ? (prep.data.recipes ?? []) : []}
          stations={prep.data?.stations ?? []}
          busy={busy}
          error={failure}
          onClose={() => setCreating(false)}
          onSubmit={(body) =>
            void run(async () => {
              await prep.command("/api/seramet/prep/create", { branchId, ...body });
              setCreating(false);
            }, "Prep added.")
          }
        />
      )}

      {detail ? <PrepDetail task={detail} onClose={() => setDetail(null)} /> : null}

      {adjusting ? (
        <AdjustDialog
          key={adjusting.id}
          task={adjusting}
          stations={prep.data?.stations ?? []}
          busy={busy}
          error={failure}
          onClose={() => setAdjusting(null)}
          onSubmit={(body) =>
            void run(async () => {
              await prep.command(
                "/api/seramet/prep/" + encodeURIComponent(adjusting.id) + "/adjust",
                body,
              );
              setAdjusting(null);
            }, adjusting.recipeName + " amount changed.")
          }
        />
      ) : null}

      {approving ? (
        <ApproveDialog
          key={approving.id}
          task={approving}
          warehouses={prep.data?.warehouses ?? []}
          starts={canStart}
          busy={busy}
          error={failure}
          onClose={() => setApproving(null)}
          onSubmit={(warehouseId) =>
            void run(async () => {
              const path = "/api/seramet/prep/" + encodeURIComponent(approving.id);
              const approved = await prep.command<{ task: PrepTask }>(path + "/approve", {
                expectedRevision: approving.revision,
                warehouseId,
              });
              setApproving(null);
              if (!canStart) return approving.recipeName + " approved.";
              await prep.command(path + "/start", { expectedRevision: approved.task.revision });
              return approving.recipeName + " started.";
            }, "")
          }
        />
      ) : null}

      {completing ? (
        <CompleteDialog
          key={completing.id}
          task={completing}
          busy={busy}
          error={failure}
          onClose={() => setCompleting(null)}
          onSubmit={(actualOutputQuantityMicro) =>
            void run(async () => {
              await prep.command(
                "/api/seramet/prep/" + encodeURIComponent(completing.id) + "/complete",
                {
                  expectedRevision: completing.revision,
                  actualOutputQuantityMicro,
                },
              );
              setCompleting(null);
            }, completing.recipeName + " done. Stock is updated.")
          }
        />
      ) : null}

      {dismissing ? (
        <DismissDialog
          key={dismissing.id}
          task={dismissing}
          busy={busy}
          error={failure}
          onClose={() => setDismissing(null)}
          onSubmit={(reason) =>
            void run(async () => {
              await prep.command(
                "/api/seramet/prep/" + encodeURIComponent(dismissing.id) + "/dismiss",
                {
                  expectedRevision: dismissing.revision,
                  reason,
                },
              );
              setDismissing(null);
            }, dismissing.recipeName + " removed from today's list.")
          }
        />
      ) : null}
    </AppShell>
  );
}

const taskWords: Record<PrepTask["status"], string> = {
  RECOMMENDED: "To do",
  ADJUSTED: "To do",
  APPROVED: "To do",
  STARTED: "Being made",
  COMPLETED: "Done",
  DISMISSED: "Removed",
};

/** What was made once it is done; what to make until then. */
const amountOf = (task: PrepTask) =>
  task.status === "COMPLETED"
    ? (task.actualOutputQuantityMicro ?? task.effectiveTargetMicro)
    : task.effectiveTargetMicro;

/** "11:00", or with the day when it isn't today. */
function formatDue(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString([], {
    ...(date.toDateString() === new Date().toDateString() ? {} : { weekday: "short" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

function PrepDetail({ task, onClose }: { task: PrepTask; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {task.recipeName} · {quantity(task.effectiveTargetMicro, task)}
          </DialogTitle>
        </DialogHeader>
        <Section title="Ingredients">
          <div className="overflow-hidden rounded-lg border border-border">
            {task.ingredients.map((ingredient) => (
              <div
                key={ingredient.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 border-b border-border px-3 py-2 text-[12px] last:border-b-0"
              >
                <div>
                  <div className="font-semibold">{ingredient.name}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {[
                      ingredient.optional && "Optional",
                      ingredient.wasteFactorBps > 0 &&
                        `includes ${(ingredient.wasteFactorBps / 100).toFixed(1)}% for waste`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </div>
                <div className="num text-right font-semibold">
                  {formatMicro(ingredient.requiredWithWasteMicro)} {ingredient.unitSymbol ?? ""}
                </div>
              </div>
            ))}
            {!task.ingredients.length ? (
              <div className="p-6 text-center text-[12px] text-muted-foreground">
                This recipe has no ingredients yet.
              </div>
            ) : null}
          </div>
        </Section>

        <Section title="Method">
          {task.cookbook?.method.length ? (
            <ol className="space-y-3">
              {task.cookbook.method.map((step, index) => (
                <li
                  key={String(step.step ?? index + 1)}
                  className="flex gap-3 rounded-lg border border-border p-3"
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-[12px] font-bold text-primary-foreground">
                    {step.step ?? index + 1}
                  </span>
                  <div>
                    {step.title ? <div className="font-semibold">{step.title}</div> : null}
                    <div className="text-[13px] leading-6">{step.instruction ?? ""}</div>
                    <div className="mt-1 text-[11px] text-muted-foreground">
                      {[
                        step.durationMinutes ? step.durationMinutes + " min" : "",
                        step.temperature ?? "",
                        step.checkpoint ?? "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <div className="rounded-lg border border-dashed border-border p-6 text-center text-[12px] text-muted-foreground">
              No method written for this recipe yet.
            </div>
          )}
        </Section>

        {task.cookbook?.chefNotes ? (
          <Section title="Chef notes">
            <div className="whitespace-pre-wrap rounded-lg bg-secondary/40 p-3 text-[12px] leading-5">
              {task.cookbook.chefNotes}
            </div>
          </Section>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function AdjustDialog({
  task,
  stations,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  task: PrepTask;
  stations: PrepStation[];
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (body: Record<string, unknown>) => void;
}) {
  const [quantityValue, setQuantityValue] = useState(String(task.effectiveTargetMicro / 1_000_000));
  const [stationId, setStationId] = useState(task.stationId ?? "");
  const [dueAt, setDueAt] = useState(task.dueAt ? toLocalDateTime(task.dueAt) : "");
  const [reason, setReason] = useState(task.adjustmentReason ?? "");

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const target = toMicro(quantityValue);
    if (target <= 0 || reason.trim().length < 3) return;
    onSubmit({
      expectedRevision: task.revision,
      targetQuantityMicro: target,
      stationId: stationId || null,
      dueAt: dueAt ? new Date(dueAt).toISOString() : null,
      reason: reason.trim(),
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Change amount · {task.recipeName}</DialogTitle>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          <Field label={"How much" + unitOf(task.yieldUnitSymbol)}>
            <input
              className={inputClass}
              type="number"
              min="0.000001"
              step="0.000001"
              value={quantityValue}
              onChange={(event) => setQuantityValue(event.target.value)}
            />
          </Field>
          <Field label="Station">
            <select
              className={inputClass}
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
          <Field label="Ready by">
            <input
              className={inputClass}
              type="datetime-local"
              value={dueAt}
              onChange={(event) => setDueAt(event.target.value)}
            />
          </Field>
          <Field label="Why?">
            <textarea
              className={textareaClass}
              rows={3}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Big booking tonight"
            />
          </Field>
          {error && (
            <p role="alert" className="text-[13px] font-medium text-danger">
              {error}
            </p>
          )}
          <DialogActions busy={busy} onClose={onClose} submitLabel="Save" />
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ApproveDialog({
  task,
  warehouses,
  starts,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  task: PrepTask;
  warehouses: PrepWarehouse[];
  /** This person may also start it, so one press does both. */
  starts: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (warehouseId: string) => void;
}) {
  const preferred =
    task.defaultWarehouseId && warehouses.some((row) => row.id === task.defaultWarehouseId)
      ? task.defaultWarehouseId
      : (warehouses[0]?.id ?? "");
  const [warehouseId, setWarehouseId] = useState(preferred);
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {starts ? "Start" : "Approve"} {task.recipeName}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <p className="text-[14px] font-semibold">
            Make {quantity(task.effectiveTargetMicro, task)}
          </p>
          <Field label="Take ingredients from">
            <select
              className={inputClass}
              value={warehouseId}
              onChange={(event) => setWarehouseId(event.target.value)}
            >
              {warehouses.map((warehouse) => (
                <option key={warehouse.id} value={warehouse.id}>
                  {warehouse.name}
                </option>
              ))}
            </select>
          </Field>
          {!warehouses.length && (
            <p className="text-[13px] text-warning">Add a store for this branch first.</p>
          )}
          {error && (
            <p role="alert" className="text-[13px] font-medium text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Btn disabled={busy} onClick={onClose}>
              Cancel
            </Btn>
            <Btn
              variant="primary"
              disabled={busy || !warehouseId}
              onClick={() => onSubmit(warehouseId)}
            >
              {starts ? "Start" : "Approve"}
            </Btn>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function CompleteDialog({
  task,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  task: PrepTask;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (actualOutputQuantityMicro: number) => void;
}) {
  const [actual, setActual] = useState(String(task.effectiveTargetMicro / 1_000_000));
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Finish {task.recipeName}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <Field label={"How much was made?" + unitOf(task.yieldUnitSymbol)}>
            <input
              className={inputClass}
              type="number"
              min="0.000001"
              step="0.000001"
              value={actual}
              onChange={(event) => setActual(event.target.value)}
            />
          </Field>
          <p className="text-[13px] text-muted-foreground">
            The ingredients for {quantity(task.effectiveTargetMicro, task)} come out of stock.
          </p>
          {error && (
            <p role="alert" className="text-[13px] font-medium text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Btn disabled={busy} onClick={onClose}>
              Cancel
            </Btn>
            <Btn
              variant="primary"
              disabled={busy || toMicro(actual) <= 0}
              onClick={() => onSubmit(toMicro(actual))}
            >
              Finish and update stock
            </Btn>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function DismissDialog({
  task,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  task: PrepTask;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Remove {task.recipeName}?</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <Field label="Why?">
            <textarea
              className={textareaClass}
              rows={4}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Already made"
            />
          </Field>
          {task.productionBatchId ? (
            <div className="rounded-md bg-warning/10 p-3 text-[12px] text-warning">
              Its production run will be cancelled too.
            </div>
          ) : null}
          {error && (
            <p role="alert" className="text-[13px] font-medium text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Btn disabled={busy} onClick={onClose}>
              Cancel
            </Btn>
            <Btn
              disabled={busy || reason.trim().length < 3}
              onClick={() => onSubmit(reason.trim())}
            >
              Remove
            </Btn>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function DialogActions({
  busy,
  onClose,
  submitLabel,
}: {
  busy: boolean;
  onClose: () => void;
  submitLabel: string;
}) {
  return (
    <div className="flex justify-end gap-2">
      <Btn type="button" disabled={busy} onClick={onClose}>
        Cancel
      </Btn>
      <Btn type="submit" variant="primary" disabled={busy}>
        {submitLabel}
      </Btn>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <div className="mb-2 text-[11px] font-bold uppercase tracking-[0.08em] text-muted-foreground">
        {title}
      </div>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1.5 text-[12px] font-semibold text-muted-foreground">
      {label}
      {children}
    </label>
  );
}

function quantity(value: number, task: PrepTask) {
  return formatMicro(value) + " " + (task.yieldUnitSymbol ?? "");
}

const unitOf = (symbol: string | null | undefined) => (symbol ? ` (${symbol})` : "");

function formatMicro(value: number) {
  return (Number(value) / 1_000_000).toLocaleString(undefined, {
    maximumFractionDigits: 3,
  });
}

function toMicro(value: string) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  const micro = Math.round(parsed * 1_000_000);
  return Number.isSafeInteger(micro) && micro > 0 ? micro : 0;
}

function formatDateTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}

function toLocalDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

function printPrepSheet(data: PrepLibrary | null, branchLabel: string) {
  if (!data?.tasks.length || typeof window === "undefined") return;
  const active = data.tasks.filter((task) => task.status !== "DISMISSED");
  const rows = active
    .map(
      (task) =>
        "<section><h2>" +
        escapeHtml(task.recipeName) +
        " <small>v" +
        task.recipeVersion +
        " · " +
        escapeHtml(taskWords[task.status]) +
        "</small></h2>" +
        "<p><strong>Target:</strong> " +
        escapeHtml(quantity(task.effectiveTargetMicro, task)) +
        " · <strong>Station:</strong> " +
        escapeHtml(task.stationName ?? "Unassigned") +
        (task.dueAt ? " · <strong>Due:</strong> " + escapeHtml(formatDateTime(task.dueAt)) : "") +
        "</p><h3>Ingredients</h3><ul>" +
        task.ingredients
          .map(
            (ingredient) =>
              "<li>" +
              escapeHtml(ingredient.name) +
              " — " +
              escapeHtml(formatMicro(ingredient.requiredWithWasteMicro)) +
              " " +
              escapeHtml(ingredient.unitSymbol ?? "") +
              "</li>",
          )
          .join("") +
        "</ul><h3>Method</h3><ol>" +
        (task.cookbook?.method ?? [])
          .map((step) => "<li>" + escapeHtml(step.instruction ?? "") + "</li>")
          .join("") +
        "</ol></section>",
    )
    .join("");
  // No "noopener" here: with it window.open returns null and nothing could be written to print.
  const popup = window.open("", "_blank", "width=900,height=900");
  if (!popup) return;
  popup.opener = null;
  popup.document.write(
    "<!doctype html><html><head><title>Prep List</title><style>" +
      "body{font-family:Arial,sans-serif;margin:28px;color:#111}h1{margin-bottom:4px}small{font-weight:normal;color:#666}" +
      "section{break-inside:avoid;border-top:1px solid #ccc;padding:14px 0}h2{font-size:18px;margin:0 0 6px}" +
      "h3{font-size:12px;text-transform:uppercase;margin:12px 0 4px}p,li{font-size:12px;line-height:1.5}" +
      "</style></head><body><h1>Seramet Prep List</h1><p>" +
      escapeHtml(branchLabel) +
      " · " +
      escapeHtml(data.businessDate) +
      "</p>" +
      rows +
      "<script>window.onload=()=>window.print()</script></body></html>",
  );
  popup.document.close();
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    };
    return map[char] ?? char;
  });
}

const inputClass =
  "h-10 w-full rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none focus:border-primary";
const textareaClass =
  "w-full rounded-md border border-border bg-card px-3 py-2 text-[13px] text-foreground outline-none focus:border-primary";

function ManualPrepDialog({
  recipes,
  stations,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  recipes: NonNullable<PrepLibrary["recipes"]>;
  stations: PrepStation[];
  busy: boolean;
  error: string;
  onClose: () => void;
  onSubmit: (body: {
    recipeId: string;
    targetQuantityMicro: number;
    stationId: string | null;
    dueAt: string | null;
    reason: string;
  }) => void;
}) {
  const [recipeId, setRecipeId] = useState(recipes[0]?.id ?? "");
  const [quantity, setQuantity] = useState("");
  const [stationId, setStationId] = useState("");
  const [due, setDue] = useState("");
  const [reason, setReason] = useState("");
  const recipe = recipes.find((row) => row.id === recipeId);
  const micro = toMicro(quantity);
  const valid = Boolean(
    recipe &&
    Number.isSafeInteger(micro) &&
    micro > 0 &&
    reason.trim().length >= 3 &&
    (!due || Number.isFinite(Date.parse(due))),
  );
  const fieldClass = "h-10 w-full rounded-md border border-border bg-background px-3 text-sm";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>New prep</DialogTitle>
        </DialogHeader>
        {!recipes.length ? (
          <div className="space-y-3 text-sm">
            <p>Add a recipe for something you prepare first.</p>
            <Link to="/recipes" className="text-primary underline">
              Set up recipes
            </Link>
          </div>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (valid && !busy)
                onSubmit({
                  recipeId,
                  targetQuantityMicro: micro,
                  stationId: stationId || null,
                  dueAt: due ? new Date(due).toISOString() : null,
                  reason: reason.trim(),
                });
            }}
          >
            <Field label="What">
              <select
                className={fieldClass}
                value={recipeId}
                onChange={(event) => setRecipeId(event.target.value)}
              >
                {recipes.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={"How much" + unitOf(recipe?.yield_unit_symbol)}>
              <input
                className={fieldClass}
                type="number"
                min="0.000001"
                step="0.000001"
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
                required
              />
            </Field>
            <Field label="Station">
              <select
                className={fieldClass}
                value={stationId}
                onChange={(event) => setStationId(event.target.value)}
              >
                <option value="">No station</option>
                {stations.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Ready by">
              <input
                className={fieldClass}
                type="datetime-local"
                value={due}
                onChange={(event) => setDue(event.target.value)}
              />
            </Field>
            <Field label="Why?">
              <input
                className={fieldClass}
                value={reason}
                maxLength={500}
                onChange={(event) => setReason(event.target.value)}
                required
              />
            </Field>
            <p className="text-[12px] text-muted-foreground">
              Once a day for each recipe. For more, use Production.
            </p>
            {error && (
              <p role="alert" className="text-[13px] font-medium text-danger">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Btn type="button" disabled={busy} onClick={onClose}>
                Cancel
              </Btn>
              <Btn type="submit" variant="primary" disabled={!valid || busy}>
                Add
              </Btn>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
