import {
  nextTransactionRecordId,
  normalizeTransactionState,
  TransactionEngine,
  type TransactionState,
} from "@/lib/transaction-engine";
import { createJournal } from "@/payments/accounting-posting";
import { drawerForCashSale } from "@/payments/cash-drawer-selection";
import { closingPolicy, currentBusinessDate } from "@/payments/daily-closing";
import { assertMinorAmount, formatMinor, majorFromMinor, sumMinor } from "@/payments/money";
import { normalizedCode, openBalanceMinor } from "@/payments/mpesa-matching";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import type {
  JournalLine,
  Overpayment,
  OverpaymentSettlement,
  OverpaymentSettlementType,
  PaymentOperationsState,
  PaymentTransaction,
} from "@/payments/types";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import type { PaymentMethodDefinition, PermissionCode } from "@/platform/types";

/**
 * Money a customer paid above the bill (owner decision, 2026-12-31).
 *
 * The whole payment is recorded once, on its one payment transaction. The part above the bill is
 * owed back to the customer from the first moment: the collection journal credits it to the
 * "Customer overpayments and credits" liability, never to sales or receivables. This record says
 * what is left of it and every way it was used. Each use reserves its amount as soon as it is
 * asked for, so the same money cannot be used twice, and posts to the ledger only when it happens:
 *
 * - CASH: change from an open drawer. It lowers the drawer's expected cash and is not an expense.
 * - INVOICE: pays another bill, like any stored customer value.
 * - TIP: moves to "Tips owed to staff". Not sales.
 * - REFUND: sent back by M-Pesa, card or bank, outside Seramet, and confirmed with its code.
 *
 * Keeping it for the customer (credit) only names whose money it is; it stays the same liability.
 */

/** Standard ledger accounts, by mapping key; found or created when a journal is first saved. */
export const OVERPAYMENT_LIABILITY = "CUSTOMER_OVERPAYMENTS";
export const TIPS_LIABILITY = "TIPS_PAYABLE";
/** The tender shown on a bill paid from money the customer already had with the business. */
export const CUSTOMER_CREDIT_TENDER = "CUSTOMER_CREDIT";

/** Ways of paying where the amount sent can be above the bill. Cash gives change instead. */
export const canOverpay = (
  method: Pick<PaymentMethodDefinition, "category" | "metadata"> | undefined,
) =>
  Boolean(method) &&
  ["DIGITAL_WALLET", "CARD", "BANK_TRANSFER"].includes(method!.category) &&
  // A prompt or QR asks the customer for an exact amount.
  !method!.metadata["providerOperation"];

export type OverpaymentPolicy = {
  cash: boolean;
  invoice: boolean;
  credit: boolean;
  tip: boolean;
  refund: boolean;
  /**
   * Cash, tips and refunds above this need someone who may approve them. Unset: every one asked
   * for by someone who may not approve them waits.
   */
  approvalLimitMinor?: number;
};
export type OverpaymentPolicyInput = Partial<Omit<OverpaymentPolicy, "approvalLimitMinor">> & {
  approvalLimitMinor?: number | null;
};

export function overpaymentPolicy(
  state: TransactionState,
  tenantId: string,
  branchId: string,
): OverpaymentPolicy {
  return readOverpaymentPolicy(closingPolicy(state, tenantId, branchId).overpayments);
}

/** The saved choices, with everything on until someone switches it off. */
export function readOverpaymentPolicy(set: Partial<OverpaymentPolicy> = {}): OverpaymentPolicy {
  return {
    cash: set.cash ?? true,
    invoice: set.invoice ?? true,
    credit: set.credit ?? true,
    tip: set.tip ?? true,
    refund: set.refund ?? true,
    ...(set.approvalLimitMinor !== undefined ? { approvalLimitMinor: set.approvalLimitMinor } : {}),
  };
}

type Actor = {
  id: string;
  name: string;
  tenantId: string;
  branchId: string;
  permissions: readonly PermissionCode[];
};

const released = new Set<OverpaymentSettlement["status"]>(["FAILED", "REJECTED", "CANCELLED"]);

/** Used or promised so far. A failed, refused or withdrawn use gives its amount back. */
export const overpaymentUsedMinor = (row: Pick<Overpayment, "settlements">) =>
  sumMinor(
    row.settlements.filter((use) => !released.has(use.status)).map((use) => use.amountMinor),
  );

