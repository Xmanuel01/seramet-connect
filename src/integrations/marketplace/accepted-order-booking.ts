import { TransactionEngine, type TransactionState } from "@/lib/transaction-engine";
import { custodyLedger } from "@/payments/custody-ledger";
import { parseMajorAmount } from "@/payments/money";

/**
 * An accepted delivery-app order lands in the till's cart so staff can change it before it
 * goes to the kitchen (owner decision, 26 Dec 2026). The app's invoice, money owed by the app
 * and any cash the rider collects are booked when staff send it to the kitchen, not on
 * acceptance, because an invoice locks the order's items.
 */
export type MarketplaceBooking = {
  connectionId: string;
  providerId: string;
  externalOrderId: string;
  currency: string;
  receivableAccount: string;
  cashDueAccounts: Record<string, string>;
};

type PendingFinancials = {
  platformExpectedAmount: number;
  cashAmountDue: number;
  merchantCashPortion: number;
  marketplaceFeeDue: number;
  unclassifiedCashDue: number;
  collectionMode: string;
  externallyPaid: boolean;
  providerPaymentReference?: string;
  charges: Array<Omit<MarketplaceChargeInput, "connectionId">>;
};

type MarketplaceChargeInput = Parameters<
  typeof TransactionEngine.recordMarketplaceCharges
>[2][number];

export const BOOKING_KEY = "marketplaceBooking";
const PENDING_KEY = "pendingMarketplaceFinancials";

/** Books the app's invoice, receivable, rider cash and charges for an accepted order. */
export function bookAcceptedMarketplaceOrder(
  state: TransactionState,
  orderId: string,
  booking: MarketplaceBooking,
): TransactionState {
  const order = state.orders.find((row) => row.id === orderId);
  const pending = order?.externalSource?.metadata[PENDING_KEY] as PendingFinancials | undefined;
  if (!order?.externalSource || !pending) return state;
  let next = state;
  if (pending.externallyPaid || pending.cashAmountDue > 0) {
    next = TransactionEngine.recordMarketplaceReceivable(next, order.id, {
      connectionId: booking.connectionId,
      providerId: booking.providerId,
      externalOrderId: booking.externalOrderId,
      currency: booking.currency,
      externallyCollectedAmount: pending.platformExpectedAmount,
      receivableAccount: booking.receivableAccount,
      metadata: {
        ...pending,
        charges: undefined,
        externalPaymentReference: pending.providerPaymentReference,
      },
    });
  }
  if (pending.cashAmountDue > 0) {
    const accounts = booking.cashDueAccounts;
    const receivable = next.marketplaceReceivables.find(
      (row) => row.orderId === order.id && row.connectionId === booking.connectionId,
    );
    next = custodyLedger.createObligation(next, {
      tenantId: order.tenantId ?? next.tenantId ?? "",
      branchId: order.branchId!,
      orderId: order.id,
      ...(receivable?.invoiceId ? { invoiceId: receivable.invoiceId } : {}),
      connectionId: booking.connectionId,
      providerId: booking.providerId,
      externalOrderId: booking.externalOrderId,
      currency: booking.currency,
      collectionMode: pending.collectionMode === "MIXED" ? "MIXED" : "CASH_DUE",
      amountDueMinor: parseMajorAmount(pending.cashAmountDue, booking.currency),
      merchantAmountDueMinor: parseMajorAmount(pending.merchantCashPortion, booking.currency),
      marketplaceFeeDueMinor: parseMajorAmount(pending.marketplaceFeeDue, booking.currency),
      unclassifiedDueMinor: parseMajorAmount(pending.unclassifiedCashDue, booking.currency),
      ...(accounts["riderCustodyAccountId"]
        ? { custodyAccountId: accounts["riderCustodyAccountId"] }
        : {}),
      ...(accounts["marketplacePayableAccountId"]
        ? { marketplacePayableAccountId: accounts["marketplacePayableAccountId"] }
        : {}),
      ...(accounts["suspenseAccountId"]
        ? { suspenseAccountId: accounts["suspenseAccountId"] }
        : {}),
    });
    const obligation = next.paymentOperations?.custodyObligations.find(
      (row) => row.orderId === order.id,
    );
    const current = next.orders.find((row) => row.id === order.id);
    if (obligation && current?.externalSource)
      current.externalSource.custodyObligationId = obligation.id;
  }
  if (pending.charges.length)
    next = TransactionEngine.recordMarketplaceCharges(
      next,
      order.id,
      pending.charges.map((charge) => ({ ...charge, connectionId: booking.connectionId })),
    );
  const booked = next.orders.find((row) => row.id === order.id)!.externalSource!;
  delete booked.metadata[PENDING_KEY];
  delete booked.metadata[BOOKING_KEY];
  return next;
}

/** Books an accepted delivery-app order that was waiting in the cart, once it goes to the kitchen. */
export function bookMarketplaceOrderSentFromCart(
  state: TransactionState,
  orderId: string,
): TransactionState {
  const booking = state.orders.find((row) => row.id === orderId)?.externalSource?.metadata[
    BOOKING_KEY
  ] as MarketplaceBooking | undefined;
  return booking ? bookAcceptedMarketplaceOrder(state, orderId, booking) : state;
}
