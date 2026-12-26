import type { BillingRecord } from "@/lib/transaction-engine";
import type { AppOrderBalance } from "@/payments/app-order-balance";

export type InvoiceSettlementPresentation =
  | { kind: "single"; label: string }
  | {
      kind: "split";
      provider: string;
      currency: string;
      cashDue: number;
      providerDue: number;
      cashPercent: number;
    };

/** Display-only status: never changes the invoice, collection or reconciliation records. */
export function invoiceDisplayStatus(
  status: BillingRecord["status"],
  balance: AppOrderBalance | undefined,
  providerSettled: boolean,
) {
  if (status !== "PROVIDER_RECEIVABLE") return status;
  if (!balance) return "PENDING";
  if (balance.toCollect > 0) return "Cash Due";
  if (balance.appOwes > 0) return "Receivable";
  return providerSettled ? "PAID" : "PENDING";
}

/** Present only the remaining obligations; a missing balance is not evidence of payment. */
export function marketplaceSettlementPresentation(
  balance: AppOrderBalance | undefined,
  provider: string,
  providerSettled: boolean,
): InvoiceSettlementPresentation {
  if (!balance) return { kind: "single", label: provider };
  if (balance.toCollect > 0 && balance.appOwes > 0) {
    return {
      kind: "split",
      provider,
      currency: balance.currency,
      cashDue: balance.toCollect,
      providerDue: balance.appOwes,
      cashPercent: (balance.toCollect / (balance.toCollect + balance.appOwes)) * 100,
    };
  }
  if (balance.toCollect > 0) return { kind: "single", label: "Cash" };
  if (balance.appOwes > 0) return { kind: "single", label: provider };
  return { kind: "single", label: providerSettled ? "Settled" : "Pending" };
}
