import { useCallback, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import type { Loading } from "@/lib/loading";
import { Btn, LoadingRecords, Panel, Status } from "@/components/app/ui";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAppContext } from "@/lib/app-context";
import type { StockLevel } from "@/inventory/inventory-words";
import { cn } from "@/lib/utils";

/** 16px on a phone, so the browser doesn't zoom in on the box. */
export const fieldClass =
  "h-11 w-full min-w-0 rounded-md border border-border bg-background px-3 text-[16px] font-normal text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-10 sm:text-[14px]";

export function Field({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn("grid min-w-0 content-start gap-1 text-[12px] font-semibold", className)}>
      {label}
      {children}
    </label>
  );
}

/** One short form in a pop-up, with the server's answer beside its button. */
export function FormDialog({
  title,
  submit,
  busy,
  ready,
  problem,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  submit: string;
  busy: boolean;
  ready: boolean;
  problem: string;
  onSubmit: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[90dvh] max-w-lg overflow-y-auto"
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            if (ready && !busy) onSubmit();
          }}
        >
          {children}
          {problem && (
            <p role="alert" className="text-[13px] font-medium text-danger">
              {problem}
            </p>
          )}
          <Btn type="submit" variant="primary" disabled={!ready || busy}>
            {busy ? "Saving…" : submit}
          </Btn>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** One tap for the usual reasons. */
export function ReasonPick({
  label,
  reasons,
  value,
  onChange,
}: {
  label: string;
  reasons: readonly { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div role="group" aria-label={label} className="grid gap-1">
      <span className="text-[12px] font-semibold">{label}</span>
      <div className="flex flex-wrap gap-1.5">
        {reasons.map((reason) => (
          <button
            key={reason.value}
            type="button"
            aria-pressed={value === reason.value}
            onClick={() => onChange(reason.value)}
            className={cn(
              "min-h-11 rounded-full border px-4 text-[13px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9",
              value === reason.value
                ? "border-foreground bg-foreground text-background"
                : "border-border bg-card hover:bg-secondary",
            )}
          >
            {reason.label}
          </button>
        ))}
      </div>
    </div>
  );
}

const levels = {
  OUT: { label: "Out", tone: "bg-danger-soft text-danger" },
  LOW: { label: "Low", tone: "bg-warning-soft text-warning" },
  OK: { label: "OK", tone: "bg-success-soft text-success" },
} as const;
export function LevelStatus({ level }: { level: StockLevel }) {
  return (
    <Status className={levels[level].tone}>
      <>{levels[level].label}</>
    </Status>
  );
}

/** One press at a time, and what came of it in words. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [problem, setProblem] = useState("");
  const lock = useRef(false);
  const clear = useCallback(() => {
    setNotice("");
    setProblem("");
  }, []);
  const run = useCallback(
    async (work: () => Promise<unknown>, done: string) => {
      if (lock.current) return false;
      lock.current = true;
      setBusy(true);
      clear();
      try {
        await work();
        setNotice(done);
        return true;
      } catch (error) {
        setProblem(error instanceof Error ? error.message : "That didn't work. Try again.");
        return false;
      } finally {
        lock.current = false;
        setBusy(false);
      }
    },
    [clear],
  );
  return { busy, notice, problem, run, clear, setNotice, setProblem };
}

/**
 * The same key while the same thing is sent again, so a second press after no answer records it
 * once. Changing anything makes it a new request.
 */
export function useRequestKey() {
  const last = useRef({ text: "", key: "" });
  return useCallback((body: object) => {
    const text = JSON.stringify(body);
    if (last.current.text !== text) last.current = { text, key: crypto.randomUUID() };
    return last.current.key;
  }, []);
}

export function useBranchNames() {
  const { branchRecords } = useAppContext();
  return (branchId: string) =>
    branchRecords.find((branch) => branch.id === branchId)?.name ?? "Other branch";
}

/** The branch, asked only when there is more than one to choose from. */
export function BranchField({
  label = "Branch",
  branchIds,
  value,
  onChange,
}: {
  label?: string;
  branchIds: readonly string[];
  value: string;
  onChange: (branchId: string) => void;
}) {
  const nameOf = useBranchNames();
  if (branchIds.length < 2) return null;
  return (
    <Field label={label}>
      <select
        className={fieldClass}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {branchIds.map((id) => (
          <option key={id} value={id}>
            {nameOf(id)}
          </option>
        ))}
      </select>
    </Field>
  );
}

export type PlainRow = {
  id: string;
  title: string;
  sub?: string;
  right?: string;
  status?: ReactNode;
  /** Opens the item. */
  sku?: string;
};

/** Two lines a record, for lists with nothing to do on them but read or open. */
export function PlainList({
  label,
  rows,
  emptyText,
  loading = false,
}: {
  label: string;
  rows: readonly PlainRow[];
  emptyText: string;
  loading?: Loading;
}) {
  const body = (row: PlainRow) => (
    <>
      <span className="min-w-0 flex-1">
        <span className="block text-[14px] font-semibold [overflow-wrap:anywhere]">
          {row.title}
        </span>
        {row.sub && (
          <span className="mt-0.5 block text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
            {row.sub}
          </span>
        )}
      </span>
      <span className="shrink-0 text-right">
        {row.right && (
          <span className={cn("num block text-[14px] font-bold", row.status && "mb-1")}>
            {row.right}
          </span>
        )}
        {row.status}
      </span>
    </>
  );
  const rowClass = "flex min-h-16 w-full items-center gap-3 px-4 py-2.5 text-left";
  return (
    <Panel className="max-w-3xl overflow-hidden">
      {!rows.length &&
        (loading ? (
          <LoadingRecords failed={loading === "failed"} />
        ) : (
          <p className="px-4 py-10 text-center text-[13px] text-muted-foreground">{emptyText}</p>
        ))}
      <ul aria-label={label} className="divide-y divide-border">
        {rows.map((row) => (
          <li key={row.id}>
            {row.sku ? (
              <Link
                to="/items/$sku"
                params={{ sku: row.sku }}
                className={cn(
                  rowClass,
                  "hover:bg-secondary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                )}
              >
                {body(row)}
              </Link>
            ) : (
              <div className={rowClass}>{body(row)}</div>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** What just happened, or why not. */
export function PageNote({ children }: { children: ReactNode }) {
  return children ? (
    <p role="status" className="text-[13px] font-medium">
      {children}
    </p>
  ) : null;
}

/** Stores still in use; closed ones can't take stock. */
export const openStores = <T extends { active: number }>(stores: readonly T[] | undefined) =>
  (stores ?? []).filter((store) => Number(store.active) === 1);
