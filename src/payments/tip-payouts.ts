import {
  nextTransactionRecordId,
  normalizeTransactionState,
  type TransactionState,
} from "@/lib/transaction-engine";
import { createJournal } from "@/payments/accounting-posting";
import { currentBusinessDate } from "@/payments/daily-closing";
import { assertMinorAmount, formatMinor, sumMinor } from "@/payments/money";
import { normalizedCode } from "@/payments/mpesa-matching";
import {
  cashAccount,
  cashDrawer,
  collection,
  nextOperationId,
  TIPS_LIABILITY,
} from "@/payments/overpayments";
import { codeStillTaken } from "@/payments/payment-reference";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import type { JournalLine, TipPayout } from "@/payments/types";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import type { PaymentMethodDefinition, PermissionCode } from "@/platform/types";

/**
 * Tips customers left with extra money, handed over to staff.
 *
 * A tip is owed to staff from the moment the customer leaves it ("Tips owed to staff", a
 * liability). Paying it out clears that debt: it is never an expense and never sales. What is owed
 * is worked out from the tips and pay-outs themselves. A device holding only recent records can
 * therefore see too little owed, never too much, as a pay-out always comes after its tips.
 *
 * While a branch hub runs a branch only the hub writes to it, so the same tips cannot be paid in
 * two places; the online system applies the rules again when the hub sends the pay-out.
 *
 * Whoever may approve till pay-outs pays tips, so there is no second approval.
 */
type Actor = {
  id: string;
  name: string;
  tenantId: string;
  branchId: string;
  permissions: readonly PermissionCode[];
};
type Scope = { tenantId: string; branchId: string; currency: string };

const text = (value: unknown, limit: number) =>
  typeof value === "string" ? value.trim().slice(0, limit) : "";

function tipsOf(state: TransactionState, scope: Scope) {
  const here = (row: { tenantId: string; branchId: string; currency: string }) =>
    row.tenantId === scope.tenantId &&
    row.branchId === scope.branchId &&
    row.currency === scope.currency;
  return {
    left: (state.paymentOperations?.overpayments ?? [])
      .filter(here)
      .flatMap((row) => row.settlements)
      .filter((use) => use.type === "TIP" && use.status === "COMPLETED"),
    paid: (state.paymentOperations?.tipPayouts ?? []).filter(here),
    /** Pay-outs taken back, by the day that happened. */
    undone: (state.paymentOperations?.tipPayouts ?? [])
      .filter(here)
      .flatMap((row) =>
        row.undone ? [{ amountMinor: row.amountMinor, businessDate: row.undone.businessDate }] : [],
      ),
  };
}

const total = (rows: readonly { amountMinor: number }[]) =>
  sumMinor(rows.map((row) => row.amountMinor));

/** What a branch still owes its staff in tips. */
export function tipsOwedMinor(state: TransactionState, scope: Scope) {
  const { left, paid, undone } = tipsOf(state, scope);
  return total(left) - total(paid) + total(undone);
}

/** Active staff of a branch, as set up in Employees. */
export const tipStaff = (tenantId: string, branchId: string) =>
  getConfigurationRepository()
    .snapshot()
    .users.filter(
      (user) =>
        user.tenantId === tenantId && user.active && user.assignedBranchIds.includes(branchId),
    )
    .sort((a, b) => a.name.localeCompare(b.name));

/** Ways of sending tips other than cash: money leaves this account, outside Seramet. */
export const tipPayoutMethods = (tenantId: string): PaymentMethodDefinition[] =>
  getConfigurationRepository()
    .listPaymentMethods(tenantId, true)
    .filter(
      (method) =>
        ["DIGITAL_WALLET", "BANK_TRANSFER"].includes(method.category) &&
        Boolean(method.clearingAccountId ?? method.settlementAccountId),
    );

/**
 * Splits an amount equally, in whole shillings (`unitMinor`) so it can be handed over in cash. The
 * first people get one more when it does not divide, and the first also gets any odd cents.
 */
export function equalSplit(amountMinor: number, people: number, unitMinor = 1): number[] {
  if (people <= 0) return [];
  const units = Math.floor(amountMinor / unitMinor);
  const share = Math.floor(units / people);
  const left = units - share * people;
  const odd = amountMinor - units * unitMinor;
  return Array.from(
    { length: people },
    (_, index) => (share + (index < left ? 1 : 0)) * unitMinor + (index === 0 ? odd : 0),
  );
}