/** What can still be used. */
export const overpaymentAvailableMinor = (row: Pick<Overpayment, "amountMinor" | "settlements">) =>
  row.amountMinor - overpaymentUsedMinor(row);

/** What the business still owes: promised uses have not happened yet. */
export const overpaymentOwedMinor = (row: Overpayment) =>
  row.status === "REVERSED"
    ? 0
    : row.amountMinor -
      sumMinor(
        row.settlements.filter((use) => use.status === "COMPLETED").map((use) => use.amountMinor),
      );

/** Who may approve this use: refunds follow the refund permission, the rest till pay-outs. */
export const overpaymentApproverPermission = (type: OverpaymentSettlementType) =>
  type === "REFUND" ? permissions.paymentsRefundApprove : permissions.cashPayoutApprove;

export function overpaymentNeedsApproval(
  state: TransactionState,
  actor: Actor,
  use: { type: OverpaymentSettlementType; amountMinor: number },
) {
  // Paying another of the customer's bills lets no money out.
  if (use.type === "INVOICE") return false;
  // Someone who may approve it is the approval.
  if (actor.permissions.includes(overpaymentApproverPermission(use.type))) return false;
  const { approvalLimitMinor } = overpaymentPolicy(state, actor.tenantId, actor.branchId);
  return approvalLimitMinor === undefined || use.amountMinor > approvalLimitMinor;
}

/** The record for the part of a collection above its bills. Added in the same change. */
export function newOverpayment(input: {
  transaction: PaymentTransaction;
  amountMinor: number;
  invoiceId?: string;
  customer?: string;
  appOrder?: NonNullable<Overpayment["appOrder"]>;
  /** Kept for the customer straight away, not left for someone to decide. */
  asCredit?: boolean;
  businessDate: string;
  actor: string;
}): Overpayment {
  const { transaction } = input;
  return {
    // From the payment's own id, so one payment can never have two.
    id: `OVP-${transaction.id}`,
    tenantId: transaction.tenantId,
    branchId: transaction.branchId,
    paymentTransactionId: transaction.id,
    paymentMethodId: transaction.paymentMethodId,
    ...(input.invoiceId ? { invoiceId: input.invoiceId } : {}),
    ...(input.appOrder ? { appOrder: input.appOrder } : {}),
    ...(transaction.customerReference ? { reference: transaction.customerReference } : {}),
    ...(input.customer ? { customerName: input.customer } : {}),
    currency: transaction.currency,
    amountMinor: input.amountMinor,
    status: "OPEN",
    heldAs: input.asCredit ? "CUSTOMER_CREDIT" : "UNRESOLVED",
    businessDate: input.businessDate,
    settlements: [],
    createdBy: input.actor,
    createdAt: transaction.createdAt,
    updatedAt: transaction.createdAt,
  };
}

/** Whose money it is: the customer, else the delivery app's order it was paid on. */
export const overpaymentName = (row: Pick<Overpayment, "customerName" | "appOrder">) =>
  row.customerName ||
  (row.appOrder ? `${row.appOrder.app} order ${row.appOrder.orderNumber}` : "Walk-in");

const text = (value: unknown, limit: number) =>
  typeof value === "string" ? value.trim().slice(0, limit) : "";

function find(state: TransactionState, actor: Actor, id: unknown) {
  const next = normalizeTransactionState(state);
  if ((next.tenantId ?? actor.tenantId) !== actor.tenantId)
    throw new Error("Cross-tenant overpayment denied");
  const row = (next.paymentOperations!.overpayments ??= []).find(
    (item) => item.id === id && item.tenantId === actor.tenantId,
  );
  if (!row) throw new Error("Overpayment was not found");
  if (row.branchId !== actor.branchId)
    throw new Error("Switch to the branch that took this payment");
  if (row.status === "REVERSED") throw new Error("The payment behind this was reversed");
  return { next, row };
}

function findUse(row: Overpayment, id: unknown) {
  const use = row.settlements.find((item) => item.id === id);
  if (!use) throw new Error("That use of the extra money was not found");
  return use;
}

