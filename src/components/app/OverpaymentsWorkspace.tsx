import type { Loading } from "@/lib/loading";
import { useState } from "react";
import { ExtraMoneyActions } from "@/components/app/ExtraMoney";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordFacts, RecordList, RecordSearch } from "@/components/app/RecordList";
import { StaffTips } from "@/components/app/StaffTips";
import { Btn, Status } from "@/components/app/ui";
import { useAppContext } from "@/lib/app-context";
import { formatDate, formatDateTime } from "@/lib/currency";
import { matchesSearch } from "@/lib/matches-search";
import type { TransactionState } from "@/lib/transaction-engine";
import { reportError } from "@/lib/user-facing-error";
import { formatMinor, sumMinor } from "@/payments/money";
import {
  overpaymentApproverPermission,
  overpaymentAvailableMinor,
  overpaymentName,
  overpaymentOwedMinor,
} from "@/payments/overpayments";
import { tipsOwedMinor } from "@/payments/tip-payouts";
import type { Overpayment, OverpaymentSettlement } from "@/payments/types";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

const views = [
  { key: "open", label: "Still owed" },
  { key: "approval", label: "To approve" },
  { key: "refunds", label: "To send" },
  { key: "credit", label: "Customer credit" },
  { key: "tips", label: "Staff tips" },
  { key: "all", label: "All" },
] as const;
type View = (typeof views)[number]["key"];

const useNames: Record<OverpaymentSettlement["type"], string> = {
  CASH: "Returned in cash",
  INVOICE: "Used on a bill",
  TIP: "Left as a tip",
  REFUND: "Sent back",
};
const stageNames: Record<OverpaymentSettlement["status"], string> = {
  AWAITING_APPROVAL: "Waiting for approval",
  PENDING: "Waiting to be sent",
  COMPLETED: "Done",
  FAILED: "Failed",
  REJECTED: "Refused",
  CANCELLED: "Withdrawn",
};

