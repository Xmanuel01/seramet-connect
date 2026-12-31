import { useState } from "react";
import { Btn } from "@/components/app/ui";
import { useAppContext } from "@/lib/app-context";
import type { TransactionState } from "@/lib/transaction-engine";
import { reportError } from "@/lib/user-facing-error";
import { formatMinor, majorFromMinor, parseMajorAmount } from "@/payments/money";
import { openBalanceMinor } from "@/payments/mpesa-matching";
import {
  overpaymentApproverPermission,
  overpaymentAvailableMinor,
  overpaymentPolicy,
} from "@/payments/overpayments";
import type { Overpayment, OverpaymentSettlement } from "@/payments/types";
import { permissions } from "@/platform/permissions";

type Choice = OverpaymentSettlement["type"] | "CREDIT";
type Mutate = (action: string, payload: unknown) => Promise<unknown>;

const field =
  "h-10 w-full rounded-md border border-border bg-card px-3 text-[13px] text-foreground outline-none";
const labelStyle = "grid gap-1 text-[12px] font-semibold text-muted-foreground";

/** What to do with money a customer paid above the bill: the choices this branch allows. */
export function ExtraMoneyActions({
  row,
  state,
  mutate,
  onDone,
}: {
  row: Overpayment;
  state: TransactionState;
  mutate: Mutate;
  onDone: (message: string) => void;
}) {
  const { hasPermission } = useAppContext();
  const [choice, setChoice] = useState<Choice | "">("");
  const available = overpaymentAvailableMinor(row);
  const [amount, setAmount] = useState(String(majorFromMinor(available, row.currency)));
  const [invoiceId, setInvoiceId] = useState("");
  const [name, setName] = useState(row.customerName === "Walk-in" ? "" : (row.customerName ?? ""));
  const [phone, setPhone] = useState(row.customerPhone ?? "");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const policy = overpaymentPolicy(state, row.tenantId, row.branchId);
  const bills = state.bills.filter(
    (bill) =>
      bill.branchId === row.branchId &&
      ["OPEN", "PARTIAL", "PENDING"].includes(bill.status) &&
      openBalanceMinor(bill, row.currency) > 0,
  );
  const choices = (
    [
      ["CASH", "Give it back in cash", policy.cash],
      ["INVOICE", "Pay another bill", policy.invoice && bills.length > 0],
      ["CREDIT", "Keep it for next time", policy.credit],
      ["TIP", "It's a tip", policy.tip],
      ["REFUND", "Send it back", policy.refund],
    ] as const
  ).filter(([, , allowed]) => allowed);
  if (available <= 0 || !hasPermission(permissions.paymentsCollect)) return null;

  const pick = (next: Choice) => {
    setChoice(next);
    setError("");
  };
  const bill = bills.find((item) => item.id === invoiceId);
  const save = async () => {
    if (!choice || busy) return;
    setError("");
    let amountMinor: number;
    try {
      amountMinor = parseMajorAmount(Number(amount), row.currency);
    } catch {
      setError("Enter the amount in numbers.");
      return;
    }
    if (choice === "INVOICE" && !bill) {
      setError("Choose the bill.");
      return;
    }
    setBusy(true);
    try {
      if (choice === "CREDIT")
        await mutate("keepOverpaymentAsCredit", {
          overpaymentId: row.id,
          customerName: name,
          customerPhone: phone,
        });
      else
        await mutate("settleOverpayment", {
          overpaymentId: row.id,
          type: choice,
          amountMinor:
            choice === "INVOICE"
              ? Math.min(amountMinor, openBalanceMinor(bill!, row.currency))
              : amountMinor,
          ...(choice === "INVOICE" ? { invoiceId } : {}),
          ...(choice === "TIP" ? { customerConsent: consent } : {}),
          ...(choice === "REFUND" ? { phone } : {}),
        });
      const waits =
        choice !== "CREDIT" &&
        choice !== "INVOICE" &&
        !hasPermission(overpaymentApproverPermission(choice)) &&
        (policy.approvalLimitMinor === undefined || amountMinor > policy.approvalLimitMinor);
      setChoice("");
      onDone(
        waits
          ? "Sent for approval. Don't hand anything over yet."
          : {
              CASH: `Give the customer ${formatMinor(amountMinor, row.currency)} from the drawer.`,
              INVOICE: `Used on ${invoiceId}.`,
              CREDIT: `Kept for ${name.trim()}.`,
              TIP: "Saved as a tip.",
              REFUND: "Send the money, then enter its code under Payments, Overpayments.",
            }[choice],
      );
    } catch (cause) {
      setError(reportError(cause, "That didn't save. Try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-3">
      <div role="group" aria-label="What to do with the extra" className="grid grid-cols-2 gap-2">
        {choices.map(([key, label]) => (
          <Btn
            key={key}
            variant={choice === key ? "primary" : "default"}
            aria-pressed={choice === key}
            onClick={() => pick(key)}
          >
            {label}
          </Btn>
        ))}
      </div>
      {choice && (
        <div className="grid gap-2">
          {choice !== "CREDIT" && (
            <label className={labelStyle}>
              Amount
              <input
                inputMode="decimal"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                className={field}
              />
            </label>
          )}
          {choice === "INVOICE" && (
            <label className={labelStyle}>
              Bill
              <select
                value={invoiceId}
                onChange={(event) => setInvoiceId(event.target.value)}
                className={field}
              >
                <option value="">Choose a bill</option>
                {bills.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.id} · {item.customer} ·{" "}
                    {formatMinor(openBalanceMinor(item, row.currency), row.currency)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {choice === "CREDIT" && (
            <label className={labelStyle}>
              Customer
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                className={field}
              />
            </label>
          )}
          {(choice === "CREDIT" || choice === "REFUND") && (
            <label className={labelStyle}>
              Phone
              <input
                inputMode="tel"
                value={phone}
                onChange={(event) => setPhone(event.target.value.replace(/[^+0-9]/g, ""))}
                className={field}
              />
            </label>
          )}
          {choice === "TIP" && (
            <label className="flex items-center gap-2 text-[13px]">
              <input
                type="checkbox"
                checked={consent}
                onChange={(event) => setConsent(event.target.checked)}
              />
              The customer said it's a tip
            </label>
          )}
          {error && (
            <p role="alert" className="text-[13px] text-danger">
              {error}
            </p>
          )}
          <Btn
            variant="primary"
            disabled={
              busy ||
              (choice === "TIP" && !consent) ||
              (choice === "CREDIT" && (!name.trim() || !phone.trim()))
            }
            onClick={() => void save()}
          >
            {busy ? "Saving..." : "Save"}
          </Btn>
        </div>
      )}
    </div>
  );
}