/** Uses extra money, or asks for approval first when the business's limit requires it. */
export function settleOverpayment(
  state: TransactionState,
  actor: Actor,
  input: Record<string, unknown>,
) {
  const { next, row } = find(state, actor, input["overpaymentId"]);
  const type = input["type"] as OverpaymentSettlementType;
  if (!["CASH", "INVOICE", "TIP", "REFUND"].includes(type))
    throw new Error("Choose what to do with the extra money");
  const policy = overpaymentPolicy(next, actor.tenantId, actor.branchId);
  const allowed = { CASH: "cash", INVOICE: "invoice", TIP: "tip", REFUND: "refund" } as const;
  if (!policy[allowed[type]]) throw new Error("This choice is switched off in Settings");
  const available = overpaymentAvailableMinor(row);
  const amountMinor = input["amountMinor"] === undefined ? available : Number(input["amountMinor"]);
  assertMinorAmount(amountMinor, "amount");
  if (amountMinor <= 0) throw new Error("Enter an amount above zero");
  if (amountMinor > available)
    throw new Error(`Only ${formatMinor(available, row.currency)} of this is left to use`);
  if (type === "TIP" && input["customerConsent"] !== true)
    throw new Error("Confirm the customer agreed to leave this as a tip");

  const stamp = new Date().toISOString();
  const use: OverpaymentSettlement = {
    id: `${row.id}-${row.settlements.length + 1}`,
    type,
    amountMinor,
    status: "PENDING",
    ...(text(input["reason"], 300) ? { reason: text(input["reason"], 300) } : {}),
    requestedById: actor.id,
    requestedBy: actor.name,
    requestedAt: stamp,
  };
  if (type === "TIP") use.customerConsent = true;
  if (type === "INVOICE") use.invoiceId = targetBill(next, row, input["invoiceId"], amountMinor).id;
  if (type === "REFUND") {
    const phone = text(input["phone"], 20);
    if (phone) use.sendTo = phone;
  }
  // The drawer the cash comes from is fixed now, so its count waits for the answer.
  if (type === "CASH") use.drawerSessionId = cashDrawer(next, actor, row.currency, amountMinor).id;
  row.settlements.push(use);
  row.updatedAt = stamp;
  if (overpaymentNeedsApproval(state, actor, { type, amountMinor })) {
    use.status = "AWAITING_APPROVAL";
    record(next, actor, row, "OVERPAYMENT_APPROVAL_REQUESTED", use);
    return next;
  }
  if (type !== "INVOICE") {
    use.decidedById = actor.id;
    use.decidedBy = actor.name;
    use.decidedAt = stamp;
  }
  // A refund is sent outside Seramet, so it stays pending until its code is entered.
  if (type === "REFUND") {
    record(next, actor, row, "OVERPAYMENT_REFUND_STARTED", use);
    return next;
  }
  return complete(next, actor, row.id, use.id);
}

/** Someone allowed to approves or refuses a waiting use. */
export function decideOverpayment(
  state: TransactionState,
  actor: Actor,
  input: Record<string, unknown>,
) {
  const { next, row } = find(state, actor, input["overpaymentId"]);
  const use = findUse(row, input["settlementId"]);
  if (use.status !== "AWAITING_APPROVAL") throw new Error("This has already been decided");
  const decision = input["decision"];
  const reason = text(input["reason"], 300);
  const stamp = new Date().toISOString();
  if (decision === "CANCEL") {
    if (use.requestedById !== actor.id && !mayApprove(actor, use.type))
      throw new Error("Only the person who asked can withdraw this");
    Object.assign(use, { status: "CANCELLED", decidedById: actor.id, decidedBy: actor.name });
    use.decidedAt = stamp;
    record(next, actor, row, "OVERPAYMENT_REQUEST_WITHDRAWN", use);
    return next;
  }
  if (decision !== "APPROVE" && decision !== "REJECT") throw new Error("Choose approve or reject");
  if (!mayApprove(actor, use.type)) throw new Error("You can't approve this");
  if (use.requestedById === actor.id)
    throw new Error("Someone else must approve what you asked for");
  if (decision === "REJECT" && reason.length < 3) throw new Error("Say why this is refused");
  Object.assign(use, { decidedById: actor.id, decidedBy: actor.name, decidedAt: stamp });
  if (reason) use.decisionReason = reason;
  row.updatedAt = stamp;
  if (decision === "REJECT") {
    use.status = "REJECTED";
    record(next, actor, row, "OVERPAYMENT_REJECTED", use);
    return next;
  }
  use.status = "PENDING";
  record(next, actor, row, "OVERPAYMENT_APPROVED", use);
  return use.type === "REFUND" ? next : complete(next, actor, row.id, use.id);
}