export function payOutTips(
  state: TransactionState,
  actor: Actor,
  input: Record<string, unknown>,
): TransactionState {
  if (!actor.permissions.includes(permissions.cashPayoutApprove))
    throw new Error("Only someone who can approve till pay-outs can pay tips");
  let next = normalizeTransactionState(state);
  if ((next.tenantId ?? actor.tenantId) !== actor.tenantId)
    throw new Error("Cross-tenant tip pay-out denied");
  const currency = getConfigurationRepository().getTenant(actor.tenantId).defaultCurrency;
  const staff = new Map(
    tipStaff(actor.tenantId, actor.branchId).map((user) => [user.id, user.name]),
  );
  const asked = Array.isArray(input["lines"]) ? (input["lines"] as unknown[]) : [];
  if (!asked.length || asked.length > 100) throw new Error("Choose who gets the tips");
  const lines = asked.map((value) => {
    const line = (value ?? {}) as Record<string, unknown>;
    const employeeId = String(line["employeeId"] ?? "");
    const employeeName = staff.get(employeeId);
    if (!employeeName) throw new Error("Choose active staff of this branch");
    const amountMinor = Number(line["amountMinor"]);
    assertMinorAmount(amountMinor, "amount");
    if (amountMinor <= 0) throw new Error(`Enter an amount for ${employeeName}`);
    return { employeeId, employeeName, amountMinor };
  });
  if (new Set(lines.map((line) => line.employeeId)).size !== lines.length)
    throw new Error("Each person can be listed once");
  const amountMinor = total(lines);
  const owed = tipsOwedMinor(next, { ...actor, currency });
  if (amountMinor > owed)
    throw new Error(`Only ${formatMinor(Math.max(0, owed), currency)} of tips is owed`);

  const type = input["type"];
  if (type !== "CASH" && type !== "SENT") throw new Error("Choose cash or sent");
  const stamp = new Date().toISOString();
  const businessDate = currentBusinessDate(actor.tenantId, actor.branchId, new Date(stamp));
  const payout: TipPayout = {
    id: nextTransactionRecordId("TIPOUT", next.paymentOperations!.tipPayouts ?? []),
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    currency,
    amountMinor,
    lines,
    type,
    businessDate,
    paidById: actor.id,
    paidBy: actor.name,
    createdAt: stamp,
  };
  let credit: string;
  if (type === "CASH") {
    const drawer = cashDrawer(next, actor, currency, amountMinor, input["drawerSessionId"]);
    next = paymentOrchestrator.addCashMovement(next, {
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      drawerSessionId: drawer.id,
      // Marks it as money already owed to staff, so it is not booked as an expense.
      tipPayoutId: payout.id,
      type: "PAID_OUT",
      amountMinor,
      currency,
      reason: `Tips paid to ${lines.length === 1 ? lines[0]!.employeeName : `${lines.length} staff`}`,
      actor: actor.name,
    });
    payout.drawerSessionId = drawer.id;
    payout.cashMovementId = next.paymentOperations!.cashMovements[0]!.id;
    credit = cashAccount(actor.tenantId);
  } else {
    const method = tipPayoutMethods(actor.tenantId).find(
      (row) => row.id === input["paymentMethodId"],
    );
    if (!method) throw new Error("Choose how the tips were sent");
    const reference = text(input["reference"], 64).toUpperCase();
    const code = normalizedCode(reference);
    if (code.length < 3) throw new Error("Enter the code of the payment you sent");
    if (
      (next.paymentOperations!.tipPayouts ?? []).some(
        (row) =>
          !row.undone &&
          row.paymentMethodId === method.id &&
          normalizedCode(row.reference) === code &&
          codeStillTaken(method, code, row.createdAt, stamp),
      )
    )
      throw new Error(`Code ${reference} was already used for another tip pay-out`);
    payout.paymentMethodId = method.id;
    payout.reference = reference;
    credit = collection(method);
  }

  (next.paymentOperations!.tipPayouts ??= []).unshift(payout);
  post(next, actor, payout, {
    sourceType: "TIP_PAYOUT",
    description: "Tips paid to staff",
    action: "TIPS_PAID_OUT",
    businessDate,
    stamp,
    debit: TIPS_LIABILITY,
    credit,
    detail: [
      payout.reference ?? "",
      ...lines.map((line) => `${line.employeeName} ${formatMinor(line.amountMinor, currency)}`),
    ],
  });
  return next;
}

/**
 * Takes back a pay-out recorded by mistake, whole: the tips are owed to staff again and the money
 * is back where it came from. Cash goes into an open drawer today, as the day it left may be
 * closed; the original entries stay as they were.
 */
