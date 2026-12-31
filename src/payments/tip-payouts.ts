import { normalizeTransactionState, type TransactionState } from "@/lib/transaction-engine";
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
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import type { JournalLine, Overpayment, TipPayout } from "@/payments/types";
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
  };
}

const total = (rows: readonly { amountMinor: number }[]) =>
  sumMinor(rows.map((row) => row.amountMinor));

/** What a branch still owes its staff in tips. */
export function tipsOwedMinor(state: TransactionState, scope: Scope) {
  const { left, paid } = tipsOf(state, scope);
  return total(left) - total(paid);
}

/**
 * The newest payment a tip was left on. A pay-out names it: that record belongs to the online
 * system, so a branch hub without a connection refuses, and tips cannot be paid in two places.
 */
export const newestTipSource = (state: TransactionState, scope: Scope) =>
  (state.paymentOperations?.overpayments ?? []).find((row) => leftTip(row, scope))?.id;

const leftTip = (row: Overpayment, scope: Scope) =>
  row.tenantId === scope.tenantId &&
  row.branchId === scope.branchId &&
  row.currency === scope.currency &&
  row.settlements.some((use) => use.type === "TIP" && use.status === "COMPLETED");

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

  if (
    !next.paymentOperations!.overpayments!.some(
      (row) => row.id === input["overpaymentId"] && leftTip(row, { ...actor, currency }),
    )
  )
    throw new Error("Reload the page and try again");

  const type = input["type"];
  if (type !== "CASH" && type !== "SENT") throw new Error("Choose cash or sent");
  const stamp = new Date().toISOString();
  const businessDate = currentBusinessDate(actor.tenantId, actor.branchId, new Date(stamp));
  const payout: TipPayout = {
    id: nextOperationId("TIPOUT", next.paymentOperations!.tipPayouts ?? []),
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
    // Whole codes are unique for good; the last few characters can come round again.
    if (
      code.length >= 6 &&
      (next.paymentOperations!.tipPayouts ?? []).some(
        (row) => normalizedCode(row.reference) === code,
      )
    )
      throw new Error(`Code ${reference} was already used for another tip pay-out`);
    payout.paymentMethodId = method.id;
    payout.reference = reference;
    credit = collection(method);
  }

  const operations = next.paymentOperations!;
  (operations.tipPayouts ??= []).unshift(payout);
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
      sourceType: "TIP_PAYOUT",
      sourceId: payout.id,
      businessDate,
      description: "Tips paid to staff",
      postedBy: actor.name,
      lines: [entry(TIPS_LIABILITY, amountMinor, 0), entry(credit, 0, amountMinor)],
    }),
  );
  operations.auditEvents.unshift(
    Object.freeze({
      id: nextOperationId("PAUD", operations.auditEvents),
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      actor: actor.name,
      action: "TIPS_PAID_OUT",
      recordType: "TipPayout",
      recordId: payout.id,
      detail: [
        formatMinor(amountMinor, currency),
        payout.reference ?? "",
        ...lines.map((line) => `${line.employeeName} ${formatMinor(line.amountMinor, currency)}`),
      ]
        .filter(Boolean)
        .join("; "),
      createdAt: stamp,
    }),
  );
  return next;
}

export type TipDaySummary = {
  currency: string;
  openingMinor: number;
  leftMinor: number;
  paidMinor: number;
  closingMinor: number;
};

/** The day's movement of tips; opening + left - paid = closing. Absent when there is none. */
export function tipDaySummary(
  state: TransactionState,
  scope: Scope & { businessDate: string },
): TipDaySummary | undefined {
  const { left, paid } = tipsOf(state, scope);
  const before = <T extends { businessDate?: string }>(rows: T[]) =>
    rows.filter((row) => row.businessDate! < scope.businessDate);
  const today = <T extends { businessDate?: string }>(rows: T[]) =>
    rows.filter((row) => row.businessDate === scope.businessDate);
  const openingMinor = total(before(left)) - total(before(paid));
  const leftMinor = total(today(left));
  const paidMinor = total(today(paid));
  if (!openingMinor && !leftMinor && !paidMinor) return undefined;
  return {
    currency: scope.currency,
    openingMinor,
    leftMinor,
    paidMinor,
    closingMinor: openingMinor + leftMinor - paidMinor,
  };
}

/** The day's tips in words, for the closing record, its screen and its email. */
export function tipRows(day: TipDaySummary): Array<[string, string]> {
  const money = (minor: number) => formatMinor(minor, day.currency);
  return [
    ["Owed at the start of the day", money(day.openingMinor)],
    ["Left by customers", money(day.leftMinor)],
    ["Paid to staff", day.paidMinor ? `-${money(day.paidMinor)}` : money(0)],
    ["Still owed to staff", money(day.closingMinor)],
  ];
}