const mayApprove = (actor: Actor, type: OverpaymentSettlementType) =>
  actor.permissions.includes(overpaymentApproverPermission(type));

/** The money was sent back (with its code), or could not be. */
export function finishOverpaymentRefund(
  state: TransactionState,
  actor: Actor,
  input: Record<string, unknown>,
) {
  const { next, row } = find(state, actor, input["overpaymentId"]);
  const use = findUse(row, input["settlementId"]);
  if (use.type !== "REFUND" || use.status !== "PENDING")
    throw new Error("This refund is not waiting to be sent");
  if (!mayApprove(actor, "REFUND"))
    throw new Error("Only someone who can approve refunds can finish this");
  const stamp = new Date().toISOString();
  if (input["outcome"] === "FAILED") {
    const reason = text(input["reason"], 300);
    if (reason.length < 3) throw new Error("Say what went wrong");
    Object.assign(use, { status: "FAILED", failureReason: reason, completedAt: stamp });
    use.completedBy = actor.name;
    row.updatedAt = stamp;
    record(next, actor, row, "OVERPAYMENT_REFUND_FAILED", use);
    return next;
  }
  if (input["outcome"] !== "SENT") throw new Error("Say whether the money was sent");
  const reference = text(input["reference"], 64).toUpperCase();
  const code = normalizedCode(reference);
  if (code.length < 3) throw new Error("Enter the code of the payment you sent");
  // Whole codes are unique for good; the last few characters can come round again.
  if (
    code.length >= 6 &&
    next.paymentOperations!.overpayments!.some((other) =>
      other.settlements.some(
        (done) => done.type === "REFUND" && normalizedCode(done.reference) === code,
      ),
    )
  )
    throw new Error(`Code ${reference} was already used for another refund`);
  use.reference = reference;
  return complete(next, actor, row.id, use.id);
}

/** Names whose money it is, so it can wait for their next visit. */
export function keepOverpaymentAsCredit(
  state: TransactionState,
  actor: Actor,
  input: Record<string, unknown>,
) {
  const { next, row } = find(state, actor, input["overpaymentId"]);
  if (!overpaymentPolicy(next, actor.tenantId, actor.branchId).credit)
    throw new Error("Customer credit is switched off in Settings");
  if (overpaymentAvailableMinor(row) <= 0) throw new Error("Nothing is left of this money");
  const name = text(input["customerName"], 120);
  const phone = text(input["customerPhone"], 20);
  if (!name || !phone) throw new Error("Enter the customer's name and phone number");
  row.customerName = name;
  row.customerPhone = phone;
  row.heldAs = "CUSTOMER_CREDIT";
  row.updatedAt = new Date().toISOString();
  record(next, actor, row, "OVERPAYMENT_KEPT_AS_CREDIT");
  return next;
}

/**
 * What is left of a payment that reached the till or Paybill on its own, once its bill is paid,
 * becomes an overpayment. Until then it was booked against receivables; this moves it.
 */
export function holdUnallocatedAsOverpayment(
  state: TransactionState,
  actor: Actor,
  input: Record<string, unknown>,
) {
  const next = normalizeTransactionState(state);
  const operations = next.paymentOperations!;
  const transaction = operations.transactions.find(
    (row) =>
      row.id === input["transactionId"] &&
      row.tenantId === actor.tenantId &&
      row.branchId === actor.branchId,
  );
  if (!transaction) throw new Error("Payment was not found in this branch");
  if (
    transaction.direction !== "COLLECTION" ||
    transaction.status !== "CONFIRMED" ||
    transaction.unallocatedAmountMinor <= 0
  )
    throw new Error("Nothing is left over from this payment");
  const applied = operations.allocations.filter(
    (row) => row.paymentTransactionId === transaction.id,
  );
  if (!applied.length) throw new Error("Put this payment on its bill first");
  if ((operations.overpayments ?? []).some((row) => row.paymentTransactionId === transaction.id))
    throw new Error("The rest of this payment is already kept as extra money");
  const method = methodOf(actor.tenantId, transaction.paymentMethodId);
  const amountMinor = transaction.unallocatedAmountMinor;
  const businessDate = currentBusinessDate(actor.tenantId, actor.branchId);
  const bill = next.bills.find((row) => row.id === applied[0]!.invoiceId);
  const row = newOverpayment({
    transaction,
    amountMinor,
    invoiceId: applied[0]!.invoiceId,
    ...(bill?.customer ? { customer: bill.customer } : {}),
    businessDate,
    actor: actor.name,
  });
  row.createdAt = row.updatedAt = new Date().toISOString();
  operations.transactions = operations.transactions.map((item) =>
    item.id === transaction.id
      ? Object.freeze({
          ...item,
          unallocatedAmountMinor: 0,
          metadata: Object.freeze({
            ...item.metadata,
            overpaymentId: row.id,
            overpaymentMinor: amountMinor,
          }),
        })
      : item,
  );
  (operations.overpayments ??= []).unshift(row);
  post(operations, row, {
    sourceType: "OVERPAYMENT_HELD",
    sourceId: row.id,
    businessDate,
    description: `Extra money on ${transaction.merchantReference}`,
    actor: actor.name,
    debit: receivable(method),
    credit: OVERPAYMENT_LIABILITY,
    amountMinor,
  });
  record(next, actor, row, "OVERPAYMENT_RECORDED");
  return next;
}

