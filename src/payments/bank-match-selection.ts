import { formatMinor } from "@/payments/money";
import type { BankTransaction, PaymentAccount, SettlementBatch } from "@/payments/types";

/**
 * Payment Control picks a bank account for a statement import and a bank entry for a
 * settlement's Match button. Neither may depend on the order the rows happen to load in:
 * when there is one right answer it is used, and when there are several the person chooses.
 */

export type Selection<T> =
  | { kind: "one"; value: T }
  | { kind: "choose"; options: T[] }
  | { kind: "none" };

/** Active bank accounts a statement for this branch can be imported into, in a stable order. */
export function bankImportAccounts(
  accounts: readonly PaymentAccount[],
  scope: { tenantId: string; branchId?: string },
) {
  return accounts
    .filter(
      (account) =>
        account.tenantId === scope.tenantId &&
        account.type === "BANK" &&
        account.active &&
        (!scope.branchId || !account.branchId || account.branchId === scope.branchId),
    )
    .sort(
      (left, right) =>
        left.code.localeCompare(right.code) ||
        left.name.localeCompare(right.name) ||
        left.id.localeCompare(right.id),
    );
}

export function resolveBankImportAccount(
  accounts: readonly PaymentAccount[],
  scope: { tenantId: string; branchId?: string },
  chosenAccountId?: string,
): Selection<PaymentAccount> {
  const eligible = bankImportAccounts(accounts, scope);
  if (chosenAccountId) {
    const chosen = eligible.find((account) => account.id === chosenAccountId);
    return chosen ? { kind: "one", value: chosen } : { kind: "none" };
  }
  if (eligible.length === 1) return { kind: "one", value: eligible[0]! };
  return eligible.length ? { kind: "choose", options: eligible } : { kind: "none" };
}

/**
 * Bank entries that could be an app's payout for this settlement: money in, same currency,
 * same branch when both say, not already used up, and exactly the amount still expected.
 * Ordered by how close the entry's date is to the payout date, then by reference.
 */
export function settlementBankCandidates(
  settlement: Pick<
    SettlementBatch,
    "currency" | "branchId" | "netExpectedMinor" | "netSettledMinor" | "settledAt" | "periodEnd"
  >,
  bankTransactions: readonly BankTransaction[],
) {
  const remaining = settlement.netExpectedMinor - settlement.netSettledMinor;
  if (remaining <= 0) return [];
  const anchor = Date.parse(settlement.settledAt ?? settlement.periodEnd);
  const distance = (bank: BankTransaction) => {
    const time = Date.parse(bank.valueDate ?? bank.date);
    return Number.isFinite(time) && Number.isFinite(anchor)
      ? Math.abs(time - anchor)
      : Number.MAX_SAFE_INTEGER;
  };
  return bankTransactions
    .filter(
      (bank) =>
        bank.currency.toUpperCase() === settlement.currency.toUpperCase() &&
        bank.amountMinor > 0 &&
        bank.amountMinor === remaining &&
        !["MATCHED", "DUPLICATE", "IGNORED"].includes(bank.status) &&
        !(settlement.branchId && bank.branchId && bank.branchId !== settlement.branchId),
    )
    .sort(
      (left, right) =>
        distance(left) - distance(right) ||
        left.externalTransactionId.localeCompare(right.externalTransactionId) ||
        left.id.localeCompare(right.id),
    );
}

export function resolveSettlementBankEntry(
  settlement: Parameters<typeof settlementBankCandidates>[0],
  bankTransactions: readonly BankTransaction[],
  chosenBankId?: string,
): Selection<BankTransaction> {
  const candidates = settlementBankCandidates(settlement, bankTransactions);
  if (chosenBankId) {
    const chosen = candidates.find((bank) => bank.id === chosenBankId);
    return chosen ? { kind: "one", value: chosen } : { kind: "none" };
  }
  if (candidates.length === 1) return { kind: "one", value: candidates[0]! };
  return candidates.length ? { kind: "choose", options: candidates } : { kind: "none" };
}

/** "2026-08-30 PAYOUT-17 KES 500.00": enough to tell two entries of the same amount apart. */
export function bankEntryLabel(bank: BankTransaction) {
  const date = (bank.valueDate ?? bank.date).slice(0, 10);
  const amount = formatMinor(bank.amountMinor, bank.currency);
  return `${date} ${bank.reference ?? bank.externalTransactionId} ${amount}`;
}
