import { businessDateForTimestamp } from "@/lib/business-date";
import type { TransactionState } from "@/lib/transaction-engine";
import { sumMinor } from "@/payments/money";
import { unallocatedDirectPayments } from "@/payments/mpesa-matching";
import type { PaymentTransaction } from "@/payments/types";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

export type MpesaChannel = "PROMPT" | "QR" | "DIRECT" | "CODE";

export type MpesaDaySummary = {
  currency: string;
  receivedMinor: number;
  count: number;
  channels: Array<{ channel: MpesaChannel; count: number; amountMinor: number }>;
  onBillsMinor: number;
  /** Part of the money received that was above the bill, and is owed back to customers. */
  extraMinor?: number;
  pendingPrompts?: Array<{
    intentId: string;
    invoiceId?: string;
    amountMinor: number;
    awaitingReceipt: boolean;
  }>;
  // Every M-Pesa payment for the branch not yet on a bill, up to this date (carried over).
  stillToMatch: Array<{
    transactionId: string;
    receipt?: string;
    businessDate: string;
    unallocatedMinor: number;
    payerName?: string;
  }>;
  stillToMatchMinor: number;
  failedPrompts: Array<{
    intentId: string;
    invoiceId?: string;
    amountMinor: number;
    reason: string;
  }>;
};

export const mpesaChannelLabels: Record<MpesaChannel, string> = {
  PROMPT: "Payment prompt (STK)",
  QR: "QR code",
  DIRECT: "Paid to till or Paybill",
  CODE: "Code typed by cashier",
};

/** Payment methods that collect through M-Pesa: linked to a Daraja connection or named M-Pesa. */
export function mpesaMethodIds(tenantId: string) {
  const configuration = getConfigurationRepository();
  const darajaConnections = new Set(
    configuration
      .listConnections(tenantId)
      .filter((connection) => connection.providerId === "provider-daraja")
      .map((connection) => connection.id),
  );
  return new Set(
    configuration
      .listPaymentMethods(tenantId, false)
      .filter(
        (method) =>
          (method.providerConnectionId && darajaConnections.has(method.providerConnectionId)) ||
          /m-?pesa/i.test(`${method.code} ${method.displayName}`),
      )
      .map((method) => method.id),
  );
}

function channelOf(payment: PaymentTransaction, operation: unknown): MpesaChannel {
  if (payment.metadata["directPayment"] === true) return "DIRECT";
  if (payment.metadata["verifiedPendingTransactionId"] || !payment.intentId) return "CODE";
  return operation === "QR_PAYMENT" ? "QR" : "PROMPT";
}

/**
 * What M-Pesa brought in for one branch and business date, how much of it is on bills, what is
 * still to match (including earlier days), and which prompts failed and why.
 */