function complete(state: TransactionState, actor: Actor, rowId: string, useId: string) {
  let next = state;
  const read = () => {
    const row = next.paymentOperations!.overpayments!.find((item) => item.id === rowId)!;
    return { row, use: findUse(row, useId) };
  };
  const started = read();
  const { type, amountMinor } = started.use;
  const { currency } = started.row;
  const stamp = new Date().toISOString();
  const businessDate = currentBusinessDate(actor.tenantId, actor.branchId, new Date(stamp));
  const source = next.paymentOperations!.transactions.find(
    (item) => item.id === started.row.paymentTransactionId,
  );
  let credit: string;
  let journalSource: string = useId;
  let description: string;
  if (type === "CASH") {
    const drawer = next.paymentOperations!.drawerSessions.find(
      (item) => item.id === started.use.drawerSessionId,
    );
    if (!drawer || drawer.status !== "OPEN")
      throw new Error(
        "The drawer this cash was to come from is closed. Reject this and ask again.",
      );
    assertDrawerHolds(drawer, currency, amountMinor);
    next = paymentOrchestrator.addCashMovement(next, {
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      drawerSessionId: drawer.id,
      // Tied to the payment, so it is change for the customer and not an expense.
      paymentTransactionId: started.row.paymentTransactionId,
      type: "PAID_OUT",
      amountMinor,
      currency,
      reason: `Extra money returned${started.row.invoiceId ? `, ${started.row.invoiceId}` : ""}`,
      actor: started.use.requestedBy,
      ...(started.use.decidedBy ? { approvedBy: started.use.decidedBy } : {}),
    });
    read().use.cashMovementId = next.paymentOperations!.cashMovements[0]!.id;
    credit = cashAccount(actor.tenantId);
    description = "Extra money returned in cash";
  } else if (type === "TIP") {
    credit = TIPS_LIABILITY;
    description = "Extra money left as a tip";
  } else if (type === "REFUND") {
    credit = collection(methodOf(actor.tenantId, started.row.paymentMethodId));
    description = `Extra money sent back ${started.use.reference ?? ""}`.trim();
  } else {
    const bill = targetBill(next, started.row, started.use.invoiceId, amountMinor);
    const paid = payBill(
      next,
      actor,
      started.row,
      bill.id,
      useId,
      amountMinor,
      businessDate,
      stamp,
    );
    next = paid.state;
    read().use.paymentTransactionId = paid.transactionId;
    journalSource = paid.transactionId;
    credit = receivable(methodOf(actor.tenantId, started.row.paymentMethodId));
    description = `Customer credit used on ${bill.id}`;
  }
  const { row, use } = read();
  Object.assign(use, { status: "COMPLETED", completedAt: stamp, completedBy: actor.name });
  use.businessDate = businessDate;
  if (overpaymentOwedMinor(row) === 0) row.status = "SETTLED";
  row.updatedAt = stamp;
  post(next.paymentOperations!, row, {
    sourceType: "OVERPAYMENT_SETTLEMENT",
    sourceId: journalSource,
    businessDate,
    description,
    actor: actor.name,
    debit: OVERPAYMENT_LIABILITY,
    credit,
    amountMinor,
    metadata: { overpaymentId: row.id, settlementId: use.id, type, source: source?.id ?? "" },
  });
  record(next, actor, row, `OVERPAYMENT_${type}_COMPLETED`, use);
  return next;
}

