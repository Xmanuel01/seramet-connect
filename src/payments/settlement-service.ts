import {
  normalizeTransactionState,
  type BillingRecord,
  type TransactionState,
} from "@/lib/transaction-engine";
import { parseMajorAmount } from "@/payments/money";
import { canOverpay } from "@/payments/overpayments";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import { exactDirectCollection, directPaymentByReceipt } from "@/payments/mpesa-matching";
import { drawerForCashSale } from "@/payments/cash-drawer-selection";
import {
  getConfigurationRepository,
  PlatformConfigurationError,
  type ConfigurationRepository,
} from "@/platform/repositories/configuration-repository";
import type { PaymentMethodDefinition } from "@/platform/types";

export type SettlementInput = {
  tenantId: string;
  invoiceId: string;
  paymentMethodId: string;
  amount: number;
  reference?: string;
  /**
   * The customer paid more than the bill: record all of it and keep the extra as money owed to
   * them. Without this an amount above the balance is cut down to it.
   */
  keepOverpayment?: boolean;
  cashier: string;
  /** The signed-in cashier's user id, set by the server; their own drawer takes the cash. */
  cashierId?: string;
  deviceId?: string;
};

export type SettlementDisposition =
  "CONFIRMED" | "AWAITING_VERIFICATION" | "ON_ACCOUNT" | "PROVIDER_INITIATION_REQUIRED";

const compactCode = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Retry the same request until the server has recorded a terminal outcome. */
export function providerAttemptKey(
  state: TransactionState,
  invoice: BillingRecord,
  methodId: string,
  amount: number,
) {
  const key = `invoice:${invoice.id}:${methodId}:${amount}`;
  const last = state.paymentOperations?.intents.find(
    (row) =>
      row.tenantId === state.tenantId &&
      row.branchId === invoice.branchId &&
      row.paymentMethodId === methodId &&
      row.invoiceIds.includes(invoice.id) &&
      (row.idempotencyKey === key || row.idempotencyKey.startsWith(key + ":after:")),
  );
  if (!last) return key;
  return ["FAILED", "EXPIRED", "CANCELLED", "CONFIRMED"].includes(last.status)
    ? `${key}:after:${last.id}`
    : last.idempotencyKey;
}

export class SettlementService {
  constructor(private readonly configuredRepository?: ConfigurationRepository) {}

  private get repository() {
    return this.configuredRepository ?? getConfigurationRepository();
  }

  listMethods(tenantId: string, branchId?: string) {
    const methods = this.repository.listPaymentMethods(tenantId, true);
    if (!branchId) return methods;
    const allowed = new Set(
      this.repository
        .listConnections(tenantId, branchId)
        .filter((row) => !["DISABLED", "CREDENTIALS_REQUIRED", "UNCONFIGURED"].includes(row.status))
        .map((row) => row.id),
    );
    return methods.filter(
      (method) =>
        !method.metadata["providerOperation"] ||
        (method.providerConnectionId && allowed.has(method.providerConnectionId)),
    );
  }

  recommendMethod(tenantId: string, invoice: BillingRecord, state: TransactionState) {
    const methods = this.listMethods(tenantId, invoice.branchId);
    const order = state.orders.find((candidate) => invoice.orderIds.includes(candidate.id));
    const channel = order
      ? this.repository
          .listOrderChannels(tenantId, true)
          .find(
            (candidate) =>
              candidate.id === order.channel ||
              candidate.code === order.channel ||
              candidate.displayName === order.channel,
          )
      : undefined;
    if (channel?.isExternallyPaid) {
      return (
        methods.find(
          (method) => method.providerConnectionId === channel.deliveryProviderConnectionId,
        ) ?? methods.find((method) => method.category === "CREDIT")
      );
    }
    return (
      methods.find((method) => method.category === "DIGITAL_WALLET") ??
      methods.find((method) => method.category === "CASH") ??
      methods[0]
    );
  }

  disposition(method: PaymentMethodDefinition): SettlementDisposition {
    if (method.metadata["providerOperation"]) return "PROVIDER_INITIATION_REQUIRED";
    if (
      method.category === "CASH" ||
      method.category === "CARD" ||
      method.category === "DIGITAL_WALLET" ||
      method.category === "BANK_TRANSFER"
    )
      return "CONFIRMED";
    if (method.category === "CREDIT") return "ON_ACCOUNT";
    return "AWAITING_VERIFICATION";
  }