export function mpesaDaySummary(
  state: TransactionState,
  scope: {
    tenantId: string;
    branchId: string;
    businessDate: string;
    timeZone: string;
    businessDayCutoffMinutes: number;
    currency: string;
  },
): MpesaDaySummary | undefined {
  const methods = mpesaMethodIds(scope.tenantId);
  if (!methods.size) return undefined;
  const configuration = getConfigurationRepository();
  const operationOf = new Map(
    configuration
      .listPaymentMethods(scope.tenantId, false)
      .map((method) => [method.id, method.metadata["providerOperation"]]),
  );
  const dateOf = (timestamp: string) =>
    businessDateForTimestamp(timestamp, scope.timeZone, scope.businessDayCutoffMinutes);
  const operations = state.paymentOperations;
  const reconciledPrompts = new Set(
    (operations?.intents ?? [])
      .filter(
        (row) =>
          row.tenantId === scope.tenantId &&
          row.branchId === scope.branchId &&
          row.status === "CONFIRMED",
      )
      .map((row) => row.metadata["matchedReceiptId"])
      .filter(Boolean),
  );
  const received = (operations?.transactions ?? []).filter(
    (payment) =>
      payment.tenantId === scope.tenantId &&
      payment.branchId === scope.branchId &&
      payment.currency === scope.currency &&
      payment.direction === "COLLECTION" &&
      ["CONFIRMED", "MANUALLY_CONFIRMED"].includes(payment.status) &&
      methods.has(payment.paymentMethodId) &&
      dateOf(payment.occurredAt) === scope.businessDate,
  );
  const channels = (["PROMPT", "QR", "DIRECT", "CODE"] as const)
    .map((channel) => {
      const rows = received.filter(
        (payment) =>
          (reconciledPrompts.has(payment.id)
            ? "PROMPT"
            : channelOf(
                payment,
                payment.metadata["operation"] ?? operationOf.get(payment.paymentMethodId),
              )) === channel,
      );
      return {
        channel,
        count: rows.length,
        amountMinor: sumMinor(rows.map((payment) => payment.amountMinor)),
      };
    })
    .filter((row) => row.count > 0);
  const stillToMatch = unallocatedDirectPayments(state, scope.tenantId)
    .filter(
      (payment) =>
        payment.branchId === scope.branchId &&
        payment.currency === scope.currency &&
        methods.has(payment.paymentMethodId) &&
        dateOf(payment.occurredAt) <= scope.businessDate,
    )
    .map((payment) => {
      const payerName = payment.metadata["payerName"];
      return {
        transactionId: payment.id,
        ...(payment.providerTransactionId ? { receipt: payment.providerTransactionId } : {}),
        businessDate: dateOf(payment.occurredAt),
        unallocatedMinor: payment.unallocatedAmountMinor,
        ...(typeof payerName === "string" ? { payerName } : {}),
      };
    });
  const prompts = (operations?.intents ?? []).filter(
    (intent) =>
      intent.tenantId === scope.tenantId &&
      intent.branchId === scope.branchId &&
      intent.currency === scope.currency &&
      methods.has(intent.paymentMethodId) &&
      (intent.metadata["operation"] ?? operationOf.get(intent.paymentMethodId)) ===
        "PAYMENT_PROMPT",
  );
  const pendingPrompts = prompts
    .filter(
      (intent) =>
        ["CREATED", "PENDING", "AWAITING_CUSTOMER", "PROCESSING"].includes(intent.status) &&
        dateOf(intent.createdAt) <= scope.businessDate,
    )
    .map((intent) => ({
      intentId: intent.id,
      ...(intent.invoiceIds[0] ? { invoiceId: intent.invoiceIds[0] } : {}),
      amountMinor: intent.amountRequestedMinor,
      awaitingReceipt: intent.metadata["providerReportsPaid"] === true,
    }));
  const failedPrompts = prompts
    .filter(
      (intent) => intent.status === "FAILED" && dateOf(intent.updatedAt) === scope.businessDate,
    )
    .map((intent) => {
      const reason = intent.metadata["failureReason"];
      return {
        intentId: intent.id,
        ...(intent.invoiceIds[0] ? { invoiceId: intent.invoiceIds[0] } : {}),
        amountMinor: intent.amountRequestedMinor,
        reason: typeof reason === "string" ? reason : "Not completed",
      };
    });
  if (!received.length && !stillToMatch.length && !failedPrompts.length && !pendingPrompts.length)
    return undefined;
  const receivedMinor = sumMinor(received.map((payment) => payment.amountMinor));
  const extraOf = (payment: PaymentTransaction) =>
    Number(payment.metadata["overpaymentMinor"] ?? 0);
  const extraMinor = sumMinor(received.map(extraOf));
  return {
    currency: scope.currency,
    receivedMinor,
    count: received.length,
    channels,
    onBillsMinor: sumMinor(
      received.map(
        (payment) => payment.amountMinor - payment.unallocatedAmountMinor - extraOf(payment),
      ),
    ),
    ...(extraMinor > 0 ? { extraMinor } : {}),
    stillToMatch,
    stillToMatchMinor: sumMinor(stillToMatch.map((payment) => payment.unallocatedMinor)),
    failedPrompts,
    pendingPrompts,
  };
}