function payBill(
  state: TransactionState,
  actor: Actor,
  row: Overpayment,
  invoiceId: string,
  useId: string,
  amountMinor: number,
  businessDate: string,
  stamp: string,
) {
  const before = new Set(state.payments.map((payment) => payment.id));
  const next = TransactionEngine.applyPayment(state, invoiceId, {
    amount: majorFromMinor(amountMinor, row.currency),
    method: row.paymentMethodId,
    provider: "Customer credit",
    // Its own reference, so the same credit can pay one bill in two goes.
    reference: useId,
    cashier: actor.name,
    terminal: "CUSTOMER_CREDIT",
    reconciliationStatus: "RECONCILED",
    settlementStatus: "NOT_REQUIRED",
  });
  const payment = next.payments.find((item) => !before.has(item.id));
  if (!payment) throw new Error("The bill payment was not recorded");
  payment.businessDate = businessDate;
  // Shown as credit: the money came in with the first payment, not now.
  payment.method = CUSTOMER_CREDIT_TENDER;
  for (const receipt of next.receipts)
    if (receipt.invoiceId === invoiceId)
      for (const part of receipt.paymentBreakdown)
        if (part.reference === useId) part.method = CUSTOMER_CREDIT_TENDER;
  // The ledger entry is the one posted from the liability, not a new collection.
  next.journalEntries = next.journalEntries.filter((journal) => journal.sourceId !== payment.id);
  const operations = next.paymentOperations!;
  const transactionId = nextOperationId("PTX", operations.transactions);
  operations.transactions.unshift(
    Object.freeze({
      id: transactionId,
      tenantId: row.tenantId,
      branchId: row.branchId,
      paymentMethodId: row.paymentMethodId,
      direction: "ADJUSTMENT" as const,
      amountMinor,
      unallocatedAmountMinor: 0,
      currency: row.currency,
      status: "CONFIRMED" as const,
      merchantReference: invoiceId,
      originalTransactionId: row.paymentTransactionId,
      occurredAt: stamp,
      confirmedAt: stamp,
      createdAt: stamp,
      createdBy: actor.name,
      metadata: Object.freeze({
        overpaymentId: row.id,
        customerCredit: true,
        businessDate,
        legacyPaymentId: payment.id,
      }),
    }),
  );
  operations.allocations.unshift(
    Object.freeze({
      id: `${transactionId}-ALLOC-1`,
      tenantId: row.tenantId,
      branchId: row.branchId,
      paymentTransactionId: transactionId,
      invoiceId,
      amountMinor,
      currency: row.currency,
      createdAt: stamp,
      createdBy: actor.name,
      legacyPaymentId: payment.id,
    }),
  );
  return { state: next, transactionId };
}

function targetBill(
  state: TransactionState,
  row: Overpayment,
  invoiceId: unknown,
  amountMinor: number,
) {
  const bill = state.bills.find(
    (item) => item.id === invoiceId && (item.tenantId ?? row.tenantId) === row.tenantId,
  );
  if (!bill) throw new Error("Choose the bill to pay");
  if (bill.branchId !== row.branchId) throw new Error("That bill belongs to another branch");
  if (!["OPEN", "PARTIAL", "PENDING"].includes(bill.status))
    throw new Error(`${bill.id} is not waiting for payment`);
  const due = openBalanceMinor(bill, row.currency);
  if (amountMinor > due) throw new Error(`${bill.id} only needs ${formatMinor(due, row.currency)}`);
  return bill;
}

/** The open drawer cash comes from: the one named, or the one this person's sales go to. */
export function cashDrawer(
  state: TransactionState,
  actor: Actor,
  currency: string,
  amountMinor: number,
  drawerSessionId?: unknown,
) {
  const drawer =
    drawerSessionId === undefined
      ? drawerForCashSale(state, {
          tenantId: actor.tenantId,
          branchId: actor.branchId,
          cashierId: actor.id,
        })
      : state.paymentOperations!.drawerSessions.find(
          (row) =>
            row.id === drawerSessionId &&
            row.tenantId === actor.tenantId &&
            row.branchId === actor.branchId &&
            row.status === "OPEN",
        );
  if (!drawer) throw new Error("Choose an open cash drawer");
  // Cash already promised from this drawer is spoken for.
  const promised = sumMinor(
    (state.paymentOperations?.overpayments ?? []).flatMap((row) =>
      row.settlements
        .filter((use) => use.status === "AWAITING_APPROVAL" && use.drawerSessionId === drawer.id)
        .map((use) => use.amountMinor),
    ),
  );
  assertDrawerHolds(drawer, currency, amountMinor + promised);
  return drawer;
}

