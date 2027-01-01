import type { ServerActor } from "@/lib/seramet-auth";
import { normalizeTransactionState, type TransactionState } from "@/lib/transaction-engine";
import { drawerForCashSale } from "@/payments/cash-drawer-selection";
import { formatMinor } from "@/payments/money";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

/** What a customer already paid for a delivery-app order, and how it has to go back. */
export type AppOrderMoneyTaken = {
  /** Everything handed over, including any extra kept as credit. */
  amountMinor: number;
  currency: string;
  /** Part paid in cash; the rest is sent back outside Seramet and has a code. */
  cashMinor: number;
  needsReference: boolean;
  /** Why the money can't be given back from here. */
  blocked?: string;
};

function collections(state: TransactionState, orderId: string) {
  const operations = state.paymentOperations;
  const obligation = operations?.custodyObligations.find(
    (row) => row.orderId === orderId && row.status !== "CANCELLED",
  );
  const payments = (obligation?.paymentTransactionIds ?? []).flatMap(
    (id) => operations!.transactions.find((row) => row.id === id) ?? [],
  );
  return { operations, obligation, payments };
}

/** Looks at every method, since one may have been switched off after it took the money. */
const isCash = (tenantId: string, methodId: string) =>
  getConfigurationRepository()
    .listPaymentMethods(tenantId, false)
    .find((method) => method.id === methodId)?.category === "CASH";

/** Nothing when no money was taken for the order at the restaurant or by a rider. */
export function appOrderMoneyTaken(
  state: TransactionState,
  orderId: string,
): AppOrderMoneyTaken | undefined {
  const { operations, obligation, payments } = collections(state, orderId);
  if (!obligation || obligation.collectedMinor <= 0) return undefined;
  const withRider = operations!.custodyMovements.some(
    (row) =>
      row.obligationId === obligation.id &&
      row.type === "CUSTOMER_COLLECTION" &&
      row.toHolder === "RIDER",
  );
  const settled = state.marketplaceReceivables.some(
    (row) => row.orderId === orderId && row.status !== "CANCELLED" && row.settledAmount > 0,
  );
  const extraUsed = (operations!.overpayments ?? []).some(
    (row) =>
      obligation.paymentTransactionIds.includes(row.paymentTransactionId) &&
      row.settlements.some((use) => !["FAILED", "REJECTED", "CANCELLED"].includes(use.status)),
  );
  const blocked = withRider
    ? "A rider collected this order's money, so it can't be cancelled here"
    : settled
      ? "The app has already paid out for this order, so it can't be cancelled here"
      : obligation.merchantCollectedMinor !== obligation.collectedMinor
        ? "Part of this money belongs to the app, so the order can't be cancelled here"
        : extraUsed
          ? "The extra money on this payment was already used. Undo that first"
          : undefined;
  return {
    amountMinor: payments.reduce((sum, row) => sum + row.amountMinor, 0),
    cashMinor: payments.reduce(
      (sum, row) => sum + (isCash(row.tenantId, row.paymentMethodId) ? row.amountMinor : 0),
      0,
    ),
    currency: obligation.currency,
    needsReference: payments.some((row) => !isCash(row.tenantId, row.paymentMethodId)),
    ...(blocked ? { blocked } : {}),
  };
}

/**
 * Hands a delivery-app order's money back before the order is cancelled, so a cancelled sale never
 * keeps its customer's money. Each collection is reversed in full; cash leaves the open drawer.
 */
export function returnAppOrderMoney(
  state: TransactionState,
  actor: ServerActor,
  input: { orderId: string; reason: string; returnMoney?: unknown; returnReference?: unknown },
): TransactionState {
  const taken = appOrderMoneyTaken(state, input.orderId);
  if (!taken) return state;
  const amount = formatMinor(taken.amountMinor, taken.currency);
  if (taken.blocked) throw new Error(taken.blocked);
  if (input.returnMoney !== true)
    throw new Error(`The customer already paid ${amount}. Give it back to cancel this order`);
  if (!actor.permissions.includes(permissions.paymentsRefundApprove))
    throw new Error(
      `The customer already paid ${amount}. Ask someone who can approve refunds to cancel it`,
    );
  const reference =
    typeof input.returnReference === "string" ? input.returnReference.trim().toUpperCase() : "";
  if (taken.needsReference && (reference.length < 3 || reference.length > 120))
    throw new Error(
      `Send ${formatMinor(taken.amountMinor - taken.cashMinor, taken.currency)} back first, then enter its code`,
    );

  let next = normalizeTransactionState(state);
  const { obligation, payments } = collections(next, input.orderId);
  if (obligation!.tenantId !== actor.tenantId || obligation!.branchId !== actor.branchId)
    throw new Error("Cancel this order from the branch that took its money");
  for (const payment of payments) {
    const cash = isCash(payment.tenantId, payment.paymentMethodId);
    next = paymentOrchestrator.reverseTransaction(next, {
      tenantId: actor.tenantId,
      transactionId: payment.id,
      actor: actor.name,
      reason: `Cancelled ${input.orderId}: ${input.reason}`,
      ...(cash ? {} : { returnReference: reference }),
    });
    // Cash taken before drawers counted app orders was never expected in one, so handing it back
    // must not lower what the drawer expects either.
    const counted = next.paymentOperations!.cashMovements.some(
      (row) => row.paymentTransactionId === payment.id,
    );
    if (!cash || !counted) continue;
    const drawer = drawerForCashSale(next, {
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      cashierId: actor.id,
    });
    if (payment.amountMinor > (drawer.currencyBalances[payment.currency]?.expectedCashMinor ?? 0))
      throw new Error("The open cash drawer does not hold enough cash to give this back");
    const reversal = next.paymentOperations!.transactions.find(
      (row) => row.direction === "REVERSAL" && row.originalTransactionId === payment.id,
    )!;
    next = paymentOrchestrator.addCashMovement(next, {
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      drawerSessionId: drawer.id,
      paymentTransactionId: reversal.id,
      type: "REFUND",
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      reason: `Returned for cancelled ${input.orderId}`,
      actor: actor.name,
    });
  }
  const stamp = new Date().toISOString();
  const returned = new Set(payments.map((row) => row.id));
  next.paymentOperations!.collections = next.paymentOperations!.collections.map((row) =>
    returned.has(row.paymentTransactionId)
      ? Object.freeze({ ...row, collectionState: "REVERSED" as const })
      : row,
  );
  const open = next.paymentOperations!.custodyObligations.find((row) => row.id === obligation!.id)!;
  open.collectedMinor = 0;
  open.merchantCollectedMinor = 0;
  open.remittedMinor = 0;
  open.updatedAt = stamp;
  const receivable = next.marketplaceReceivables.find(
    (row) => row.orderId === input.orderId && row.status !== "CANCELLED",
  );
  if (receivable) {
    receivable.merchantCollectedAmount = 0;
    receivable.outstandingAmount = receivable.grossAmount;
    receivable.status = "OPEN";
    delete receivable.settledAt;
    receivable.updatedAt = stamp;
  }
  return next;
}
