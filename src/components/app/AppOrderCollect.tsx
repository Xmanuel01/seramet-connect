import { useRef, useState } from "react";
import { Btn } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatMoney } from "@/lib/currency";
import type { BillingRecord, TransactionState } from "@/lib/transaction-engine";
import type { AppOrderBalance } from "@/payments/app-order-balance";
import { majorFromMinor, parseMajorAmount } from "@/payments/money";
import { canOverpay, overpaymentName } from "@/payments/overpayments";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

/** What is typed so far, or nothing while it is not an amount of money (12., 1200.001). */
function minorOf(typed: string, currency: string) {
  try {
    return typed.trim() ? parseMajorAmount(typed.trim(), currency) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Clears the pay-on-delivery part of a delivery-app invoice with whatever was actually paid.
 * The part the app owes is left alone; it clears when the app's payout is matched.
 */
export function AppOrderCollect({
  invoice,
  invoiceName,
  appName,
  balance,
  tenantId,
  canCollect,
  mutate,
  onDone,
  uncertain,
  onUncertain,
}: {
  invoice: BillingRecord;
  invoiceName: string;
  /** The delivery app, by the name the business set up. */
  appName: string;
  balance: AppOrderBalance;
  tenantId: string;
  canCollect: boolean;
  mutate: (
    action: "recordDirectCompanyCollection",
    payload: unknown,
  ) => Promise<{ state?: TransactionState; offline?: boolean } | undefined>;
  onDone: (message: string) => void;
  /** A payment for this invoice has no confirmed result. The page keeps it, so closing the
      invoice cannot make the same money collectable twice. */
  uncertain: boolean;
  onUncertain: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [methodId, setMethodId] = useState("");
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState("");
  if (!balance.obligationId || balance.toCollect <= 0) return null;
  const methods = getConfigurationRepository()
    .listPaymentMethods(tenantId, false)
    .filter(
      (method) =>
        method.enabled &&
        ["CASH", "DIGITAL_WALLET", "CARD", "BANK_TRANSFER"].includes(method.category),
    );
  const method = methods.find((candidate) => candidate.id === methodId);
  const cash = method?.category === "CASH";
  /** Sent above what the app asked for; kept as the customer's credit. */
  const typedMinor = minorOf(amount, balance.currency);
  const extra =
    canOverpay(method) && typedMinor !== undefined
      ? majorFromMinor(
          Math.max(0, typedMinor - parseMajorAmount(balance.toCollect, balance.currency)),
          balance.currency,
        )
      : 0;

  const start = () => {
    if (!canCollect || inFlight.current) return;
    setMethodId(methods[0]?.id ?? "");
    setAmount(String(balance.toCollect));
    setReference("");
    setError(
      uncertain
        ? "Previous payment is unconfirmed. Refresh and verify it before collecting again."
        : "",
    );
    setOpen(true);
  };

  const confirm = async () => {
    if (!canCollect || inFlight.current || uncertain || !balance.obligationId) return;
    const value = Number(amount);
    if (!method) return setError("Choose how the money was paid.");
    if (typedMinor === undefined || typedMinor <= 0) return setError("Enter the amount received.");
    if (value > balance.toCollect && !extra)
      return setError(
        cash
          ? `Give ${formatMoney(value - balance.toCollect)} change and enter ${formatMoney(balance.toCollect)}.`
          : `Only ${formatMoney(balance.toCollect)} is left to collect.`,
      );
    if (!cash && !reference.trim()) return setError("Enter the transaction reference.");
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const amountMinor = parseMajorAmount(value, balance.currency);
      const result = await mutate("recordDirectCompanyCollection", {
        input: {
          obligationId: balance.obligationId,
          amountMinor,
          paymentMethodId: method.id,
          ...(extra > 0 ? { keepOverpayment: true } : {}),
          ...(reference.trim() ? { reference: reference.trim() } : {}),
        },
      });
      const obligation = result?.state?.paymentOperations?.custodyObligations.find(
        (candidate) => candidate.id === balance.obligationId && candidate.tenantId === tenantId,
      );
      const previouslyCollected = parseMajorAmount(balance.collected, balance.currency);
      if (
        result?.offline ||
        !obligation ||
        obligation.collectedMinor <
          previouslyCollected + amountMinor - parseMajorAmount(extra, balance.currency)
      ) {
        onUncertain();
        setError("Payment confirmation unavailable. Verify the collection before trying again.");
        return;
      }
      setOpen(false);
      const kept = result?.state?.paymentOperations?.overpayments?.[0];
      onDone(
        extra > 0 && kept
          ? `${formatMoney(value)} received for ${invoiceName}. ${formatMoney(extra)} ${kept.heldAs === "CUSTOMER_CREDIT" ? "is credit for" : "is still owed to"} ${overpaymentName(kept)}${kept.customerName && kept.appOrder ? ` (${kept.appOrder.app} ${kept.appOrder.orderNumber})` : ""}. See Payments, Overpayments.`
          : `${formatMoney(value)} received for ${invoiceName}.`,
      );
    } catch (cause) {
      const status = (cause as { httpStatus?: number } | null)?.httpStatus;
      if (status === undefined || status >= 500 || status === 408 || status === 409) {
        onUncertain();
        setError(
          "Payment result not confirmed. Refresh and verify the collection before retrying.",
        );
      } else {
        setError(cause instanceof Error ? cause.message : "The payment was rejected.");
      }
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  return (
    <>
      <Btn onClick={start} disabled={!canCollect}>
        Collect
      </Btn>
      <Dialog open={open} onOpenChange={(next) => !saving && setOpen(next)}>
        <DialogContent className="max-w-[480px] border-border bg-card">
          <DialogHeader>
            <DialogTitle>Collect payment</DialogTitle>
            <DialogDescription>
              {invoiceName} - {invoice.customer}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 text-[13px]">
            <div className="grid gap-1 rounded-lg border border-border bg-secondary/50 p-3">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">To collect now</span>
                <span className="num text-[20px] font-extrabold">
                  {formatMoney(balance.toCollect)}
                </span>
              </div>
              {balance.appOwes > 0 && (
                <div className="flex items-center justify-between text-muted-foreground">
                  <span>Paid in the app, arrives with its payout</span>
                  <span className="num font-semibold">{formatMoney(balance.appOwes)}</span>
                </div>
              )}
            </div>
            <div>
              <div className="mb-1.5 font-semibold">How it was paid</div>
              <div className="flex flex-wrap gap-2">
                {methods.map((candidate) => (
                  <button
                    key={candidate.id}
                    type="button"
                    onClick={() => {
                      setMethodId(candidate.id);
                      if (!uncertain) setError("");
                    }}
                    className={`rounded-md border px-3 py-2 font-semibold ${methodId === candidate.id ? "border-primary bg-accent text-accent-foreground" : "border-border hover:bg-secondary"}`}
                  >
                    {candidate.displayName}
                  </button>
                ))}
                {methods.length === 0 && (
                  <span className="text-muted-foreground">
                    No payment method is switched on yet.
                  </span>
                )}
              </div>
            </div>
            <label className="grid gap-1 font-semibold">
              Amount received
              <input
                inputMode="decimal"
                value={amount}
                onChange={(event) => {
                  setAmount(event.target.value);
                  if (!uncertain) setError("");
                }}
                className="h-10 rounded-md border border-border bg-card px-3 font-normal"
              />
            </label>
            {!cash && (
              <label className="grid gap-1 font-semibold">
                Transaction reference
                <input
                  value={reference}
                  onChange={(event) => setReference(event.target.value.toUpperCase())}
                  className="h-10 rounded-md border border-border bg-card px-3 font-normal"
                />
              </label>
            )}
            {extra > 0 && (
              <p role="status" className="rounded-lg bg-accent p-3 text-accent-foreground">
                {formatMoney(extra)} more than {appName} asked for. It is kept for the customer and
                is not a sale.
              </p>
            )}
            {error && (
              <p role="alert" className="font-semibold text-destructive">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Btn onClick={() => setOpen(false)} disabled={saving}>
                Cancel
              </Btn>
              <Btn
                variant="primary"
                onClick={() => void confirm()}
                disabled={saving || uncertain || !canCollect}
              >
                {saving ? "Saving..." : "Record payment"}
              </Btn>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