function assertDrawerHolds(
  drawer: { currencyBalances: Record<string, { expectedCashMinor: number }> },
  currency: string,
  amountMinor: number,
) {
  if (amountMinor > (drawer.currencyBalances[currency]?.expectedCashMinor ?? 0))
    throw new Error("The cash drawer does not hold enough for this");
}

/** Requests that keep a drawer from being counted. */
export const overpaymentsWaitingOnDrawer = (
  operations: PaymentOperationsState | undefined,
  drawerSessionId: string,
) =>
  (operations?.overpayments ?? []).flatMap((row) =>
    row.settlements.filter(
      (use) => use.status === "AWAITING_APPROVAL" && use.drawerSessionId === drawerSessionId,
    ),
  );

export type OverpaymentDaySummary = {
  currency: string;
  /** Owed to customers when the day began and when it ended. */
  openingMinor: number;
  receivedMinor: number;
  receivedCount: number;
  cashReturnedMinor: number;
  usedOnBillsMinor: number;
  tipsMinor: number;
  refundedMinor: number;
  reversedMinor: number;
  closingMinor: number;
  waitingApprovalCount: number;
  refundsPendingMinor: number;
};

/** The day's movement of customers' extra money; opening + received − used = closing. */
export function overpaymentDaySummary(
  state: TransactionState,
  scope: { tenantId: string; branchId: string; businessDate: string; currency: string },
): OverpaymentDaySummary | undefined {
  const rows = (state.paymentOperations?.overpayments ?? []).filter(
    (row) =>
      row.tenantId === scope.tenantId &&
      row.branchId === scope.branchId &&
      row.currency === scope.currency &&
      row.businessDate <= scope.businessDate,
  );
  if (!rows.length) return undefined;
  const done = rows.flatMap((row) => row.settlements.filter((use) => use.status === "COMPLETED"));
  const used = (type: OverpaymentSettlementType) =>
    sumMinor(
      done
        .filter((use) => use.type === type && use.businessDate === scope.businessDate)
        .map((use) => use.amountMinor),
    );
  const today = rows.filter((row) => row.businessDate === scope.businessDate);
  const receivedMinor = sumMinor(today.map((row) => row.amountMinor));
  const openingMinor =
    sumMinor(rows.map((row) => row.amountMinor)) -
    receivedMinor -
    sumMinor(
      done.filter((use) => use.businessDate! < scope.businessDate).map((use) => use.amountMinor),
    ) -
    sumMinor(
      rows
        .filter((row) => row.reversedOn && row.reversedOn < scope.businessDate)
        .map((row) => row.amountMinor),
    );
  const summary = {
    cashReturnedMinor: used("CASH"),
    usedOnBillsMinor: used("INVOICE"),
    tipsMinor: used("TIP"),
    refundedMinor: used("REFUND"),
    reversedMinor: sumMinor(
      rows.filter((row) => row.reversedOn === scope.businessDate).map((row) => row.amountMinor),
    ),
  };
  const closingMinor = openingMinor + receivedMinor - sumMinor(Object.values(summary));
  const waiting = rows.flatMap((row) => row.settlements);
  const result = {
    currency: scope.currency,
    openingMinor,
    receivedMinor,
    receivedCount: today.length,
    ...summary,
    closingMinor,
    waitingApprovalCount: waiting.filter((use) => use.status === "AWAITING_APPROVAL").length,
    refundsPendingMinor: sumMinor(
      waiting
        .filter((use) => use.type === "REFUND" && use.status === "PENDING")
        .map((use) => use.amountMinor),
    ),
  };
  return openingMinor || receivedMinor || closingMinor || sumMinor(Object.values(summary))
    ? result
    : undefined;
}

function methodOf(tenantId: string, id: string) {
  const method = getConfigurationRepository()
    .listPaymentMethods(tenantId, false)
    .find((row) => row.id === id);
  if (!method) throw new Error("The payment method is no longer set up");
  return method;
}

