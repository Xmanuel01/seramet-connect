import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { AlertTriangle } from "lucide-react";
import { Btn, Metric, Status } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { booksRequest, type MonthCloseReview } from "@/finance/books-client";
import { useAppContext } from "@/lib/app-context";
import { formatDate } from "@/lib/currency";
import { cn } from "@/lib/utils";
import { formatMinor } from "@/payments/money";
import { permissions } from "@/platform/permissions";

/**
 * Close (lock) a month once every trading day in it is closed and its books balance, or reopen
 * a closed month with a reason. The server decides whether the month can close.
 */
export function MonthClosePanel({
  month,
  refreshVersion = 0,
}: {
  month: string;
  refreshVersion?: number;
}) {
  const { activeTenantId, branchId, currentUser, hasPermission } = useAppContext();
  const scope = { tenantId: activeTenantId, branchId, userId: currentUser.id };
  const key = `${activeTenantId}:${branchId}:${month}`;
  const keyRef = useRef(key);
  const version = useRef(0);
  const submitting = useRef(false);
  keyRef.current = key;
  const [review, setReview] = useState<{ key: string; value: MonthCloseReview } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<"close" | "reopen" | null>(null);
  const [reason, setReason] = useState("");
  const canClose = hasPermission(permissions.financeJournalPost);
  const canReopen = hasPermission(permissions.financeManage);

  const load = useCallback(async () => {
    if (submitting.current) return;
    const read = ++version.current;
    const requested = key;
    setError("");
    try {
      const body = await booksRequest<{ review: MonthCloseReview }>(
        `/api/seramet/finance/month-close?branchId=${encodeURIComponent(branchId)}&month=${month}`,
        scope,
      );
      if (keyRef.current === requested && version.current === read)
        setReview({ key: requested, value: body.review });
    } catch (cause) {
      if (keyRef.current === requested && version.current === read)
        setError(cause instanceof Error ? cause.message : "Couldn't load the month close.");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    void load();
  }, [load, refreshVersion]);

  const current = review?.key === key ? review.value : null;
  const submit = async () => {
    if (busy || submitting.current || !dialog) return;
    submitting.current = true;
    version.current++;
    setBusy(true);
    setError("");
    try {
      const body = await booksRequest<{ review: MonthCloseReview }>(
        dialog === "close"
          ? "/api/seramet/finance/month-close"
          : "/api/seramet/finance/month-close/reopen",
        scope,
        {
          method: "POST",
          body: dialog === "close" ? { month, confirmed: true } : { month, reason: reason.trim() },
        },
      );
      if (keyRef.current !== key) return;
      setReview({ key, value: body.review });
      setDialog(null);
      setReason("");
    } catch (cause) {
      if (keyRef.current === key)
        setError(cause instanceof Error ? cause.message : "The change wasn't saved.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const record = current?.record;
  const closed = record?.status === "CLOSED";
  const blockers = current?.checks.filter((check) => check.blocking) ?? [];
  const warnings = current?.checks.filter((check) => !check.blocking) ?? [];
  return (
    <div className="space-y-3 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold">
          Month close
          <Status>{closed ? "Closed" : record?.status === "REOPENED" ? "Reopened" : "Open"}</Status>
        </div>
        <div className="flex gap-2">
          {closed ? (
            <Btn disabled={!canReopen || busy} onClick={() => setDialog("reopen")}>
              Reopen month
            </Btn>
          ) : (
            <Btn
              variant="primary"
              disabled={!canClose || busy || !current?.canClose}
              onClick={() => setDialog("close")}
            >
              Close month
            </Btn>
          )}
          <Btn disabled={busy} onClick={() => void load()}>
            Recheck
          </Btn>
        </div>
      </div>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {!current && !error && <p className="text-sm text-muted-foreground">Checking the month…</p>}
      {current && closed && record && (
        <>
          <p className="text-sm">
            Closed by {record.closedBy} on {new Date(record.closedAt).toLocaleString()}. Nothing can
            be booked into {current.start} to {current.end} unless the month is reopened.
          </p>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
            <Metric
              label="Income at close"
              value={formatMinor(record.snapshot.incomeMinor, record.snapshot.currency)}
            />
            <Metric
              label="Expenses at close"
              value={formatMinor(record.snapshot.expenseMinor, record.snapshot.currency)}
            />
            <Metric
              label="Net result at close"
              value={formatMinor(record.snapshot.netResultMinor, record.snapshot.currency)}
            />
          </div>
        </>
      )}
      {current && !closed && (
        <ul
          className="divide-y divide-border rounded-md border border-border text-sm"
          aria-label="Month close checks"
        >
          {[...blockers, ...warnings].map((check) => (
            <li key={check.code} className="space-y-2 px-3 py-2.5">
              <div className="flex gap-2">
                <AlertTriangle
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 h-4 w-4 shrink-0",
                    check.blocking ? "text-warning" : "text-muted-foreground",
                  )}
                />
                <span className={check.blocking ? "" : "text-muted-foreground"}>
                  {!check.blocking && "Won't stop the close: "}
                  {check.message}
                </span>
              </div>
              {check.dates?.length ? (
                <div className="ml-6 flex flex-wrap gap-2">
                  {check.dates.map((date) => (
                    <Link
                      key={date}
                      to="/period-close"
                      search={{ tab: "daily", date }}
                      className="rounded-full border border-border px-3 py-1 text-[13px] font-semibold hover:bg-secondary"
                    >
                      {formatDate(
                        `${date}T12:00:00Z`,
                        { day: "numeric", month: "short" },
                        undefined,
                        "UTC",
                      )}
                    </Link>
                  ))}
                </div>
              ) : null}
            </li>
          ))}
          {!blockers.length && (
            <li className="px-3 py-2.5">
              Ready to close: every trading day is closed and the books balance for this month.
            </li>
          )}
        </ul>
      )}
      {record?.history.length ? (
        <details className="text-sm">
          <summary className="cursor-pointer">Close history</summary>
          <ul className="mt-2 space-y-1">
            {record.history.map((row) => (
              <li key={`${row.action}-${row.at}`}>
                {row.action === "CLOSED" ? "Closed" : "Reopened"} by {row.by},{" "}
                {new Date(row.at).toLocaleString()}
                {row.reason ? ` - ${row.reason}` : ""}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <Dialog open={!!dialog} onOpenChange={(open) => !open && !busy && setDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{dialog === "close" ? `Close ${month}` : `Reopen ${month}`}</DialogTitle>
            <DialogDescription>
              {dialog === "close"
                ? "The month's figures are kept as they are now and nothing more can be booked into it."
                : "Entries can be booked into the month again until it is closed once more. The reason is kept."}
            </DialogDescription>
          </DialogHeader>
          {dialog === "reopen" && (
            <label className="grid gap-1 text-sm">
              Reason
              <textarea
                aria-label="Reopen reason"
                value={reason}
                minLength={5}
                maxLength={500}
                onChange={(event) => setReason(event.target.value)}
                className="min-h-20 rounded-md border border-border bg-background p-3"
              />
            </label>
          )}
          <div className="flex justify-end gap-2">
            <Btn disabled={busy} onClick={() => setDialog(null)}>
              Cancel
            </Btn>
            <Btn
              variant="primary"
              disabled={busy || (dialog === "reopen" && reason.trim().length < 5)}
              onClick={() => void submit()}
            >
              {busy ? "Saving…" : dialog === "close" ? "Close the month" : "Reopen the month"}
            </Btn>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
