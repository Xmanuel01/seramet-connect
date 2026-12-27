import { useRef, type ReactNode } from "react";
import { AppCashNote } from "@/components/app/closing/CashDrawers";
import { countKey, type CashCounts } from "@/components/app/closing/cash-counts";
import { Btn } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatMinor, parseMajorAmount, sumMinor } from "@/payments/money";
import type { CashDrawerSession } from "@/payments/types";

/** Counted less expected, or why there is no difference to show yet. */
function difference(value: string | undefined, expected: number, currency: string) {
  if (!value?.trim()) return undefined;
  try {
    return sumMinor([parseMajorAmount(value, currency), -expected]);
  } catch {
    return "invalid" as const;
  }
}

function differenceText(value: ReturnType<typeof difference>, currency: string) {
  if (value === undefined) return "Enter the cash you counted";
  if (value === "invalid") return "Enter a valid amount";
  if (value === 0) return "Exact";
  return `${formatMinor(Math.abs(value), currency)} ${value > 0 ? "over" : "short"}`;
}

/** Count the open drawers, check what carries over, then confirm. Also ends a single shift. */
export function CloseDayDialog({
  open,
  shiftOnly,
  scopeLine,
  drawers,
  nameOf,
  counts,
  reasons,
  onCount,
  onReason,
  figures,
  carriedOver,
  mpesaCarryOver,
  mpesaReason,
  onMpesaReason,
  appCash,
  approvalNote,
  notice,
  confirming,
  stale,
  busy,
  disabled,
  onBack,
  onReview,
  onConfirm,
  onClose,
}: {
  open: boolean;
  shiftOnly: boolean;
  scopeLine: string;
  /** Drawers to count now. */
  drawers: CashDrawerSession[];
  nameOf: (userId: string) => string;
  counts: CashCounts;
  reasons: Record<string, string>;
  onCount: (drawerId: string, currency: string, value: string) => void;
  onReason: (drawerId: string, value: string) => void;
  figures: Array<[string, string]>;
  /** What stays open after the close, in plain sentences. */
  carriedOver: string[];
  /** Set when M-Pesa money is not on a bill yet and a reason is needed. */
  mpesaCarryOver?: string;
  mpesaReason: string;
  onMpesaReason: (value: string) => void;
  appCash?: string;
  /** Warns when a difference needs someone else's approval. */
  approvalNote: (drawer: CashDrawerSession, currency: string, difference: number) => ReactNode;
  notice: string;
  confirming: boolean;
  stale: boolean;
  busy: boolean;
  disabled: boolean;
  onBack: () => void;
  onReview: () => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const figureList = !shiftOnly && (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-2 rounded-lg border border-border p-3 text-sm">
      {figures.map(([label, value]) => (
        <div key={label} className="flex flex-wrap justify-between gap-x-3">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="num font-semibold">{value}</dd>
        </div>
      ))}
    </dl>
  );
  return (
    <Dialog open={open} onOpenChange={(value) => !value && !busy && onClose()}>
      <DialogContent
        className="max-h-[90dvh] max-w-xl overflow-y-auto"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancel.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{shiftOnly ? "End cashier shift" : "Close Business Day"}</DialogTitle>
          <DialogDescription>{scopeLine}</DialogDescription>
        </DialogHeader>
        <p className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
          {confirming ? "Step 2 of 2 · Confirm" : "Step 1 of 2 · Count and check"}
        </p>
        {!confirming ? (
          <div className="space-y-4 text-sm">
            {drawers.map((drawer) => {
              const differences = Object.entries(drawer.currencyBalances).map(([code, balance]) =>
                difference(counts[countKey(drawer.id, code)], balance.expectedCashMinor, code),
              );
              const needsReason =
                drawer.expectedHidden ||
                Boolean(reasons[drawer.id]) ||
                differences.some((value) => typeof value === "number" && value !== 0);
              return (
                <fieldset key={drawer.id} className="space-y-3 rounded-lg border border-border p-3">
                  <legend className="px-1 font-semibold">
                    {nameOf(drawer.employeeId)}&apos;s cash drawer
                  </legend>
                  {Object.entries(drawer.currencyBalances).map(([code, balance]) => {
                    const diff = difference(
                      counts[countKey(drawer.id, code)],
                      balance.expectedCashMinor,
                      code,
                    );
                    return (
                      <div key={code} className="grid gap-3 sm:grid-cols-2">
                        <div>
                          {drawer.expectedHidden ? (
                            <p className="text-muted-foreground">
                              Count the cash without the expected figure (blind count). It opened
                              with {formatMinor(balance.openingFloatMinor, code)}.
                            </p>
                          ) : (
                            <>
                              <p className="text-muted-foreground">Should be in the drawer</p>
                              <p className="num text-lg font-bold">
                                {formatMinor(balance.expectedCashMinor, code)}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                Includes the {formatMinor(balance.openingFloatMinor, code)} float
                              </p>
                            </>
                          )}
                        </div>
                        <label className="grid content-start gap-1">
                          <span className="text-muted-foreground">Cash you counted ({code})</span>
                          <input
                            aria-label={`Counted ${code} ${drawer.id}`}
                            inputMode="decimal"
                            value={counts[countKey(drawer.id, code)] ?? ""}
                            onChange={(event) => onCount(drawer.id, code, event.target.value)}
                            className="num h-11 w-full rounded-md border border-border bg-card px-3 text-lg"
                          />
                          {!drawer.expectedHidden && (
                            <span
                              className={
                                diff === 0
                                  ? "font-semibold text-success"
                                  : typeof diff === "number"
                                    ? "font-semibold text-warning"
                                    : "text-muted-foreground"
                              }
                            >
                              {differenceText(diff, code)}
                            </span>
                          )}
                        </label>
                        {!drawer.expectedHidden && typeof diff === "number" && diff !== 0 && (
                          <div className="sm:col-span-2">{approvalNote(drawer, code, diff)}</div>
                        )}
                      </div>
                    );
                  })}
                  {needsReason && (
                    <label className="grid gap-1">
                      <span className="text-muted-foreground">
                        {drawer.expectedHidden
                          ? "Reason if the cash is over or short"
                          : "Reason for the difference"}
                      </span>
                      <input
                        value={reasons[drawer.id] ?? ""}
                        onChange={(event) => onReason(drawer.id, event.target.value)}
                        className="h-10 w-full rounded-md border border-border bg-card px-3"
                      />
                    </label>
                  )}
                </fieldset>
              );
            })}
            {!shiftOnly && !drawers.length && (
              <p className="text-muted-foreground">No drawer is left to count.</p>
            )}
            {appCash && drawers.some((drawer) => !drawer.expectedHidden) && (
              <AppCashNote amount={appCash} />
            )}
            {figureList}
            {!shiftOnly && carriedOver.length > 0 && (
              <div>
                <h3 className="font-semibold">Stays open after the close</h3>
                <ul className="mt-1 list-disc space-y-1 pl-5">
                  {carriedOver.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </div>
            )}
            {!shiftOnly && mpesaCarryOver && (
              <label className="grid gap-1">
                <span>{mpesaCarryOver} Why can&apos;t it be matched today?</span>
                <textarea
                  aria-label="M-Pesa carry-over reason"
                  value={mpesaReason}
                  onChange={(event) => onMpesaReason(event.target.value)}
                  rows={2}
                  className="w-full rounded-md border border-border bg-card p-2"
                />
              </label>
            )}
          </div>
        ) : (
          <div className="space-y-3 text-sm">
            {drawers.map((drawer) => (
              <div key={drawer.id} className="rounded-lg border border-border p-3">
                <h3 className="font-semibold">{nameOf(drawer.employeeId)}&apos;s cash drawer</h3>
                {Object.entries(drawer.currencyBalances).map(([code, balance]) => {
                  const value = counts[countKey(drawer.id, code)];
                  return (
                    <p key={code}>
                      Counted {formatMinor(parseMajorAmount(value ?? "0", code), code)}
                      {!drawer.expectedHidden &&
                        ` · expected ${formatMinor(balance.expectedCashMinor, code)} · ${differenceText(
                          difference(value, balance.expectedCashMinor, code),
                          code,
                        )}`}
                    </p>
                  );
                })}
                {reasons[drawer.id] && <p>Reason: {reasons[drawer.id]}</p>}
              </div>
            ))}
            {figureList}
            {!shiftOnly && mpesaCarryOver && (
              <p>
                {mpesaCarryOver} Carried over because: {mpesaReason.trim()}
              </p>
            )}
            <p className="font-semibold">
              {shiftOnly
                ? "Once ended, this drawer can't be counted again."
                : "Once closed, this day can't be changed."}
            </p>
            {stale && (
              <p role="alert" className="text-warning">
                The figures changed while you were checking. Go back and check again.
              </p>
            )}
          </div>
        )}
        {notice && (
          <p role="alert" className="text-sm text-destructive">
            {notice}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button
            type="button"
            ref={cancel}
            disabled={busy}
            onClick={onClose}
            className="h-9 rounded-md border border-border px-4 text-[13px] font-semibold disabled:opacity-50"
          >
            Cancel
          </button>
          {confirming && (
            <Btn disabled={busy} onClick={onBack}>
              Back
            </Btn>
          )}
          <Btn
            variant="primary"
            disabled={busy || disabled || (confirming && stale)}
            onClick={confirming ? onConfirm : onReview}
          >
            {busy
              ? "Closing..."
              : !confirming
                ? "Review confirmation"
                : shiftOnly
                  ? "Confirm & End Shift"
                  : "Confirm & Close Business Day"}
          </Btn>
        </div>
      </DialogContent>
    </Dialog>
  );
}
