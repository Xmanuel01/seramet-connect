import type { BillingRecord, TransactionState } from "@/lib/transaction-engine";
import type { AppOrderBalance } from "@/payments/app-order-balance";
import type { InvoiceBalance } from "@/lib/invoice-overview";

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

/** Operational list grouping only. Marketplace credit is not a till payment or provider payout. */
export type InvoiceCollectionStatus = "paid" | "unpaid" | "pending" | "other";
export type InvoiceListRow = BillingRecord & {
  collectionStatus: InvoiceCollectionStatus;
  balance?: InvoiceBalance;
};

/** Undefined means the local working set lacks evidence; use the server list projection. */
export function invoiceCollectionStatus(
  invoice: BillingRecord,
  state: Pick<TransactionState, "marketplaceReceivables" | "paymentOperations" | "orders">,
): InvoiceCollectionStatus | undefined {
  if (["VOID", "MERGED", "SPLIT"].includes(invoice.status)) return "other";
  if (invoice.status === "PENDING") return "pending";
  if (invoice.status !== "PROVIDER_RECEIVABLE") {
    if (invoice.paymentStatus === "PAID") return "paid";
    return invoice.paid < invoice.total ? "unpaid" : "other";
  }

  const receivable = state.marketplaceReceivables.find(
    (row) =>
      row.invoiceId === invoice.id &&
      (!invoice.tenantId || row.tenantId === invoice.tenantId) &&
      (!invoice.branchId || row.branchId === invoice.branchId) &&
      row.status !== "CANCELLED",
  );
  if (!receivable) return undefined;
  const obligations =
    state.paymentOperations?.custodyObligations.filter(
      (row) =>
        row.orderId === receivable.orderId &&
        row.tenantId === receivable.tenantId &&
        row.branchId === receivable.branchId,
    ) ?? [];
  if (
    obligations.some((row) => row.status !== "CANCELLED" && row.amountDueMinor > row.collectedMinor)
  )
    return "unpaid";
  if (
    receivable.status === "DISPUTED" ||
    obligations.some(
      (row) =>
        row.status === "DISPUTED" ||
        row.status === "CANCELLED" ||
        !Number.isFinite(row.amountDueMinor) ||
        !Number.isFinite(row.collectedMinor) ||
        row.amountDueMinor <= 0 ||
        row.collectedMinor < 0,
    )
  )
    return "pending";

  const order = state.orders.find(
    (row) =>
      row.id === receivable.orderId &&
      row.branchId === receivable.branchId &&
      row.tenantId === receivable.tenantId,
  );
  const originallyCashDue = Math.max(
    Number(receivable.metadata?.["cashAmountDue"] ?? 0),
    Number(order?.externalSource?.cashAmountDue ?? 0),
  );
  if (originallyCashDue > 0 && obligations.length === 0) return undefined;
  if (
    (receivable.platformExpectedAmount ?? receivable.externallyCollectedAmount) > 0 ||
    receivable.status === "SETTLED" ||
    obligations.some((row) => row.amountDueMinor > 0 && row.collectedMinor >= row.amountDueMinor)
  )
    return "paid";
  return "pending";
}
