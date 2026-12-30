import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { useBusinessToday } from "@/hooks/use-business-today";
import { useRef, useState } from "react";
import { Btn, Chips, Metric, Panel, PanelHead, Status, TD } from "@/components/app/ui";
import { DataTable } from "@/components/app/Tabs";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { formatDateTime, formatMoney } from "@/lib/currency";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { formatFilterDate } from "@/lib/date-filters";
import { recordBusinessDate } from "@/lib/pos-workflow";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { permissions } from "@/platform/permissions";
import { majorFromMinor, parseMajorAmount } from "@/payments/money";
import { refundableReceiptMinor } from "@/payments/refund-eligibility";
import { UserFacingError, reportError } from "@/lib/user-facing-error";
import { humanize } from "@/finance/finance-labels";

/** Request refunds against paid receipts, and approve or reject them. */
export function RefundsWorkspace() {
  const {
    activeTenantId,
    branchId,
    branchRecords,
    currentUser,
    matchesBranch,
    timeZone,
    hasPermission,
    isAllBranches,
  } = useAppContext();
  const { state, mutate } = useTransactionEngine();
  const configuration = getConfigurationRepository();
  const currency = configuration.getTenant(activeTenantId).defaultCurrency;
  const methodNames = new Map(
    configuration
      .listPaymentMethods(activeTenantId, false)
      .map((method) => [method.code, method.displayName]),
  );
  const methodLabel = (code: string) => methodNames.get(code) ?? humanize(code);
  const cashMethodCodes = new Set(
    configuration
      .listPaymentMethods(activeTenantId, false)
      .filter((method) => method.category === "CASH")
      .map((method) => method.code),
  );
  const scope = `${activeTenantId}:${branchId}:${currentUser.id}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [operation, setOperation] = useState<{
    kind: "request" | "approve" | "reject" | "payout";
    scope: string;
    refundId?: string;
    requestKey: string;
  } | null>(null);
  const [draft, setDraft] = useState({ receiptId: "", method: "", amount: "", reason: "" });
  const [payoutReference, setPayoutReference] = useState("");
  const [statusFilter, setStatusFilter] = useState("All");
  const [periodDate, setPeriodDate] = useState("");
  const [search, setSearch] = useState("");
  const businessToday = useBusinessToday(
    branchRecords.find((branch) => branch.id === branchId)?.metadata["businessDayCutoffMinutes"],
    timeZone,
  );
  const canRequest = hasPermission(permissions.paymentsRefundRequest) && !isAllBranches;
  const canApprove = hasPermission(permissions.paymentsRefundApprove) && !isAllBranches;
  const refundDate = (row: (typeof state.refunds)[number]) => {
    const source = branchRecords.find((item) => item.id === row.branchId);
    return recordBusinessDate(
      row.businessDate,
      row.createdAt,
      source?.timezone ?? timeZone,
      branchCutoffMinutes(source),
    );
  };
  const rows = state.refunds
    .filter(
      (row) =>
        (!row.tenantId || row.tenantId === activeTenantId) &&
        matchesBranch(row.branchId ?? row.branch),
    )
    .filter((row) => statusFilter === "All" || humanize(row.status) === statusFilter)
    .filter((row) => !periodDate || refundDate(row) === periodDate)
    .filter((row) =>
      [row.id, row.receiptId, row.invoiceId, row.requestedBy].some((value) =>
        value?.toLowerCase().includes(search.trim().toLowerCase()),
      ),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const selected = rows.find((row) => row.id === selectedId);
  const mayApprove = (row: (typeof rows)[number] | undefined) =>
    canApprove &&
    row?.status === "REQUESTED" &&
    !!row.requestedById &&
    row.requestedById !== currentUser.id;
  const stamp = (value: string, row: (typeof rows)[number]) =>
    formatDateTime(
      value,
      undefined,
      undefined,
      branchRecords.find((item) => item.id === row.branchId)?.timezone ?? timeZone,
    );
  const receipts = state.receipts.filter(
    (row) =>
      matchesBranch(row.branchId ?? row.branch) &&
      (!row.tenantId || row.tenantId === activeTenantId),
  );
  const receipt = receipts.find((row) => row.id === draft.receiptId);
  const remaining =
    receipt && draft.method ? refundableReceiptMinor(state, receipt, draft.method, currency) : 0;
  let validAmount = false;
  try {
    const amount = parseMajorAmount(draft.amount, currency);
    validAmount = amount > 0 && amount <= remaining;
  } catch {
    /* Incomplete draft. */
  }
  const pending = operation?.refundId
    ? rows.find((row) => row.id === operation.refundId)
    : undefined;
  const confirm = async () => {
    if (!operation || busyRef.current || operation.scope !== scope) return;
    if (
      operation.kind === "request" &&
      (!canRequest || !receipt || !validAmount || draft.reason.trim().length < 3)
    )
      return;
    if (
      operation.kind !== "request" &&
      (!canApprove ||
        !pending ||
        pending.status !== (operation.kind === "payout" ? "APPROVED" : "REQUESTED"))
    )
      return;
    if (
      operation.kind === "payout" &&
      pending &&
      !cashMethodCodes.has(pending.method) &&
      !payoutReference.trim()
    )
      return;
    if (operation.kind === "approve" && !mayApprove(pending)) return;
    if (operation.kind === "reject" && draft.reason.trim().length < 3) return;
    const requestedScope = scope;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      if (operation.kind === "request" && receipt) {
        const result = await mutate("requestRefund", {
          input: {
            tenantId: activeTenantId,
            branchId,
            branch: receipt.branch,
            orderId: receipt.orderId,
            invoiceId: receipt.invoiceId,
            receiptId: receipt.id,
            amount: majorFromMinor(parseMajorAmount(draft.amount, currency), currency),
            method: draft.method,
            reason: draft.reason.trim(),
            requestedBy: currentUser.name,
            requestKey: operation.requestKey,
          },
        });
        if (scopeRef.current !== requestedScope) return;
        const confirmed = result?.state?.refunds.find(
          (row) => row.requestKey === operation.requestKey && row.receiptId === receipt.id,
        );
        if (!confirmed || (result && "offline" in result && result.offline))
          throw new UserFacingError(
            "The refund request wasn't saved. Your entries are still here; try again.",
          );
        setSelectedId(confirmed.id);
        setNotice(
          `Refund ${confirmed.id} requested for receipt ${receipt.id}. No payout has been made.`,
        );
      } else if (pending && operation.kind === "payout") {
        const result = await mutate("payOutRefund", {
          refundId: pending.id,
          branchId,
          ...(payoutReference.trim() ? { reference: payoutReference.trim() } : {}),
        });
        if (scopeRef.current !== requestedScope) return;
        if (
          result?.state?.refunds.find((row) => row.id === pending.id)?.status !== "COMPLETED" ||
          (result && "offline" in result && result.offline)
        )
          throw new UserFacingError("The payout wasn't saved. Try again.");
        setNotice(
          cashMethodCodes.has(pending.method)
            ? `Refund ${pending.id} paid out from the cash drawer.`
            : `Refund ${pending.id} recorded as paid back by ${methodLabel(pending.method)}.`,
        );
        setPayoutReference("");
      } else if (pending) {
        const result = await mutate(
          operation.kind === "reject" ? "rejectRefund" : "approveRefund",
          {
            refundId: pending.id,
            branchId,
            ...(operation.kind === "reject" ? { reason: draft.reason.trim() } : {}),
          },
        );
        if (scopeRef.current !== requestedScope) return;
        if (
          result?.state?.refunds.find((row) => row.id === pending.id)?.status !==
            (operation.kind === "reject" ? "REJECTED" : "APPROVED") ||
          (result && "offline" in result && result.offline)
        )
          throw new UserFacingError("The decision wasn't saved. Try again.");
        setNotice(
          operation.kind === "reject"
            ? `Refund ${pending.id} rejected. No payout has been made.`
            : `Refund ${pending.id} approved. No payout has been confirmed.`,
        );
      }
      setOperation(null);
    } catch (cause) {
      if (scopeRef.current === requestedScope)
        setError(
          reportError(cause, "The refund wasn't saved. Your entries are still here; try again."),
        );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const beginApproval = () => {
    if (!selected || !mayApprove(selected)) return;
    setError("");
    setOperation({
      kind: "approve",
      scope,
      refundId: selected.id,
      requestKey: crypto.randomUUID(),
    });
  };
  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap justify-end gap-2">
        <Btn disabled={!mayApprove(selected)} onClick={beginApproval}>
          Approve selected
        </Btn>
        <Btn
          disabled={!canApprove || selected?.status !== "REQUESTED"}
          onClick={() => {
            if (!selected) return;
            setError("");
            setDraft({ ...draft, reason: "" });
            setOperation({
              kind: "reject",
              scope,
              refundId: selected.id,
              requestKey: crypto.randomUUID(),
            });
          }}
        >
          Reject selected
        </Btn>
        <Btn
          disabled={!canApprove || selected?.status !== "APPROVED"}
          onClick={() => {
            if (!selected) return;
            setError("");
            setPayoutReference("");
            setOperation({
              kind: "payout",
              scope,
              refundId: selected.id,
              requestKey: crypto.randomUUID(),
            });
          }}
        >
          Pay out selected
        </Btn>
        <Btn
          variant="danger"
          disabled={!canRequest}
          onClick={() => {
            setDraft({ receiptId: "", method: "", amount: "", reason: "" });
            setError("");
            setOperation({ kind: "request", scope, requestKey: crypto.randomUUID() });
          }}
        >
          Request refund
        </Btn>
      </div>
      {notice && (
        <p role="status" className="rounded-md border border-border bg-card p-3 text-sm">
          {notice}
        </p>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Metric label="Requests" value={rows.length} />
        <Metric
          label="Amount requested"
          value={rows.reduce((sum, row) => sum + row.amount, 0)}
          money
        />
        <Metric
          label="Awaiting approval"
          value={rows.filter((row) => row.status === "REQUESTED").length}
        />
        <Metric
          label="Approved, not paid out"
          value={rows.filter((row) => row.status === "APPROVED").length}
        />
      </div>
      <div className="grid gap-4 2xl:grid-cols-[minmax(0,1fr)_340px]">
        <Panel>
          <PanelHead title="Refund requests" />
          <div className="space-y-2 border-b border-border p-3">
            <input
              type="search"
              aria-label="Search refunds"
              placeholder="Refund, receipt, invoice or employee"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="h-9 w-full rounded-md border border-border bg-card px-3 text-sm"
            />
            <Chips
              items={[
                {
                  label: "Status",
                  value: statusFilter,
                  options: ["All", "Requested", "Approved", "Rejected", "Completed"],
                  selectedOption: statusFilter,
                  onOptionChange: setStatusFilter,
                  onClear: () => setStatusFilter("All"),
                },
                {
                  label: "Period",
                  value: formatFilterDate(periodDate),
                  dateValue: periodDate,
                  onDateChange: setPeriodDate,
                  onClear: () => setPeriodDate(""),
                },
              ]}
              onClear={() => {
                // Clear all goes back to today; older days show only when picked.
                setStatusFilter("All");
                setPeriodDate(businessToday);
                setSearch("");
              }}
            />
          </div>
          <DataTable
            cols={[
              "Refund",
              "Receipt",
              "Invoice",
              "Requested at",
              "Method",
              { l: "Amount", r: true },
              "Status",
            ]}
          >
            {rows.map((row) => (
              <tr key={row.id}>
                <TD>
                  <button
                    type="button"
                    className="font-semibold underline underline-offset-2"
                    aria-pressed={selectedId === row.id}
                    onClick={() => setSelectedId(row.id)}
                  >
                    {row.id}
                  </button>
                </TD>
                <TD>{row.receiptId ?? "Not recorded"}</TD>
                <TD>{row.invoiceId}</TD>
                <TD>{stamp(row.createdAt, row)}</TD>
                <TD>{methodLabel(row.method)}</TD>
                <TD className="text-right">{formatMoney(row.amount)}</TD>
                <TD>
                  <Status>{humanize(row.status)}</Status>
                </TD>
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <TD colSpan={7}>No refund requests match these filters.</TD>
              </tr>
            )}
          </DataTable>
        </Panel>
        <Panel>
          <PanelHead
            title={selected?.id ?? "Refund detail"}
            sub={
              selected
                ? `${selected.receiptId ?? "No receipt"} - ${formatMoney(selected.amount)}`
                : "No refund selected"
            }
          />
          {selected && (
            <dl className="space-y-3 p-4 text-sm">
              <div>
                <dt>Reason</dt>
                <dd>{selected.reason}</dd>
              </div>
              <div>
                <dt>Requested by</dt>
                <dd>{selected.requestedBy}</dd>
              </div>
              <div>
                <dt>Business date</dt>
                <dd>{refundDate(selected)}</dd>
              </div>
              <div>
                <dt>Approval</dt>
                <dd>{selected.approvedBy ?? "Not approved"}</dd>
                {selected.approvedAt && <dd>{stamp(selected.approvedAt, selected)}</dd>}
                {selected.status === "REQUESTED" && canApprove && !mayApprove(selected) && (
                  <dd className="text-warning">
                    You asked for this refund, so someone else must approve it. If nobody else can,
                    let a supervisor request refunds in Settings, Roles.
                  </dd>
                )}
                {selected.status === "APPROVED" && (
                  <dd className="text-warning">Approved · payout not confirmed</dd>
                )}
              </div>
              {selected.rejectionReason && (
                <div>
                  <dt>Rejection reason</dt>
                  <dd>
                    {selected.rejectionReason} - {selected.rejectedBy}
                  </dd>
                </div>
              )}
              <div>
                <dt>Status</dt>
                <dd>
                  <Status>{humanize(selected.status)}</Status>
                </dd>
              </div>
            </dl>
          )}
        </Panel>
      </div>
      <Dialog
        open={!!operation && operation.scope === scope}
        onOpenChange={(open) => {
          if (!open && !busyRef.current) setOperation(null);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {operation?.kind === "reject"
                ? "Confirm refund rejection"
                : operation?.kind === "payout"
                  ? "Pay the refund back"
                  : operation?.kind === "approve"
                    ? "Confirm refund approval"
                    : "Request a refund"}
            </DialogTitle>
            <DialogDescription>
              {operation?.kind === "payout"
                ? pending && cashMethodCodes.has(pending.method)
                  ? "Hand the guest the cash. It comes out of the open cash drawer and is counted at close."
                  : "Send the money back first, then enter the reversal reference you got."
                : operation?.kind !== "request"
                  ? "Approving records who authorised the refund. Paying the customer is a separate step."
                  : "Choose the receipt, how it was paid, the amount and the reason."}
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void confirm();
            }}
          >
            {operation?.kind === "request" ? (
              <fieldset disabled={busy} className="grid gap-3">
                <label className="grid gap-1 text-sm">
                  Source receipt
                  <select
                    aria-label="Source receipt"
                    required
                    value={draft.receiptId}
                    onChange={(event) =>
                      setDraft({ ...draft, receiptId: event.target.value, method: "", amount: "" })
                    }
                    className="h-10 min-w-0 rounded-md border border-border bg-background px-2"
                  >
                    <option value="">Choose receipt</option>
                    {receipts.map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.id} - {row.customer} - {formatMoney(row.paidAmount)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1 text-sm">
                  Paid by
                  <select
                    aria-label="Paid by"
                    required
                    value={draft.method}
                    onChange={(event) =>
                      setDraft({ ...draft, method: event.target.value, amount: "" })
                    }
                    className="h-10 rounded-md border border-border bg-background px-2"
                  >
                    <option value="">Choose how it was paid</option>
                    {[...new Set(receipt?.paymentBreakdown.map((row) => row.method) ?? [])].map(
                      (method) => (
                        <option key={method} value={method}>
                          {methodLabel(method)}
                        </option>
                      ),
                    )}
                  </select>
                </label>
                <p className="text-sm">
                  Can still be refunded: {formatMoney(majorFromMinor(remaining, currency))}
                </p>
                {receipt && draft.method && remaining === 0 && (
                  <p className="text-xs text-muted-foreground">
                    No confirmed, unreserved collection is available for this receipt and method.
                  </p>
                )}
                <label className="grid gap-1 text-sm">
                  Refund amount ({currency})
                  <input
                    aria-label="Refund amount"
                    required
                    inputMode="decimal"
                    value={draft.amount}
                    onChange={(event) => setDraft({ ...draft, amount: event.target.value })}
                    className="h-10 rounded-md border border-border bg-background px-3"
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  Reason
                  <textarea
                    aria-label="Refund reason"
                    required
                    minLength={3}
                    maxLength={1000}
                    value={draft.reason}
                    onChange={(event) => setDraft({ ...draft, reason: event.target.value })}
                    className="min-h-20 rounded-md border border-border bg-background p-3"
                  />
                </label>
                {draft.amount && !validAmount && (
                  <p role="alert" className="text-sm text-danger">
                    Enter an amount above zero and no more than can still be refunded.
                  </p>
                )}
              </fieldset>
            ) : (
              pending && (
                <div className="space-y-2 text-sm">
                  <p>
                    {pending.id} - Receipt {pending.receiptId} - Invoice {pending.invoiceId}
                  </p>
                  <p>
                    {formatMoney(pending.amount)} via {methodLabel(pending.method)}
                  </p>
                  <p>{pending.reason}</p>
                </div>
              )
            )}
            {operation?.kind === "payout" && pending && !cashMethodCodes.has(pending.method) && (
              <label className="grid gap-1 text-sm">
                {methodLabel(pending.method)} reversal reference
                <input
                  aria-label="Reversal reference"
                  required
                  maxLength={120}
                  disabled={busy}
                  value={payoutReference}
                  onChange={(event) => setPayoutReference(event.target.value)}
                  className="h-10 rounded-md border border-border bg-background px-3"
                />
              </label>
            )}
            {operation?.kind === "reject" && (
              <label className="grid gap-1 text-sm">
                Rejection reason
                <textarea
                  aria-label="Rejection reason"
                  required
                  minLength={3}
                  maxLength={1000}
                  disabled={busy}
                  value={draft.reason}
                  onChange={(event) => setDraft({ ...draft, reason: event.target.value })}
                  className="min-h-20 rounded-md border border-border bg-background p-3"
                />
              </label>
            )}
            {error && (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Btn type="button" disabled={busy} onClick={() => setOperation(null)}>
                Cancel
              </Btn>
              <Btn
                type="submit"
                variant="danger"
                disabled={
                  busy ||
                  (operation?.kind === "request"
                    ? !receipt || !validAmount || draft.reason.trim().length < 3
                    : !pending ||
                      pending.status !==
                        (operation?.kind === "payout" ? "APPROVED" : "REQUESTED") ||
                      (operation?.kind === "approve" && !mayApprove(pending)) ||
                      (operation?.kind === "reject" && draft.reason.trim().length < 3) ||
                      (operation?.kind === "payout" &&
                        !cashMethodCodes.has(pending.method) &&
                        !payoutReference.trim()))
                }
              >
                {busy
                  ? "Saving..."
                  : operation?.kind === "reject"
                    ? "Confirm rejection"
                    : operation?.kind === "payout"
                      ? "Confirm payout"
                      : operation?.kind === "approve"
                        ? "Confirm approval"
                        : "Confirm refund request"}
              </Btn>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
