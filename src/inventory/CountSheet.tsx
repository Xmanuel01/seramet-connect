import { useEffect, useRef, useState } from "react";
import { ChevronLeft } from "lucide-react";
import { useReasonPrompt } from "@/components/app/ReasonDialog";
import { ViewChips } from "@/components/app/page-parts";
import { RecordSearch } from "@/components/app/RecordList";
import { Btn, LoadingRecords, Panel } from "@/components/app/ui";
import { quantityInput } from "@/cookbook/scaling";
import { PageNote, useAction } from "@/inventory/inventory-ui";
import { amount, countReasons, signedAmount, typedAmount } from "@/inventory/inventory-words";
import type { CountDetail, CountLine, useStockCounts } from "@/inventory/use-stock-counts";
import { matchesSearch } from "@/lib/matches-search";
import { cn } from "@/lib/utils";

const views = [
  { key: "ALL", label: "All" },
  { key: "LEFT", label: "Left to count" },
] as const;

type Typed = Record<string, { count: string; reason: string }>;

const typedFrom = (lines: readonly CountLine[]): Typed =>
  Object.fromEntries(
    lines.map((line) => [
      line.inventory_item_id,
      {
        count: line.counted ? quantityInput(line.counted_quantity_minor) : "",
        reason: line.reason ?? "",
      },
    ]),
  );