  settle(state: TransactionState, input: SettlementInput) {
    const next = normalizeTransactionState(state);
    const invoice = next.bills.find(
      (candidate) => candidate.id === input.invoiceId && candidate.tenantId === input.tenantId,
    );
    if (!invoice) throw new PlatformConfigurationError("Invoice was not found");
    const method = this.listMethods(input.tenantId).find(
      (candidate) =>
        candidate.id === input.paymentMethodId || candidate.code === input.paymentMethodId,
    );
    if (!method) throw new PlatformConfigurationError("No active payment methods");
    if (input.amount <= 0) {
      throw new PlatformConfigurationError("Settlement amount must be positive");
    }
    // Card machines in Kenya rarely print a reference, so it's optional for cards.
    if (method.requiresReference && method.category !== "CARD" && !input.reference?.trim()) {
      throw new PlatformConfigurationError(`${method.displayName} requires a reference`);
    }
    if (method.metadata["providerOperation"]) {
      throw new PlatformConfigurationError(
        `${method.displayName} must be initiated through the secured provider payment endpoint`,
      );
    }

    const branch = invoice.branchId
      ? this.repository.getBranch(input.tenantId, invoice.branchId)
      : this.repository.resolveBranch(input.tenantId, invoice.branch);
    const tenant = this.repository.getTenant(input.tenantId);
    const currency = tenant.defaultCurrency;
    const outstanding = Math.max(0, invoice.total - invoice.paid);
    const allocatedMajor = Math.min(input.amount, outstanding);
    const amountMinor = parseMajorAmount(allocatedMajor, currency);
    const tenderedMinor = parseMajorAmount(input.amount, currency);
    const reference =
      input.reference?.trim().toUpperCase() ||
      `${compactCode(method.code)}-${invoice.id}-${Date.now()}`;
    const deviceId = input.deviceId ?? `${compactCode(branch.code)}-POS`;
    const allocation = [{ invoiceId: invoice.id, amountMinor }];
    // Cash gives change instead, and an account charge can't be overpaid.
    const overpaid =
      input.keepOverpayment === true &&
      tenderedMinor > amountMinor &&
      amountMinor > 0 &&
      canOverpay(method);
    const received = {
      amountMinor: overpaid ? tenderedMinor : amountMinor,
      ...(overpaid ? { keepOverpayment: true } : {}),
    };

    if (method.category === "CASH") {
      let drawer;
      try {
        drawer = drawerForCashSale(next, {
          tenantId: input.tenantId,
          branchId: branch.id,
          ...(input.cashierId ? { cashierId: input.cashierId } : {}),
        });
      } catch (error) {
        throw new PlatformConfigurationError(
          error instanceof Error ? error.message : "Open a cash drawer before collecting cash",
        );
      }
      return paymentOrchestrator.recordCash(next, {
        tenantId: input.tenantId,
        branchId: branch.id,
        drawerSessionId: drawer.id,
        paymentMethodId: method.id,
        invoiceId: invoice.id,
        amountMinor,
        cashTenderedMinor: tenderedMinor,
        currency,
        actor: input.cashier,
        deviceId,
      });
    }

    if (method.category === "CARD") {
      return paymentOrchestrator.recordManualTerminalPayment(next, {
        tenantId: input.tenantId,
        branchId: branch.id,
        paymentMethodId: method.id,
        ...(method.providerConnectionId
          ? { providerConnectionId: method.providerConnectionId }
          : {}),
        customerReference: reference,
        merchantReference: invoice.id,
        ...received,
        currency,
        allocations: allocation,
        actor: input.cashier,
        deviceId,
        // Each card payment needs its own reference: the till's ID is shared by every payment,
        // so a second card payment on the same bill was taken for a duplicate and dropped.
        terminalReference: reference,
        authorizationCode: reference,
      });
    }

    if (method.category === "BANK_TRANSFER") {
      return paymentOrchestrator.recordReferencedPayment(next, {
        tenantId: input.tenantId,
        branchId: branch.id,
        paymentMethodId: method.id,
        ...(method.providerConnectionId
          ? { providerConnectionId: method.providerConnectionId }
          : {}),
        customerReference: reference,
        merchantReference: invoice.id,
        ...received,
        currency,
        allocations: allocation,
        actor: input.cashier,
        deviceId,
      });
    }

    if (method.category === "DIGITAL_WALLET") {
      if (
        method.providerConnectionId &&
        directPaymentByReceipt(next, input.tenantId, reference, method.providerConnectionId)
      ) {
        const collection = exactDirectCollection(next, {
          tenantId: input.tenantId,
          branchId: branch.id,
          methodId: method.id,
          connectionId: method.providerConnectionId,
          reference,
          currency,
          amountMinor: tenderedMinor,
        });
        if (!collection || amountMinor !== tenderedMinor)
          throw new PlatformConfigurationError(
            "The M-Pesa collection is already used or does not exactly match this invoice",
          );
        return paymentOrchestrator.applyUnallocatedCollection(next, {
          tenantId: input.tenantId,
          transactionId: collection.id,
          allocations: allocation,
          actor: input.cashier,
          matchedBy: "RECEIPT_CODE",
          deviceId,
        });
      }
      return paymentOrchestrator.recordReferencedPayment(next, {
        tenantId: input.tenantId,
        branchId: branch.id,
        paymentMethodId: method.id,
        ...(method.providerConnectionId
          ? { providerConnectionId: method.providerConnectionId }
          : {}),
        customerReference: reference,
        merchantReference: invoice.id,
        ...received,
        currency,
        allocations: allocation,
        actor: input.cashier,
        deviceId,
      });
    }

    if (method.category === "CREDIT") {
      const revenueAccountId = method.metadata["revenueAccountId"];
      if (!method.receivableAccountId || typeof revenueAccountId !== "string") {
        throw new PlatformConfigurationError(
          `${method.displayName} needs receivable and revenue account mappings`,
        );
      }
      return paymentOrchestrator.chargeHouseAccount(next, {
        paymentMethodId: method.id,
        tenantId: input.tenantId,
        branchId: branch.id,
        customerId: invoice.customer,
        invoiceId: invoice.id,
        amountMinor,
        currency,
        receivableAccountId: method.receivableAccountId,
        revenueAccountId,
        actor: input.cashier,
      });
    }

    throw new PlatformConfigurationError(
      `${method.displayName} needs a configured stored-value or provider handler`,
    );
  }
}

export const settlementReferenceLabel = (method: PaymentMethodDefinition) =>
  `${method.displayName} reference${method.category === "CARD" ? " (optional)" : ""}`;