export function undoTipPayout(
  state: TransactionState,
  actor: Actor,
  input: Record<string, unknown>,
): TransactionState {
  if (!actor.permissions.includes(permissions.cashPayoutApprove))
    throw new Error("Only someone who can approve till pay-outs can undo this");
  let next = normalizeTransactionState(state);
  const find = () =>
    (next.paymentOperations!.tipPayouts ?? []).find(
      (row) =>
        row.id === input["tipPayoutId"] &&
        row.tenantId === actor.tenantId &&
        row.branchId === actor.branchId,
    );
  const payout = find();
  if (!payout) throw new Error("Tip pay-out was not found in this branch");
  if (payout.undone) throw new Error("This pay-out was already undone");
  const reason = text(input["reason"], 300);
  if (reason.length < 3) throw new Error("Say why this is undone");
  const stamp = new Date().toISOString();
  const businessDate = currentBusinessDate(actor.tenantId, actor.branchId, new Date(stamp));
  const undone: NonNullable<TipPayout["undone"]> = {
    businessDate,
    at: stamp,
    byId: actor.id,
    by: actor.name,
    reason,
  };
  let debit: string;
  if (payout.type === "CASH") {
    const original = next.paymentOperations!.drawerSessions.find(
      (row) => row.id === payout.drawerSessionId && row.status === "OPEN",
    );
    const drawer = cashDrawer(
      next,
      actor,
      payout.currency,
      0,
      input["drawerSessionId"] ?? original?.id,
    );
    next = paymentOrchestrator.addCashMovement(next, {
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      drawerSessionId: drawer.id,
      tipPayoutId: payout.id,
      type: "PAID_IN",
      amountMinor: payout.amountMinor,
      currency: payout.currency,
      reason: `Tip pay-out undone: ${reason}`,
      actor: actor.name,
    });
    undone.drawerSessionId = drawer.id;
    undone.cashMovementId = next.paymentOperations!.cashMovements[0]!.id;
    debit = cashAccount(actor.tenantId);
  } else {
    const method = getConfigurationRepository()
      .listPaymentMethods(actor.tenantId, false)
      .find((row) => row.id === payout.paymentMethodId);
    if (!method) throw new Error("The payment method is no longer set up");
    debit = collection(method);
  }
  const row = find()!;
  row.undone = undone;
  post(next, actor, row, {
    sourceType: "TIP_PAYOUT_UNDONE",
    description: "Tip pay-out undone",
    action: "TIP_PAYOUT_UNDONE",
    businessDate,
    stamp,
    debit,
    credit: TIPS_LIABILITY,
    detail: [payout.reference ?? "", reason],
  });
  return next;
}

/** The ledger entry and audit record of a pay-out, or of undoing it. */
function post(
  state: TransactionState,
  actor: Actor,
  payout: TipPayout,
  input: {
    sourceType: "TIP_PAYOUT" | "TIP_PAYOUT_UNDONE";
    description: string;
    action: string;
    businessDate: string;
    stamp: string;
    debit: string;
    credit: string;
    detail: string[];
  },
) {
  const { amountMinor, currency } = payout;
  const operations = state.paymentOperations!;
  const entry = (accountId: string, debitMinor: number, creditMinor: number): JournalLine =>
    Object.freeze({
      accountId,
      debitMinor,
      creditMinor,
      currency,
      metadata: Object.freeze({ tipPayoutId: payout.id }),
    });
  operations.journals.unshift(
    createJournal({
      id: nextOperationId("JRN4", operations.journals),
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      sourceType: input.sourceType,
      sourceId: payout.id,
      businessDate: input.businessDate,
      description: input.description,
      postedBy: actor.name,
      lines: [entry(input.debit, amountMinor, 0), entry(input.credit, 0, amountMinor)],
    }),
  );
  operations.auditEvents.unshift(
    Object.freeze({
      id: nextOperationId("PAUD", operations.auditEvents),
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      actor: actor.name,
      action: input.action,
      recordType: "TipPayout",
      recordId: payout.id,
      detail: [formatMinor(amountMinor, currency), ...input.detail].filter(Boolean).join("; "),
      createdAt: input.stamp,
    }),
  );
}

export type TipDaySummary = {
  currency: string;
  openingMinor: number;
  leftMinor: number;
  paidMinor: number;
  /** Pay-outs taken back that day. Absent on days closed before this existed. */
  undoneMinor?: number;
  closingMinor: number;
};

/** The day's movement of tips; opening + left - paid + undone = closing. Absent when there is none. */
export function tipDaySummary(
  state: TransactionState,
  scope: Scope & { businessDate: string },
): TipDaySummary | undefined {
  const { left, paid, undone } = tipsOf(state, scope);
  const before = <T extends { businessDate?: string }>(rows: T[]) =>
    rows.filter((row) => row.businessDate! < scope.businessDate);
  const today = <T extends { businessDate?: string }>(rows: T[]) =>
    rows.filter((row) => row.businessDate === scope.businessDate);
  const openingMinor = total(before(left)) - total(before(paid)) + total(before(undone));
  const leftMinor = total(today(left));
  const paidMinor = total(today(paid));
  const undoneMinor = total(today(undone));
  if (!openingMinor && !leftMinor && !paidMinor && !undoneMinor) return undefined;
  return {
    currency: scope.currency,
    openingMinor,
    leftMinor,
    paidMinor,
    ...(undoneMinor ? { undoneMinor } : {}),
    closingMinor: openingMinor + leftMinor - paidMinor + undoneMinor,
  };
}

/** The day's tips in words, for the closing record, its screen and its email. */
export function tipRows(day: TipDaySummary): Array<[string, string]> {
  const money = (minor: number) => formatMinor(minor, day.currency);
  return [
    ["Owed at the start of the day", money(day.openingMinor)],
    ["Left by customers", money(day.leftMinor)],
    ["Paid to staff", day.paidMinor ? `-${money(day.paidMinor)}` : money(0)],
    ...(day.undoneMinor ? [["Pay-outs undone", money(day.undoneMinor)] as [string, string]] : []),
    ["Still owed to staff", money(day.closingMinor)],
  ];
}