/** One store being counted: a box for each item, kept as it is typed until it is saved. */
export function CountSheet({
  id,
  stock,
  ready,
  mayCount,
  onDone,
}: {
  id: string;
  stock: ReturnType<typeof useStockCounts>;
  ready: boolean;
  mayCount: boolean;
  /** Back to the list, with what happened when there is something to say. */
  onDone: (message?: string) => void;
}) {
  const action = useAction();
  const [detail, setDetail] = useState<CountDetail | null>(null);
  const [failed, setFailed] = useState("");
  const [typed, setTyped] = useState<Typed>({});
  const [saved, setSaved] = useState<Typed>({});
  const [view, setView] = useState<(typeof views)[number]["key"]>("ALL");
  /** Which items "Left to count" shows: fixed when it is opened, so a row stays while typing. */
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [search, setSearch] = useState("");
  const [askReason, reasonDialog] = useReasonPrompt();
  const readDetail = stock.detail;
  const loaded = useRef(false);

  useEffect(() => {
    if (!ready || loaded.current) return;
    let current = true;
    readDetail(id).then(
      (next) => {
        // Only once: reading again must never replace what is being typed.
        if (!current || loaded.current) return;
        loaded.current = true;
        setDetail(next);
        setTyped(typedFrom(next.lines));
        setSaved(typedFrom(next.lines));
        setFailed("");
      },
      (error: Error) => current && setFailed(error.message),
    );
    return () => {
      current = false;
    };
  }, [id, readDetail, ready]);

  const back = (
    <button
      type="button"
      className="inline-flex min-h-9 items-center gap-1 justify-self-start text-[13px] font-semibold text-primary"
      disabled={action.busy}
      onClick={() => void leave()}
    >
      <ChevronLeft className="h-4 w-4" aria-hidden /> All counts
    </button>
  );
  const lines = detail?.lines ?? [];
  const open = Boolean(detail && ["DRAFT", "COUNTING"].includes(detail.session.status));
  const editable = open && mayCount;
  const entryOf = (line: CountLine) => typed[line.inventory_item_id] ?? { count: "", reason: "" };
  const counted = (line: CountLine) => entryOf(line).count.trim() !== "";
  const done = lines.filter(counted).length;
  const changed = lines.filter((line) => {
    const before = saved[line.inventory_item_id];
    const now = entryOf(line);
    return before?.count !== now.count || before?.reason !== now.reason;
  });
  const hidden = Boolean(detail?.session.blind_count);

  const save = async () => {
    const entered = lines.filter(counted);
    const wrong = entered.find((line) => typedAmount(entryOf(line).count) === null);
    if (wrong) throw new Error(`Check the amount for ${wrong.name}.`);
    if (!entered.length) throw new Error("Enter at least one amount first.");
    const sending = typed;
    await stock.send(`${encodeURIComponent(id)}/save`, {
      lines: entered.map((line) => ({
        inventoryItemId: line.inventory_item_id,
        countedQuantityMicro: typedAmount(sending[line.inventory_item_id]!.count),
        ...(sending[line.inventory_item_id]!.reason
          ? { reason: sending[line.inventory_item_id]!.reason }
          : {}),
      })),
    });
    setSaved(sending);
  };
  const leave = async () => {
    // Nothing typed is lost by going back.
    if (editable && changed.some(counted)) {
      if (!(await action.run(save, ""))) return;
      onDone("Count saved. You can finish it later.");
    } else onDone();
  };

  if (!detail)
    return (
      <div className="grid gap-3">
        {back}
        <Panel className="max-w-3xl">
          <LoadingRecords failed={Boolean(failed)} />
        </Panel>
        <PageNote>{failed}</PageNote>
      </div>
    );

  const shown = lines.filter(
    (line) =>
      matchesSearch(search, [line.name, line.sku]) &&
      (view === "ALL" || left.has(line.inventory_item_id)),
  );
  const set = (line: CountLine, change: Partial<Typed[string]>) => {
    action.clear();
    setTyped((value) => ({
      ...value,
      [line.inventory_item_id]: { ...entryOf(line), ...change },
    }));
  };

  return (
    <div className="grid max-w-3xl gap-3">
      {reasonDialog}
      {back}
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[18px] font-bold [overflow-wrap:anywhere]">
          {detail.session.warehouse_name}
        </h2>
        <span className="shrink-0 text-[13px] text-muted-foreground">
          {editable ? (changed.length ? "Not saved yet" : done ? "Saved" : "") : ""}
        </span>
      </div>
      <div className="grid gap-1.5">
        <p className="text-[13px] font-semibold">
          {done} of {lines.length} counted
        </p>
        <div
          role="progressbar"
          aria-label="Counted"
          aria-valuemin={0}
          aria-valuemax={lines.length}
          aria-valuenow={done}
          className="h-2 overflow-hidden rounded-full bg-border"
        >
          <div
            className="h-full bg-primary"
            style={{ width: `${lines.length ? (done / lines.length) * 100 : 0}%` }}
          />
        </div>
      </div>
      <RecordSearch label="items" placeholder="Search item" value={search} onChange={setSearch} />
      <ViewChips
        label="Which items"
        views={views}
        value={view}
        onChange={(next) => {
          setLeft(
            new Set(lines.filter((line) => !counted(line)).map((line) => line.inventory_item_id)),
          );
          setView(next);
        }}
      />
      <Panel className="overflow-hidden">
        {!shown.length && (
          <p className="px-4 py-10 text-center text-[13px] text-muted-foreground">
            {view === "LEFT" && !search ? "Everything is counted." : "No items here."}
          </p>
        )}
        <ul aria-label="Items" className="divide-y divide-border">
          {shown.map((line) => {
            const entry = entryOf(line);
            const micro = typedAmount(entry.count);
            const wrong = counted(line) && micro === null;
            const difference =
              hidden || micro === null || line.expected_quantity_minor === null
                ? null
                : micro - line.expected_quantity_minor;
            return (
              <li key={line.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px] font-semibold [overflow-wrap:anywhere]">
                    {line.name}
                  </span>
                  <span
                    className={cn(
                      "block text-[12px]",
                      wrong || difference ? "text-warning" : "text-muted-foreground",
                    )}
                  >
                    {wrong
                      ? "Enter a number"
                      : hidden || line.expected_quantity_minor === null
                        ? line.unit_symbol
                        : [
                            `Expected ${amount(line.expected_quantity_minor, line.unit_symbol)}`,
                            difference ? signedAmount(difference) : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                  </span>
                </span>
                <input
                  inputMode="decimal"
                  autoComplete="off"
                  aria-label={`${line.name}, counted`}
                  aria-invalid={wrong}
                  disabled={!editable}
                  placeholder="–"
                  value={entry.count}
                  onChange={(event) => set(line, { count: event.target.value })}
                  className="num h-11 w-24 rounded-md border border-border bg-background px-2 text-center text-[16px] font-bold outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-70"
                />
                {editable &&
                counted(line) &&
                (hidden ? line.reason || entry.reason : difference) ? (
                  <ReasonSelect
                    line={line}
                    value={entry.reason}
                    onChange={(reason) => set(line, { reason })}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      </Panel>
      <PageNote>{action.notice || action.problem}</PageNote>
      {editable && (
        <>
          <div className="grid grid-cols-2 gap-2">
            <Btn
              disabled={action.busy || !changed.length}
              onClick={() => void action.run(save, "Saved. You can finish it later.")}
            >
              Save for later
            </Btn>
            <Btn
              variant="primary"
              disabled={action.busy || done < lines.length}
              onClick={() =>
                void action
                  .run(async () => {
                    await save();
                    await stock.send(`${encodeURIComponent(id)}/submit`, {});
                  }, "")
                  .then((sent) => sent && onDone("Sent for approval."))
              }
            >
              Send for approval
            </Btn>
          </div>
          <Btn
            variant="ghost"
            className="justify-self-center"
            disabled={action.busy}
            onClick={() =>
              void askReason({
                title: "Cancel this count?",
                description: "What was counted is not used. Stock stays as it was.",
                confirmLabel: "Cancel count",
                destructive: true,
              }).then(async (reason) => {
                if (!reason) return;
                const cancelled = await action.run(
                  () => stock.send(`${encodeURIComponent(id)}/cancel`, { reason }),
                  "",
                );
                if (cancelled) onDone("Count cancelled. Stock stays as it was.");
              })
            }
          >
            Cancel count
          </Btn>
        </>
      )}
    </div>
  );
}

function ReasonSelect({
  line,
  value,
  onChange,
}: {
  line: CountLine;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <select
      aria-label={`${line.name}, why it differs`}
      className="h-10 w-full rounded-md border border-border bg-background px-2 text-[13px]"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">Why does it differ?</option>
      {countReasons.map((reason) => (
        <option key={reason.value} value={reason.value}>
          {reason.label}
        </option>
      ))}
      {value && !countReasons.some((reason) => reason.value === value) && (
        <option value={value}>{value}</option>
      )}
    </select>
  );
}
