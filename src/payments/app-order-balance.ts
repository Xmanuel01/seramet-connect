import type { TransactionState } from "@/lib/transaction-engine";
import { formatMoney } from "@/lib/currency";
import { majorFromMinor } from "@/payments/money";
import { overpaymentPolicy } from "@/payments/overpayments";
import type { CustodyObligation } from "@/payments/types";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

/**
 * What is still to come in for a delivery-app invoice, split by who owes it: the app (cleared
 * when its payout is matched) and the customer (cleared at the counter with what was paid).
 * The split comes from the order itself, so any mix of prepaid and pay-on-delivery works.
 */
export type AppOrderBalance = {
  orderId: string;
  providerId: string;
  currency: string;
  /** Still expected in the app's payout. */
  appOwes: number;
  /** Still to be paid to the restaurant by the customer or the courier. */
  toCollect: number;
  /** Already received at the restaurant or by a rider. */
  collected: number;
  obligationId?: string;
};

export function appOrderBalance(
  state: Pick<TransactionState, "marketplaceReceivables" | "paymentOperations">,
  invoiceId: string,
): AppOrderBalance | undefined {
  const receivable = state.marketplaceReceivables.find(
    (row) => row.invoiceId === invoiceId && row.status !== "CANCELLED",
  );
  if (!receivable) return undefined;
  const obligation = state.paymentOperations?.custodyObligations.find(
    (row) => row.orderId === receivable.orderId && !["CANCELLED", "DISPUTED"].includes(row.status),
  );
  const expectedFromApp = receivable.platformExpectedAmount ?? receivable.externallyCollectedAmount;
  return {
    orderId: receivable.orderId,
    providerId: receivable.providerId,
    currency: receivable.currency,
    appOwes: Math.max(0, expectedFromApp - receivable.settledAmount),
    toCollect: obligation
      ? majorFromMinor(
          Math.max(0, obligation.amountDueMinor - obligation.collectedMinor),
          obligation.currency,
        )
      : 0,
    collected: obligation ? majorFromMinor(obligation.collectedMinor, obligation.currency) : 0,
    ...(obligation ? { obligationId: obligation.id } : {}),
  };
}

/**
 * Money a customer paid above what the delivery app asked for: whose it is, and exactly which app
 * and order it came from, by the names the business set up. Kept as the customer's credit unless
 * the branch switched credit off, when someone decides.
 */
export function appOverpayment(
  state: TransactionState,
  tenantId: string,
  obligation: CustodyObligation,
  amountMinor: number,
) {
  const configuration = getConfigurationRepository();
  const order = state.orders.find((row) => row.id === obligation.orderId);
  const app =
    configuration
      .listMarketplaceNames(tenantId, obligation.branchId)
      .find((row) => row.id === obligation.connectionId)?.displayName ??
    configuration
      .listOrderChannels(tenantId, false)
      .find((row) => [row.code, row.displayName].includes(order?.channel ?? ""))?.displayName ??
    "Delivery app";
  const invoiceId = state.bills.find((row) => row.orderIds.includes(obligation.orderId))?.id;
  const customer = order?.customer.trim();
  // Orders are often typed under the app's own name, which is nobody's credit.
  const named =
    customer && ![app, order!.channel, "Walk-in"].some((name) => same(name, customer))
      ? customer
      : undefined;
  return {
    amountMinor,
    ...(invoiceId ? { invoiceId } : {}),
    ...(named ? { customer: named } : {}),
    appOrder: { app, orderNumber: obligation.externalOrderId ?? obligation.orderId },
    asCredit: overpaymentPolicy(state, tenantId, obligation.branchId).credit,
  };
}

const same = (one: string, other: string) => one.trim().toLowerCase() === other.toLowerCase();

/**
 * One short line for lists: what is still open on a delivery-app invoice and who pays it,
 * with amounts, e.g. "Collect Ksh 544 · Uber Eats pays Ksh 256".
 */
export function appOrderBalanceLabel(balance: AppOrderBalance, appName = "App") {
  const money = (amount: number) => formatMoney(amount, balance.currency);
  if (balance.toCollect > 0 && balance.appOwes > 0)
    return `Collect ${money(balance.toCollect)} · ${appName} pays ${money(balance.appOwes)}`;
  if (balance.toCollect > 0) return `Collect ${money(balance.toCollect)}`;
  if (balance.appOwes > 0) return `${appName} pays ${money(balance.appOwes)}`;
  return "Settled";
}
