import type { PaymentRecord, ReceiptRecord, TransactionState } from "@/lib/transaction-engine";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import type { PaymentTransaction } from "./types";
import { parseMajorAmount, sumMinor } from "./money";

const cleared = (payment: PaymentRecord) =>
  ["SETTLED", "NOT_REQUIRED"].includes(payment.settlementStatus);

function scopedPayments(
  state: TransactionState,
  receipt: ReceiptRecord,
  method: string,
  currency: string,
) {
  const tenantId = receipt.tenantId ?? state.tenantId;
  return state.payments.filter(
    (p) =>
      p.invoiceId === receipt.invoiceId &&
      p.method === method &&
      p.currency === currency &&
      (!p.tenantId || p.tenantId === tenantId) &&
      (receipt.branchId && p.branchId
        ? p.branchId === receipt.branchId
        : p.branch === receipt.branch),
  );
}

/** Authoritative collection allocations, never an unallocated or merely entered reference.
 * Legacy migrations label old payments CONFIRMED even when their settlement was pending:
 * that projection is not independent confirmation evidence.
 */
export function refundCollectionSources(
  state: TransactionState,
  receipt: ReceiptRecord,
  method: string,
  currency: string,
) {
  const tenantId = receipt.tenantId ?? state.tenantId;
  const branchId = receipt.branchId;
  if (!tenantId || !branchId || tenantId !== state.tenantId) return [];
  const repository = getConfigurationRepository();
  const configured = repository
    .listPaymentMethods(tenantId, true)
    .find((candidate) => candidate.code === method || candidate.id === method);
  if (!configured) return [];
  const payments = scopedPayments(state, receipt, method, currency);
  const operations = state.paymentOperations;
  if (!operations) return [];
  return operations.transactions.flatMap((transaction) => {
    if (
      transaction.tenantId !== tenantId ||
      transaction.branchId !== branchId ||
      transaction.currency !== currency ||
      transaction.direction !== "COLLECTION" ||
      !["CONFIRMED", "MANUALLY_CONFIRMED"].includes(transaction.status) ||
      !transaction.confirmedAt ||
      ![configured.id, configured.code].includes(transaction.paymentMethodId)
    )
      return [];
    const migrated = transaction.metadata["migratedFrom"];
    if (typeof migrated === "string" && !payments.some((p) => p.id === migrated && cleared(p)))
      return [];
    const allocated = operations.allocations.filter(
      (a) =>
        a.paymentTransactionId === transaction.id &&
        a.invoiceId === receipt.invoiceId &&
        a.tenantId === tenantId &&
        a.branchId === branchId &&
        a.currency === currency &&
        Number.isSafeInteger(a.amountMinor) &&
        a.amountMinor > 0,
    );
    const allocatedMinor = Math.min(
      transaction.amountMinor,
      sumMinor(allocated.map((a) => a.amountMinor)),
    );
    if (!Number.isSafeInteger(allocatedMinor) || allocatedMinor <= 0) return [];
    return [
      {
        transaction,
        allocatedMinor,
        legacyIds: allocated.map((a) => a.legacyPaymentId).filter(Boolean),
      },
    ];
  });
}

function matchesPayment(
  source: { transaction: PaymentTransaction; legacyIds: (string | undefined)[] },
  payment: PaymentRecord,
) {
  const tx = source.transaction;
  if (source.legacyIds.includes(payment.id) || tx.metadata["legacyPaymentId"] === payment.id)
    return true;
  const ref = payment.reference?.trim().toUpperCase();
  return (
    !!ref &&
    [tx.providerTransactionId, tx.customerReference, `${tx.id}-${payment.invoiceId}`].some(
      (value) => value?.trim().toUpperCase() === ref,
    )
  );
}

/** Reserve requests against actually collected funds, across all receipts for the invoice.
 * Collection confirmation is distinct from eventual provider/bank settlement.
 */
export function refundableReceiptMinor(
  state: TransactionState,
  receipt: ReceiptRecord,
  method: string,
  currency: string,
  excludeId?: string,
) {
  const payments = scopedPayments(state, receipt, method, currency);
  const settled = sumMinor(
    payments.filter(cleared).map((p) => parseMajorAmount(p.amount, currency)),
  );
  const pending = payments.filter((p) => p.settlementStatus === "PENDING");
  const pendingRemaining = new Map(
    pending.map((p) => [p.id, parseMajorAmount(p.amount, currency)]),
  );
  let confirmedPending = 0;
  for (const source of refundCollectionSources(state, receipt, method, currency)) {
    if (typeof source.transaction.metadata["migratedFrom"] === "string") continue;
    // A collection can cover more than one invoice or payment; count its allocated
    // amount only once, and do not count already-cleared legacy payment amounts twice.
    let capacity = source.allocatedMinor;
    for (const payment of payments.filter(cleared)) {
      if (matchesPayment(source, payment))
        capacity = Math.max(0, capacity - parseMajorAmount(payment.amount, currency));
    }
    for (const payment of pending) {
      if (!matchesPayment(source, payment)) continue;
      const available = pendingRemaining.get(payment.id) ?? 0;
      const amount = Math.min(capacity, Math.max(0, available));
      confirmedPending += amount;
      pendingRemaining.set(payment.id, available - amount);
      capacity -= amount;
    }
  }
  const collected = sumMinor([settled, confirmedPending]);
  const evidenced = sumMinor(
    receipt.paymentBreakdown
      .filter((payment) => payment.method === method)
      .map((payment) => parseMajorAmount(payment.amount, currency)),
  );
  const reserved = sumMinor(
    state.refunds
      .filter(
        (refund) =>
          refund.invoiceId === receipt.invoiceId &&
          refund.method === method &&
          refund.status !== "REJECTED" &&
          refund.id !== excludeId,
      )
      .map((refund) => Math.max(0, parseMajorAmount(refund.amount, currency))),
  );
  return Math.max(
    0,
    Math.min(collected, evidenced, parseMajorAmount(receipt.paidAmount, currency)) - reserved,
  );
}