/** Payments, Overpayments: money paid above bills, every use of it, and tips owed to staff. */
export function OverpaymentsWorkspace({
  state,
  loading,
  mutate,
}: {
  state: TransactionState;
  loading: Loading;
  mutate: (action: string, payload: unknown) => Promise<unknown>;
}) {
  const { activeTenantId, branchId, isAllBranches, branchRecords, currentUser, hasPermission } =
    useAppContext();
  const [view, setView] = useState<View>("open");
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState("");
  const [notice, setNotice] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const all = (state.paymentOperations?.overpayments ?? []).filter(
    (row) => row.tenantId === activeTenantId && (isAllBranches || row.branchId === branchId),
  );
  const currency = getConfigurationRepository().getTenant(activeTenantId).defaultCurrency;
  const methods = new Map(
    getConfigurationRepository()
      .listPaymentMethods(activeTenantId, false)
      .map((method) => [method.id, method.displayName]),
  );
  const waiting = (row: Overpayment) =>
    row.settlements.find((use) => use.status === "AWAITING_APPROVAL");
  const toSend = (row: Overpayment) =>
    row.settlements.find((use) => use.type === "REFUND" && use.status === "PENDING");
  const inView = (row: Overpayment) =>
    view === "all" ||
    (view === "open" && overpaymentOwedMinor(row) > 0) ||
    (view === "approval" && Boolean(waiting(row))) ||
    (view === "refunds" && Boolean(toSend(row))) ||
    (view === "credit" && row.heldAs === "CUSTOMER_CREDIT" && overpaymentOwedMinor(row) > 0);
  const rows = all.filter(
    (row) =>
      inView(row) &&
      matchesSearch(search, [
        row.reference,
        row.invoiceId,
        row.customerName,
        row.appOrder?.app,
        row.appOrder?.orderNumber,
        row.customerPhone,
        row.paymentTransactionId,
        ...row.settlements.flatMap((use) => [use.reference, use.invoiceId]),
      ]),
  );
  const money = (minor: number) => formatMinor(minor, currency);
  const run = async (action: string, payload: unknown, done: string) => {
    if (busy) return;
    setBusy(true);
    setNotice("");
    try {
      await mutate(action, payload);
      setNote("");
      setNotice(done);
    } catch (error) {
      setNotice(reportError(error, "That didn't save. Try again."));
    } finally {
      setBusy(false);
    }
  };
  const tipsOwed = sumMinor(
    branchRecords
      .filter((branch) => isAllBranches || branch.id === branchId)
      .map((branch) =>
        tipsOwedMinor(state, { tenantId: activeTenantId, branchId: branch.id, currency }),
      ),
  );
  const statusOf = (row: Overpayment) => (
    <Status>
      {row.status === "REVERSED"
        ? "Reversed"
        : waiting(row)
          ? "Waiting for approval"
          : toSend(row)
            ? "Waiting to be sent"
            : row.status === "SETTLED"
              ? "Settled"
              : row.heldAs === "CUSTOMER_CREDIT"
                ? "Customer credit"
                : "Not decided"}
    </Status>
  );
  const nameOf = overpaymentName;
  /** Everything held for the same person, by phone. */
  const heldFor = (row: Overpayment) =>
    sumMinor(
      all
        .filter((other) => other.customerPhone && other.customerPhone === row.customerPhone)
        .map(overpaymentOwedMinor),
    );
  const actionsFor = (row: Overpayment) => {
    if (row.branchId !== branchId || isAllBranches)
      return overpaymentOwedMinor(row) > 0 ? (
        <p className="text-[13px] text-muted-foreground">Choose this branch to use the money.</p>
      ) : null;
    const request = waiting(row);
    if (request) {
      const may =
        hasPermission(overpaymentApproverPermission(request.type)) &&
        request.requestedById !== currentUser.id;
      const decide = (decision: string, done: string) =>
        void run(
          "decideOverpayment",
          { overpaymentId: row.id, settlementId: request.id, decision, reason: note },
          done,
        );
      return (
        <div className="grid gap-2">
          <p className="text-[13px]">
            {request.requestedBy} asked: {useNames[request.type].toLowerCase()},{" "}
            {money(request.amountMinor)}
          </p>
          {may ? (
            <>
              <NoteBox label="Reason, if you refuse" value={note} onChange={setNote} />
              <div className="grid grid-cols-2 gap-2">
                <Btn
                  variant="primary"
                  disabled={busy}
                  onClick={() => decide("APPROVE", "Approved.")}
                >
                  Approve
                </Btn>
                <Btn
                  variant="danger"
                  disabled={busy || note.trim().length < 3}
                  onClick={() => decide("REJECT", "Refused. The money can be used again.")}
                >
                  Refuse
                </Btn>
              </div>
            </>
          ) : (
            <Btn
              disabled={busy || request.requestedById !== currentUser.id}
              onClick={() => decide("CANCEL", "Withdrawn.")}
            >
              Withdraw request
            </Btn>
          )}
        </div>
      );
    }
    const refund = toSend(row);
    if (refund) {
      const finish = (outcome: "SENT" | "FAILED", done: string) =>
        void run(
          "finishOverpaymentRefund",
          {
            overpaymentId: row.id,
            settlementId: refund.id,
            outcome,
            ...(outcome === "SENT" ? { reference: note } : { reason: note }),
          },
          done,
        );
      return hasPermission(permissions.paymentsRefundApprove) ? (
        <div className="grid gap-2">
          <p className="text-[13px]">
            Send {money(refund.amountMinor)}
            {refund.sendTo ? ` to ${refund.sendTo}` : ""}, then enter its code.
          </p>
          <NoteBox label="Code, or what went wrong" value={note} onChange={setNote} />
          <div className="grid grid-cols-2 gap-2">
            <Btn
              variant="primary"
              disabled={busy || note.trim().length < 3}
              onClick={() => finish("SENT", "Refund saved.")}
            >
              Sent
            </Btn>
            <Btn
              variant="danger"
              disabled={busy || note.trim().length < 3}
              onClick={() => finish("FAILED", "Marked as failed. The money can be used again.")}
            >
              Failed
            </Btn>
          </div>
        </div>
      ) : (
        <p className="text-[13px] text-muted-foreground">
          Waiting for someone who can approve refunds to send it.
        </p>
      );
    }
    if (overpaymentAvailableMinor(row) <= 0) return null;
    return (
      <ExtraMoneyActions
        key={`${row.id}:${row.updatedAt}`}
        row={row}
        state={state}
        mutate={mutate}
        onDone={setNotice}
      />
    );
  };

  return (
    <div className="grid gap-3 p-3">
      <TotalsStrip
        loading={loading}
        items={[
          {
            label: "Owed to customers",
            value: money(sumMinor(all.map(overpaymentOwedMinor))),
          },
          {
            label: "To approve",
            value: all.filter(waiting).length,
            warn: all.some((row) => waiting(row)),
          },
          {
            label: "To send",
            value: all.filter(toSend).length,
            warn: all.some((row) => toSend(row)),
          },
          { label: "Tips owed to staff", value: money(tipsOwed) },
        ]}
      />
      <RecordSearch
        label="overpayments"
        placeholder={view === "tips" ? "Staff or code" : "Code, bill, customer or phone"}
        value={search}
        onChange={setSearch}
      />
      <ViewChips
        label="Which overpayments"
        views={views}
        value={view}
        onChange={(next) => {
          setView(next);
          setOpenId("");
        }}
      />
      {view === "tips" ? (
        <StaffTips
          key={branchId}
          state={state}
          mutate={mutate}
          search={(values) => matchesSearch(search, values)}
        />
      ) : (
        <RecordList
          loading={loading}
          label="Overpayments"
          one="overpayment"
          nameLabel="Customer"
          rows={rows}
          name={nameOf}
          openId={openId}
          onOpen={(id) => {
            setOpenId(id);
            setNote("");
            setNotice("");
          }}
          columns={[
            { label: "Bill", cell: (row) => row.invoiceId ?? "—", className: "num" },
            { label: "Code", cell: (row) => row.reference ?? "—", className: "num" },
            {
              label: "Day",
              cell: (row) => formatDate(row.createdAt),
              className: "text-muted-foreground",
            },
            { label: "Status", cell: statusOf },
            { label: "Still owed", cell: (row) => money(overpaymentOwedMinor(row)), right: true },
          ]}
          phone={(row) => ({
            title: nameOf(row),
            sub: [
              row.customerName && row.appOrder
                ? `${row.appOrder.app} ${row.appOrder.orderNumber}`
                : row.invoiceId,
              row.reference,
              formatDate(row.createdAt),
            ]
              .filter(Boolean)
              .join(" · "),
            amount: money(overpaymentOwedMinor(row)),
            status: statusOf(row),
          })}
          heading={(row) => ({
            title: `${money(overpaymentOwedMinor(row))} still owed`,
            description: `${nameOf(row)} · ${row.invoiceId ?? row.paymentTransactionId}`,
          })}
          details={(row) => (
            <div className="space-y-3 text-[13px]">
              {statusOf(row)}
              {row.settlements.length > 0 && (
                <ul aria-label="How it was used" className="divide-y divide-border border-y">
                  {row.settlements.map((use) => (
                    <li key={use.id} className="grid gap-1 py-2">
                      <span className="flex justify-between gap-3 font-semibold">
                        <span>
                          {use.invoiceId ? `Used on ${use.invoiceId}` : useNames[use.type]}
                        </span>
                        <span className="num">{money(use.amountMinor)}</span>
                      </span>
                      <span className="text-[12px] text-muted-foreground">
                        {[
                          stageNames[use.status],
                          formatDateTime(use.completedAt ?? use.requestedAt),
                          `asked by ${use.requestedBy}`,
                          use.decidedBy && use.decidedById !== use.requestedById
                            ? `${use.status === "REJECTED" ? "refused" : "approved"} by ${use.decidedBy}`
                            : "",
                          use.reference ? `code ${use.reference}` : "",
                          use.failureReason ?? use.decisionReason ?? "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <RecordFacts
                facts={[
                  ["Paid above the bill", money(row.amountMinor)],
                  [
                    "Delivery app order",
                    row.appOrder ? `${row.appOrder.app} ${row.appOrder.orderNumber}` : undefined,
                  ],
                  ["Paid by", methods.get(row.paymentMethodId) ?? "Payment"],
                  ["Code", row.reference],
                  ["Payment", row.paymentTransactionId],
                  ["Taken by", row.createdBy],
                  ["Phone", row.customerPhone],
                  [
                    "All credit for this customer",
                    row.customerPhone ? money(heldFor(row)) : undefined,
                  ],
                  [
                    "Branch",
                    isAllBranches
                      ? branchRecords.find((branch) => branch.id === row.branchId)?.name
                      : undefined,
                  ],
                ]}
              />
            </div>
          )}
          actions={actionsFor}
          emptyText={
            all.length ? "Nothing in this view." : "No customer has paid more than their bill."
          }
          notice={notice}
        />
      )}
    </div>
  );
}

function NoteBox({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="grid gap-1 text-[12px] font-semibold text-muted-foreground">
      {label}
      <input
        value={value}
        maxLength={300}
        onChange={(event) => onChange(event.target.value)}
        className="h-10 rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none"
      />
    </label>
  );
}
