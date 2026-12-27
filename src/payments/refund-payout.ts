import type { ServerActor } from "@/lib/seramet-auth";
import {
  nextTransactionRecordId,
  normalizeTransactionState,
  type RefundRecord,
  type TransactionState,
} from "@/lib/transaction-engine";
import { currentBusinessDate } from "@/payments/daily-closing";
import { drawerForCashSale } from "@/payments/cash-drawer-selection";
import { parseMajorAmount, sumMinor } from "@/payments/money";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import { refundCollectionSources } from "@/payments/refund-eligibility";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

export type RefundPayoutInput = {
  refundId: string;
  /** M-Pesa reversal code, card reversal reference or bank reference. Not needed for cash. */
  reference?: string;
};

/**
 * The collections a refund is paid back against. Checked before a provider is asked to send the
 * money as well as when it is recorded, so money never leaves for a refund that cannot be recorded.
 */
export function refundPieces(
  state: TransactionState,
  refund: RefundRecord,
  currency: string,
  methodName: string,
) {
  const receipts = state.receipts.filter((row) => row.invoiceId === refund.invoiceId);
  // Refunds approved before receipts were recorded on them can use the invoice's only receipt.
  const receipt = refund.receiptId
    ? receipts.find((row) => row.id === refund.receiptId)
    : receipts.length === 1
      ? receipts[0]
      : undefined;
  if (!receipt) throw new Error("The original refund receipt is unavailable");
  const refundable = (transactionId: string, amountMinor: number) =>
    amountMinor -
    sumMinor(
      state
        .paymentOperations!.refunds.filter(
          (row) =>
            row.originalTransactionId === transactionId &&
            !["FAILED", "REJECTED"].includes(row.status),
        )
        .map((row) => row.amountMinor),
    );
  let remaining = parseMajorAmount(refund.amount, currency);
  const pieces: { transactionId: string; amountMinor: number }[] = [];
  for (const { transaction, allocatedMinor } of refundCollectionSources(
    state,
    receipt,
    refund.method,
    currency,
  )) {
    if (remaining <= 0) break;
    // Never more than this invoice's share of the collection.
    const available = Math.max(0, refundable(transaction.id, allocatedMinor));
    const amountMinor = Math.min(available, remaining);
    if (amountMinor <= 0) continue;
    pieces.push({ transactionId: transaction.id, amountMinor });
    remaining -= amountMinor;
  }
  if (remaining > 0)
    throw new Error(
      `This invoice has no ${methodName} payment left to refund against; check the refund amount`,
    );
  return pieces;
}

/**
 * Pays an approved refund back to the guest and marks it completed.
 *
 * Approving a refund only agrees that the guest is owed money. Until this step the money is
 * still in the till (or with M-Pesa, the card acquirer or the bank), nothing reaches the books,
 * and the branch cannot close its day. Paying out records a refund against the original
 * collection: cash leaves the drawer that is now taking cash, the refund is journalled, and
 * the day's completed refunds include it.
 */
export function payOutRefund(
  state: TransactionState,
  actor: ServerActor,
  input: RefundPayoutInput,
  providerEvidence?: { originalTransactionId: string; receipt: string },
) {
  const next = normalizeTransactionState(state);
  if (next.tenantId !== actor.tenantId) throw new Error("Cross-tenant refund payout denied");
  const refund = next.refunds.find((row) => row.id === input.refundId);
  if (!refund) throw new Error("Selected refund was not found");
  if (refund.branchId && refund.branchId !== actor.branchId)
    throw new Error("Pay out refunds from the branch that approved them");
  if (refund.status === "COMPLETED") return state;
  if (refund.status !== "APPROVED") throw new Error("Only an approved refund can be paid out");

  const repository = getConfigurationRepository();
  const tenant = repository.getTenant(actor.tenantId);
  const currency = tenant.defaultCurrency;
  const method = repository
    .listPaymentMethods(actor.tenantId, true)
    .find((candidate) => candidate.code === refund.method || candidate.id === refund.method);
  if (!method) throw new Error("The refund's payment method is no longer active");
  const linkedDaraja =
    method.providerConnectionId &&
    repository
      .listConnections(actor.tenantId)
      .some(
        (c) =>
          c.id === method.providerConnectionId &&
          c.providerId === "provider-daraja" &&
          c.environment === "SANDBOX",
      );
  if (linkedDaraja && !providerEvidence)
    throw new Error("Use the verified M-Pesa reversal operation for this provider-linked refund");
  const isCash = method.category === "CASH";
  const reference = input.reference?.trim().toUpperCase();
  if (!isCash && !reference)
    throw new Error(`Enter the ${method.displayName} reversal reference for this refund`);
  if (reference && reference.length > 120) throw new Error("Refund reference is too long");

  const operations = next.paymentOperations!;
  const pieces = refundPieces(next, refund, currency, method.displayName);

  if (
    providerEvidence &&
    (pieces.length !== 1 ||
      pieces[0]?.transactionId !== providerEvidence.originalTransactionId ||
      reference !== providerEvidence.receipt)
  )
    throw new Error("Provider-confirmed reversal does not match the original refund");
  const drawer = isCash
    ? drawerForCashSale(next, {
        tenantId: actor.tenantId,
        branchId: actor.branchId,
        cashierId: actor.id,
      })
    : undefined;
  if (drawer) {
    const available = drawer.currencyBalances[currency]?.expectedCashMinor ?? 0;
    const owed = parseMajorAmount(refund.amount, currency);
    if (owed > available)
      throw new Error("The open cash drawer does not hold enough cash to pay this refund");
  }

  let result: TransactionState = next;
  pieces.forEach((piece, index) => {
    result = paymentOrchestrator.requestRefund(result, {
      tenantId: actor.tenantId,
      transactionId: piece.transactionId,
      amountMinor: piece.amountMinor,
      currency,
      reason: `${refund.id}: ${refund.reason}`,
      requestedBy: refund.requestedBy,
    });
    const operational = result.paymentOperations!.refunds[0]!;
    result = paymentOrchestrator.approveRefund(result, {
      tenantId: actor.tenantId,
      refundId: operational.id,
      approvedBy: refund.approvedBy ?? actor.name,
    });
    const suffix = pieces.length > 1 ? `-${index + 1}` : "";
    result = paymentOrchestrator.confirmRefund(result, {
      tenantId: actor.tenantId,
      refundId: operational.id,
      providerReference: `${reference ?? `${refund.id}-CASH`}${suffix}`,
      actor: actor.name,
      ...(drawer ? { drawerSessionId: drawer.id } : {}),
    });
  });

  const paid = result.refunds.find((row) => row.id === refund.id)!;
  const stamp = new Date().toISOString();
  paid.status = "COMPLETED";
  paid.completedAt = stamp;
  paid.completedBy = actor.name;
  if (reference) paid.payoutReference = reference;
  // The refund counts on the day the money actually left, which is the day it must be counted.
  paid.businessDate = currentBusinessDate(actor.tenantId, actor.branchId, new Date(stamp));
  result.auditEvents.unshift({
    id: nextTransactionRecordId("AUD", result.auditEvents),
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    time: stamp,
    actor: actor.name,
    role: "Branch Manager",
    branch: refund.branch,
    module: "Refunds",
    action: "Paid out refund",
    record: refund.id,
    before: "APPROVED",
    after: drawer ? `COMPLETED from drawer ${drawer.id}` : `COMPLETED ${reference}`,
  });
  return result;
}
