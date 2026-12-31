import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { useBusinessToday } from "@/hooks/use-business-today";
import { useRef, useState } from "react";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordDayFilter, RecordFacts, RecordList } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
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
import { recordBusinessDate } from "@/lib/pos-workflow";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { permissions } from "@/platform/permissions";
import { majorFromMinor, parseMajorAmount } from "@/payments/money";
import { refundableReceiptMinor } from "@/payments/refund-eligibility";
import { UserFacingError, reportError } from "@/lib/user-facing-error";
import { humanize } from "@/finance/finance-labels";

const refundViews = [
  { key: "All", label: "All" },
  { key: "Requested", label: "To approve" },
  { key: "Approved", label: "To pay back" },
  { key: "Completed", label: "Paid back" },
  { key: "Rejected", label: "Rejected" },
] as const;
type RefundView = (typeof refundViews)[number]["key"];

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
  const { state, loading, mutate } = useTransactionEngine();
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
  const [statusFilter, setStatusFilter] = useState<RefundView>("All");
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
  const all = state.refunds.filter(
    (row) =>
      (!row.tenantId || row.tenantId === activeTenantId) &&
      matchesBranch(row.branchId ?? row.branch),
  );
  const rows = all
    .filter((row) => statusFilter === "All" || humanize(row.status) === statusFilter)
    .filter((row) => !periodDate || refundDate(row) === periodDate)
    .filter((row) =>
      [row.id, row.receiptId, row.invoiceId, row.requestedBy].some((value) =>
        value?.toLowerCase().includes(search.trim().toLowerCase()),
      ),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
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
  const begin = (kind: "approve" | "reject" | "payout", row: (typeof rows)[number]) => {
    setError("");
    if (kind === "reject") setDraft({ ...draft, reason: "" });
    if (kind === "payout") setPayoutReference("");
    setOperation({ kind, scope, refundId: row.id, requestKey: crypto.randomUUID() });
  };
  const actionsFor = (row: (typeof rows)[number]) => {
    if (!canApprove || !["REQUESTED", "APPROVED"].includes(row.status)) return null;
    if (row.status === "APPROVED")
      return (
        <Btn variant="primary" onClick={() => begin("payout", row)}>
          Pay the customer back
        </Btn>
      );
    return (
      <div className="grid gap-2">
        <Btn variant="primary" disabled={!mayApprove(row)} onClick={() => begin("approve", row)}>
          Approve
        </Btn>
        {!mayApprove(row) && (
          <p className="text-[12px] text-warning">
            {row.requestedById
              ? "You asked for this refund, so someone else must approve it."
              : "This refund doesn't say who asked for it. Reject it and ask again."}
          </p>
        )}
        <Btn variant="danger" onClick={() => begin("reject", row)}>
          Reject
        </Btn>
      </div>
    );
  };
  const waiting = all.filter((row) => row.status === "REQUESTED").length;
  const unpaid = all.filter((row) => row.status === "APPROVED").length;
  return (
    <div className="grid gap-3">
      <TotalsStrip
        loading={loading}
        items={[
          { label: "To approve", value: waiting, warn: waiting > 0 },
          { label: "To pay back", value: unpaid, warn: unpaid > 0 },
          {
            label: "Paid back",
            value: formatMoney(
              all
                .filter((row) => row.status === "COMPLETED")
                .reduce((sum, row) => sum + row.amount, 0),
            ),
          },
        ]}
      />
      {notice && (
        <p role="status" className="rounded-md border border-border bg-card p-3 text-sm">
          {notice}
        </p>
      )}
      <RecordDayFilter
        label="refunds"
        placeholder="Refund, receipt, invoice or employee"
        search={search}
        onSearch={setSearch}
        date={periodDate}
        today={businessToday}
        opensOnAll
        onDate={(date) => {
          setPeriodDate(date ?? "");
          setSelectedId("");
        }}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ViewChips
          label="Which refunds"
          views={refundViews}
          value={statusFilter}
          onChange={(next) => {
            setStatusFilter(next);
            setSelectedId("");
          }}
        />
        <Btn
          variant="primary"
          className="max-sm:w-full"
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
      <RecordList
        loading={loading}
        label="Refunds"
        one="refund"
        rows={rows}
        name={(row) => row.id}
        openId={selectedId}
        onOpen={setSelectedId}
        columns={[
          { label: "Reason", cell: (row) => row.reason, className: "font-medium" },
          {
            label: "Paid by",
            cell: (row) => methodLabel(row.method),
            className: "text-muted-foreground",
          },
          {
            label: "Asked",
            cell: (row) => stamp(row.createdAt, row),
            className: "num text-muted-foreground",
          },
          { label: "Status", cell: (row) => <Status>{humanize(row.status)}</Status> },
          { label: "Amount", cell: (row) => formatMoney(row.amount), right: true },
        ]}
        phone={(row) => ({
          title: row.reason || row.id,
          sub: `${row.id} · ${stamp(row.createdAt, row)} · ${methodLabel(row.method)}`,
          amount: formatMoney(row.amount),
          status: <Status>{humanize(row.status)}</Status>,
        })}
        heading={(row) => ({
          title: formatMoney(row.amount),
          description: `${row.id} · ${methodLabel(row.method)}`,
        })}
        actions={actionsFor}
        details={(row) => (
          <div className="space-y-3 text-[13px]">
            <Status>{humanize(row.status)}</Status>
            <p className="[overflow-wrap:anywhere]">{row.reason}</p>
            <RecordFacts
              facts={[
                ["Asked by", row.requestedBy],
                ["Asked at", stamp(row.createdAt, row)],
                ["Approved by", row.approvedBy],
                ["Approved at", row.approvedAt ? stamp(row.approvedAt, row) : undefined],
                ["Rejected by", row.rejectionReason ? row.rejectedBy : undefined],
                ["Why it was rejected", row.rejectionReason],
                ["Receipt", row.receiptId ?? "Not recorded"],
                ["Invoice", row.invoiceId],
                ["Business day", refundDate(row)],
              ]}
            />
          </div>
        )}
        emptyText={all.length ? "No refunds match this view." : "No refunds yet."}
        notice={notice}
        sheetHidden={Boolean(operation)}
      />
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
                  ? "This records your decision. Paying the customer back is a separate step."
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
                    There is nothing left to refund on this receipt for this way of paying.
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
