import type { BillingRecord, TransactionState } from "@/lib/transaction-engine";
import { majorFromMinor } from "@/payments/money";

/** Invoice operational balances, not a replacement for the finance ledger. Null = insufficient evidence. */
export type InvoiceBalance = {
  currency: string;
  customerDue: number | null;
  receivable: number | null;
  paid: number | null;
};

export type InvoiceOverview = {
  currency: string;
  invoiced: number;
  outstanding: number;
  receivables: number;
  paid: number;
  openCount: number;
  unknownCount: number;
  overdue: number;
};

export function invoiceBalanceFromState(
  invoice: BillingRecord,
  state: Pick<TransactionState, "marketplaceReceivables" | "paymentOperations" | "orders">,
  currency: string,
): InvoiceBalance | undefined {
  if (invoice.status === "VOID") return { currency, customerDue: 0, receivable: 0, paid: 0 };
  if (invoice.status !== "PROVIDER_RECEIVABLE")
    return {
      currency,
      customerDue: Math.max(0, invoice.total - invoice.paid),
      receivable: 0,
      paid: invoice.paid,
    };
  const r = state.marketplaceReceivables.find(
    (row) =>
      row.invoiceId === invoice.id &&
      row.status !== "CANCELLED" &&
      row.currency === currency &&
      (!invoice.tenantId || row.tenantId === invoice.tenantId) &&
      (!invoice.branchId || row.branchId === invoice.branchId),
  );
  if (!r) return undefined;
  const order = state.orders.find(
    (o) => o.id === r.orderId && o.tenantId === r.tenantId && o.branchId === r.branchId,
  );
  const obligation = state.paymentOperations?.custodyObligations.find(
    (o) => o.orderId === r.orderId && o.tenantId === r.tenantId && o.branchId === r.branchId,
  );
  const expectedCash = Math.max(
    Number(r.metadata?.["cashAmountDue"] ?? 0),
    Number(order?.externalSource?.cashAmountDue ?? 0),
  );
  const expected = r.platformExpectedAmount ?? r.externallyCollectedAmount;
  const customerDue = obligation
    ? obligation.status !== "CANCELLED" &&
      obligation.currency === currency &&
      Number.isSafeInteger(obligation.amountDueMinor) &&
      Number.isSafeInteger(obligation.collectedMinor) &&
      obligation.amountDueMinor > 0 &&
      obligation.collectedMinor >= 0
      ? majorFromMinor(Math.max(0, obligation.amountDueMinor - obligation.collectedMinor), currency)
      : null
    : expectedCash > 0 ||
        (expected === 0 && r.settledAmount === 0 && invoice.total > 0 && r.status !== "SETTLED")
      ? null
      : 0;
  const receivable =
    Number.isFinite(expected) &&
    expected >= 0 &&
    Number.isFinite(r.settledAmount) &&
    r.settledAmount >= 0
      ? Math.max(0, expected - r.settledAmount)
      : null;
  const paid =
    Number.isFinite(r.settledAmount) &&
    r.settledAmount >= 0 &&
    Number.isFinite(r.merchantCollectedAmount ?? 0) &&
    (r.merchantCollectedAmount ?? 0) >= 0
      ? r.settledAmount + (r.merchantCollectedAmount ?? 0)
      : null;
  return { currency, customerDue, receivable, paid };
}

export function summarizeInvoiceBalances(
  rows: { invoice: BillingRecord; balance: InvoiceBalance | undefined }[],
  currency: string,
  now = Date.now(),
): InvoiceOverview {
  const result: InvoiceOverview = {
    currency,
    invoiced: 0,
    outstanding: 0,
    receivables: 0,
    paid: 0,
    openCount: 0,
    unknownCount: 0,
    overdue: 0,
  };
  for (const { invoice, balance } of rows) {
    if (["VOID", "MERGED", "SPLIT"].includes(invoice.status)) continue;
    result.invoiced += invoice.total;
    if (
      !balance ||
      balance.customerDue === null ||
      balance.receivable === null ||
      balance.paid === null
    )
      result.unknownCount++;
    const due = balance?.customerDue ?? 0;
    result.outstanding += due;
    result.receivables += balance?.receivable ?? 0;
    result.paid += balance?.paid ?? 0;
    if (due > 0) {
      result.openCount++;
      const date = Date.parse(invoice.dueAt);
      if (Number.isFinite(date) && date < now) result.overdue += due;
    }
  }
  return result;
}