function receivable(method: PaymentMethodDefinition) {
  if (!method.receivableAccountId)
    throw new Error(`${method.displayName} has no receivable account. Set one in Setup Centre.`);
  return method.receivableAccountId;
}

export function collection(method: PaymentMethodDefinition) {
  const account = method.clearingAccountId ?? method.settlementAccountId;
  if (!account)
    throw new Error(`${method.displayName} has no collection account. Set one in Setup Centre.`);
  return account;
}

export function cashAccount(tenantId: string) {
  const cash = getConfigurationRepository()
    .listPaymentMethods(tenantId, true)
    .find((row) => row.category === "CASH");
  const account = cash?.cashAccountId ?? cash?.settlementAccountId;
  if (!account) throw new Error("Cash has no account. Set one in Setup Centre.");
  return account;
}

function post(
  operations: PaymentOperationsState,
  row: Overpayment,
  entry: {
    sourceType: "OVERPAYMENT_HELD" | "OVERPAYMENT_SETTLEMENT";
    sourceId: string;
    businessDate: string;
    description: string;
    actor: string;
    debit: string;
    credit: string;
    amountMinor: number;
    metadata?: Record<string, unknown>;
  },
) {
  const line = (accountId: string, debitMinor: number, creditMinor: number): JournalLine =>
    Object.freeze({
      accountId,
      debitMinor,
      creditMinor,
      currency: row.currency,
      metadata: Object.freeze({ overpaymentId: row.id, ...entry.metadata }),
    });
  operations.journals.unshift(
    createJournal({
      id: nextOperationId("JRN4", operations.journals),
      tenantId: row.tenantId,
      branchId: row.branchId,
      sourceType: entry.sourceType,
      sourceId: entry.sourceId,
      businessDate: entry.businessDate,
      description: entry.description,
      postedBy: entry.actor,
      lines: [line(entry.debit, entry.amountMinor, 0), line(entry.credit, 0, entry.amountMinor)],
    }),
  );
}

function record(
  state: TransactionState,
  actor: Actor,
  row: Overpayment,
  action: string,
  use?: OverpaymentSettlement,
) {
  const operations = state.paymentOperations!;
  operations.auditEvents.unshift(
    Object.freeze({
      id: nextOperationId("PAUD", operations.auditEvents),
      tenantId: row.tenantId,
      branchId: row.branchId,
      actor: actor.name,
      action,
      recordType: "Overpayment",
      recordId: row.id,
      detail: [
        formatMinor(use?.amountMinor ?? row.amountMinor, row.currency),
        use?.invoiceId ?? "",
        use?.reference ?? "",
        use?.failureReason ?? use?.decisionReason ?? use?.reason ?? "",
      ]
        .filter(Boolean)
        .join("; "),
      createdAt: new Date().toISOString(),
    }),
  );
}

/** Numbered like the payment records written by the orchestrator. */
export function nextOperationId(prefix: string, rows: readonly { id: string }[]) {
  const highest = rows.reduce((max, row) => {
    const value = Number(/(\d+)$/.exec(row.id)?.[1] ?? 0);
    return Number.isFinite(value) ? Math.max(max, value) : max;
  }, 0);
  return `${prefix}-${String(highest + 1).padStart(6, "0")}`;
}

/** The day's movement in words, for the closing record, its screen and its email. */
export function overpaymentRows(day: OverpaymentDaySummary): Array<[string, string]> {
  const money = (minor: number) => formatMinor(minor, day.currency);
  const used: Array<[string, number]> = [
    ["Returned in cash", day.cashReturnedMinor],
    ["Used on bills", day.usedOnBillsMinor],
    ["Left as tips", day.tipsMinor],
    ["Sent back", day.refundedMinor],
    ["Payment reversed", day.reversedMinor],
  ];
  return [
    ["Owed at the start of the day", money(day.openingMinor)],
    [`Paid above bills (${day.receivedCount})`, money(day.receivedMinor)],
    ...used
      .filter(([, minor]) => minor > 0)
      .map(([label, minor]): [string, string] => [label, `-${money(minor)}`]),
    ["Still owed to customers", money(day.closingMinor)],
    ...(day.refundsPendingMinor > 0
      ? [["Of that, waiting to be sent back", money(day.refundsPendingMinor)] as [string, string]]
      : []),
  ];
}
