import type { TransactionState } from "@/lib/transaction-engine";
import type { IntegrationConnection } from "@/platform/types";
import {
  getConfigurationRepository,
  type ConfigurationRepository,
} from "@/platform/repositories/configuration-repository";
import { parseMajorAmount } from "@/payments/money";
import { refundPieces } from "@/payments/refund-payout";

export type MpesaOrganizationRequest = {
  kind: "B2C" | "BUSINESS_BUY_GOODS" | "BUSINESS_PAYBILL" | "REVERSAL";
  requestedBy: string;
  requestKey: string;
  currency: "KES";
  amountMinor: number;
  remarks: string;
  recipient?: string;
  accountReference?: string;
  sourceAccountId?: string;
  expenseAccountId?: string;
  refundId?: string;
  originalTransactionId?: string;
  originalReceipt?: string;
};

export function buildOrganizationRequest(
  state: TransactionState,
  connection: IntegrationConnection,
  actorId: string,
  body: Record<string, unknown>,
  configuration: ConfigurationRepository = getConfigurationRepository(),
): MpesaOrganizationRequest {
  const kind = String(body["kind"]);
  const key = String(body["requestKey"] ?? "");
  if (!/^[A-Za-z0-9:_-]{8,160}$/.test(key)) throw new Error("A stable request key is required");
  if (!["B2C", "BUSINESS_BUY_GOODS", "BUSINESS_PAYBILL", "REVERSAL"].includes(kind))
    throw new Error("Unknown operation");
  const remarks = String(body["remarks"] ?? "").trim();
  if (remarks.length < 2 || remarks.length > 100)
    throw new Error("Enter a reason of 2–100 characters");
  const base = {
    kind: kind as MpesaOrganizationRequest["kind"],
    requestedBy: actorId,
    requestKey: key,
    currency: "KES" as const,
    remarks,
  };
  if (kind === "REVERSAL") {
    const refund = state.refunds.find(
      (r) =>
        r.id === body["refundId"] &&
        r.branchId === connection.branchId &&
        r.tenantId === connection.tenantId,
    );
    if (
      !refund ||
      refund.status !== "APPROVED" ||
      !refund.requestedById ||
      !refund.approvedById ||
      refund.requestedById === refund.approvedById
    )
      throw new Error("An independently approved refund for this branch is required");
    const amountMinor = parseMajorAmount(refund.amount, "KES");
    const method = configuration
      .listPaymentMethods(connection.tenantId, true)
      .find(
        (m) =>
          (m.id === refund.method || m.code === refund.method) &&
          m.providerConnectionId === connection.id &&
          m.supportsRefund,
      );
    if (!method) throw new Error("The refund must use the linked, refundable M-Pesa method");
    const candidates =
      state.paymentOperations?.transactions.filter(
        (t) =>
          t.tenantId === connection.tenantId &&
          t.branchId === connection.branchId &&
          t.providerConnectionId === connection.id &&
          t.paymentMethodId === method.id &&
          t.direction === "COLLECTION" &&
          t.status === "CONFIRMED" &&
          t.currency === "KES" &&
          !!t.providerTransactionId &&
          t.amountMinor === amountMinor &&
          t.unallocatedAmountMinor === 0 &&
          state.paymentOperations!.allocations.filter((a) => a.paymentTransactionId === t.id)
            .length === 1 &&
          state.paymentOperations!.allocations.some(
            (a) =>
              a.paymentTransactionId === t.id &&
              a.invoiceId === refund.invoiceId &&
              a.amountMinor === amountMinor,
          ) &&
          !state.paymentOperations!.refunds.some(
            (r) => r.originalTransactionId === t.id && !["FAILED", "REJECTED"].includes(r.status),
          ) &&
          !state.paymentOperations!.transactions.some(
            (r) => r.originalTransactionId === t.id && ["REFUND", "REVERSAL"].includes(r.direction),
          ),
      ) ?? [];
    if (candidates.length !== 1)
      throw new Error(
        "A reversal requires a single full, unreversed provider collection for the approved invoice",
      );
    const original = candidates[0]!;
    const pieces = refundPieces(state, refund, "KES", method.displayName);
    if (pieces.length !== 1 || pieces[0]!.transactionId !== original.id)
      throw new Error("The reversal could not be recorded against this M-Pesa payment");
    return {
      ...base,
      amountMinor,
      refundId: refund.id,
      originalTransactionId: original.id,
      originalReceipt: original.providerTransactionId!,
    };
  }
  const amountMinor = Number(body["amountMinor"]);
  const recipient = String(body["recipient"] ?? "").trim();
  const accountReference = String(body["accountReference"] ?? "").trim();
  if (
    !Number.isSafeInteger(amountMinor) ||
    amountMinor <= 0 ||
    amountMinor % 100 !== 0 ||
    (kind === "B2C"
      ? !/^254[17]\d{8}$/.test(recipient)
      : !/^\d{5,7}$/.test(recipient) || !accountReference || accountReference.length > 13)
  )
    throw new Error("Enter a valid recipient, reference and positive whole KES amount");
  const sourceAccountId = String(body["sourceAccountId"] ?? "");
  const expenseAccountId = String(body["expenseAccountId"] ?? "");
  const accounts = state.paymentOperations?.accounts ?? [];
  const eligible = (id: string, type: string) =>
    accounts.find(
      (a) =>
        a.id === id &&
        a.tenantId === connection.tenantId &&
        a.active &&
        a.currency === "KES" &&
        (!a.branchId || a.branchId === connection.branchId) &&
        a.type === type,
    );
  const source = eligible(sourceAccountId, "MOBILE_MONEY");
  if (
    !source ||
    source.providerConnectionId !== connection.id ||
    !eligible(expenseAccountId, "EXPENSE") ||
    sourceAccountId === expenseAccountId
  )
    throw new Error(
      "Select an active M-Pesa source account linked to this merchant and an expense account",
    );
  return {
    ...base,
    amountMinor,
    recipient,
    ...(accountReference ? { accountReference } : {}),
    sourceAccountId,
    expenseAccountId,
  };
}

export function assertOrganizationPeriodOpen(
  state: TransactionState,
  branchId: string,
  date: string,
) {
  if (
    state.paymentOperations?.dayCloses.some(
      (d) => d.branchId === branchId && d.businessDate === date && d.status === "CLOSED",
    )
  )
    throw new Error(
      "The branch financial period is closed; reconcile through an authorized correction",
    );
}
