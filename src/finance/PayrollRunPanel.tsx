import { ResponsiveTable } from "@/components/app/ResponsiveTable";
import { useCallback, useEffect, useRef, useState } from "react";
import { Btn, Metric, Panel, PanelHead, Status, TD, TH } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { booksRequest, type PayrollMonth } from "@/finance/books-client";
import { useAppContext } from "@/lib/app-context";
import { formatMinor, parseMajorAmount } from "@/payments/money";

type Dialogs = "approve" | "pay" | "advance" | null;
const sourceLabel = { CASH: "Cash (office or safe)", PAYMENT_CLEARING: "M-Pesa or bank" } as const;

/**
 * The month's payroll in the books: approve it (wages owed, advances deducted), mark it paid,
 * and give salary advances during the month.
 */
export function PayrollRunPanel({
  month,
  staff,
  canManage,
}: {
  month: string;
  staff: ReadonlyArray<{ id: string; name: string }>;
  canManage: boolean;
}) {
  const { activeTenantId, branchId, currentUser } = useAppContext();
  const scope = { tenantId: activeTenantId, branchId, userId: currentUser.id };
  const key = `${activeTenantId}:${branchId}:${month}`;
  const keyRef = useRef(key);
  keyRef.current = key;
  const [data, setData] = useState<{ key: string; value: PayrollMonth } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [source, setSource] = useState<"CASH" | "PAYMENT_CLEARING">("PAYMENT_CLEARING");
  const [reference, setReference] = useState("");
  const [advance, setAdvance] = useState({ userId: "", amount: "", reason: "", key: "" });

  const load = useCallback(async () => {
    const requested = key;
    setError("");
    try {
      const body = await booksRequest<{ payroll: PayrollMonth }>(
        `/api/seramet/payroll/run?branchId=${encodeURIComponent(branchId)}&month=${month}`,
        scope,
      );
      if (keyRef.current === requested) setData({ key: requested, value: body.payroll });
    } catch (cause) {
      if (keyRef.current === requested)
        setError(cause instanceof Error ? cause.message : "Couldn't load payroll.");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    void load();
  }, [load]);

  const current = data?.key === key ? data.value : null;
  const currency = current?.currency ?? "";
  const money = (minor: number) => (currency ? formatMinor(minor, currency) : "—");
  let advanceMinor = 0;
  try {
    advanceMinor = currency && advance.amount ? parseMajorAmount(advance.amount, currency) : 0;
  } catch {
    advanceMinor = 0;
  }
  const lines = current?.run?.lines ?? current?.preview ?? [];
  const names = new Map(staff.map((person) => [person.id, person.name]));
  const outstanding = current?.advances.filter((row) => row.status === "OUTSTANDING") ?? [];

  const submit = async () => {
    if (busy || !dialog) return;
    setBusy(true);
    setError("");
    try {
      const body = await booksRequest<{ payroll: PayrollMonth }>(
        dialog === "approve"
          ? "/api/seramet/payroll/run"
          : dialog === "pay"
            ? "/api/seramet/payroll/run/pay"
            : "/api/seramet/payroll/advances",
        scope,
        {
          method: "POST",
          body:
            dialog === "approve"
              ? { month }
              : dialog === "pay"
                ? { month, source, reference: reference.trim() }
                : {
                    userId: advance.userId,
                    amountMinor: advanceMinor,
                    source,
                    reference: reference.trim(),
                    reason: advance.reason.trim(),
                    requestKey: advance.key,
                  },
        },
      );
      if (dialog === "advance") await load();
      else setData({ key, value: body.payroll });
      setDialog(null);
      setReference("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The change wasn't saved.");
    } finally {
      setBusy(false);
    }
  };

  const needsReference = source === "PAYMENT_CLEARING" && dialog !== "approve";
  const ready =
    dialog === "approve" ||
    ((!needsReference || reference.trim().length >= 3) &&
      (dialog !== "advance" ||
        (advance.userId && advanceMinor > 0 && advance.reason.trim().length >= 3)));
  return (
    <Panel className="mt-4">
      <PanelHead
        title="Payroll in the books"
        sub="Approving books the month's wages; marking paid records how they were paid"
      />
      <div className="space-y-3 p-4">
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        {!current && !error && <p className="text-sm text-muted-foreground">Loading payroll…</p>}
        {current && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Status>
                {current.run?.status === "PAID"
                  ? "Paid"
                  : current.run?.status === "APPROVED"
                    ? "Approved, not paid"
                    : "Not approved"}
              </Status>
              {current.run && (
                <span className="text-xs text-muted-foreground">
                  Approved by {current.run.approvedBy}
                  {current.run.paidBy
                    ? `; paid by ${current.run.paidBy}${current.run.paymentReference ? ` (${current.run.paymentReference})` : ""}`
                    : ""}
                </span>
              )}
              <div className="ml-auto flex flex-wrap gap-2">
                {!current.run && (
                  <Btn
                    variant="primary"
                    disabled={!canManage || busy || !lines.length}
                    onClick={() => setDialog("approve")}
                  >
                    Approve payroll
                  </Btn>
                )}
                {current.run?.status === "APPROVED" && (
                  <Btn
                    variant="primary"
                    disabled={!canManage || busy}
                    onClick={() => {
                      setSource("PAYMENT_CLEARING");
                      setReference("");
                      setDialog("pay");
                    }}
                  >
                    Mark wages paid
                  </Btn>
                )}
                <Btn
                  disabled={!canManage || busy || !staff.length}
                  onClick={() => {
                    setSource("CASH");
                    setReference("");
                    setAdvance({ userId: "", amount: "", reason: "", key: crypto.randomUUID() });
                    setDialog("advance");
                  }}
                >
                  Give salary advance
                </Btn>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Metric
                label="Pay"
                value={money(lines.reduce((sum, line) => sum + line.basePayMinor, 0))}
              />
              <Metric
                label="Late deductions"
                value={money(lines.reduce((sum, line) => sum + line.lateDeductionMinor, 0))}
              />
              <Metric
                label="Advances deducted"
                value={money(lines.reduce((sum, line) => sum + line.advancesMinor, 0))}
              />
              <Metric
                label="To pay"
                value={money(lines.reduce((sum, line) => sum + line.netPayMinor, 0))}
              />
            </div>
            {outstanding.length > 0 && (
              <div className="overflow-x-auto">
                <ResponsiveTable className="w-full" aria-label="Outstanding salary advances">
                  <thead>
                    <tr>
                      <TH>Advance to</TH>
                      <TH>Date</TH>
                      <TH>Reason</TH>
                      <TH className="text-right">Amount</TH>
                    </tr>
                  </thead>
                  <tbody>
                    {outstanding.map((row) => (
                      <tr key={row.id}>
                        <TD>{names.get(row.userId) ?? row.userId}</TD>
                        <TD>{row.businessDate}</TD>
                        <TD>{row.reason}</TD>
                        <TD className="text-right">{money(row.amountMinor)}</TD>
                      </tr>
                    ))}
                  </tbody>
                </ResponsiveTable>
                <p className="mt-1 text-xs text-muted-foreground">
                  Outstanding advances are deducted when the next payroll is approved.
                </p>
              </div>
            )}
          </>
        )}
      </div>
      <Dialog open={!!dialog} onOpenChange={(open) => !open && !busy && setDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {dialog === "approve"
                ? `Approve payroll for ${month}`
                : dialog === "pay"
                  ? `Mark ${month} wages paid`
                  : "Give a salary advance"}
            </DialogTitle>
            <DialogDescription>
              {dialog === "approve"
                ? `Books ${money(lines.reduce((sum, line) => sum + line.netPayMinor, 0))} of wages as owed to ${lines.length} staff, after lateness and advances. It can't be approved twice.`
                : dialog === "pay"
                  ? "Records the wages as paid. Money taken from a till is recorded as cash out on Payment Control instead."
                  : "The advance is booked now and deducted from the person's next approved payroll."}
            </DialogDescription>
          </DialogHeader>
          {dialog === "advance" && (
            <div className="grid gap-3">
              <label className="grid gap-1 text-sm">
                Staff member
                <select
                  aria-label="Staff member"
                  value={advance.userId}
                  onChange={(event) => setAdvance({ ...advance, userId: event.target.value })}
                  className="h-10 rounded-md border border-border bg-background px-2"
                >
                  <option value="">Choose who gets the advance</option>
                  {staff.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="grid gap-1 text-sm">
                Amount ({currency})
                <input
                  aria-label="Advance amount"
                  inputMode="decimal"
                  value={advance.amount}
                  onChange={(event) => setAdvance({ ...advance, amount: event.target.value })}
                  className="h-10 rounded-md border border-border bg-background px-3"
                />
              </label>
              <label className="grid gap-1 text-sm">
                Reason
                <input
                  aria-label="Advance reason"
                  value={advance.reason}
                  maxLength={200}
                  onChange={(event) => setAdvance({ ...advance, reason: event.target.value })}
                  className="h-10 rounded-md border border-border bg-background px-3"
                />
              </label>
            </div>
          )}
          {dialog !== "approve" && (
            <div className="grid gap-3">
              <label className="grid gap-1 text-sm">
                Paid by
                <select
                  aria-label="Paid by"
                  value={source}
                  onChange={(event) => setSource(event.target.value as typeof source)}
                  className="h-10 rounded-md border border-border bg-background px-2"
                >
                  {(["PAYMENT_CLEARING", "CASH"] as const).map((value) => (
                    <option key={value} value={value}>
                      {sourceLabel[value]}
                    </option>
                  ))}
                </select>
              </label>
              {source === "PAYMENT_CLEARING" && (
                <label className="grid gap-1 text-sm">
                  M-Pesa or bank reference
                  <input
                    aria-label="Payment reference"
                    value={reference}
                    maxLength={120}
                    onChange={(event) => setReference(event.target.value)}
                    className="h-10 rounded-md border border-border bg-background px-3"
                  />
                </label>
              )}
            </div>
          )}
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Btn disabled={busy} onClick={() => setDialog(null)}>
              Cancel
            </Btn>
            <Btn variant="primary" disabled={busy || !ready} onClick={() => void submit()}>
              {busy ? "Saving…" : "Confirm"}
            </Btn>
          </div>
        </DialogContent>
      </Dialog>
    </Panel>
  );
}
