import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEmptyTransactionState, normalizeTransactionState } from "@/lib/transaction-engine";
import {
  bankImportAccounts,
  resolveBankImportAccount,
  resolveSettlementBankEntry,
} from "@/payments/bank-match-selection";
import { CustodyLedger } from "@/payments/custody-ledger";
import { ReconciliationEngine } from "@/payments/reconciliation-engine";
import type { BankTransaction, PaymentAccount, SettlementBatch } from "@/payments/types";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import { formatMoney } from "@/server/email/layout";

const tenantId = DEMO_TENANT_ID;
const branchId = DEMO_WESTLANDS_BRANCH_ID;

afterEach(() => setConfigurationRepositoryForTests(undefined));

function bank(id: string, amountMinor: number, extra: Partial<BankTransaction> = {}) {
  return {
    id,
    tenantId,
    branchId,
    accountId: "account-demo-bank",
    externalTransactionId: `EXT-${id}`,
    date: "2026-08-30T12:00:00.000Z",
    amountMinor,
    currency: "KES",
    description: "Statement row",
    status: "IMPORTED",
    importedAt: "2026-08-30T13:00:00.000Z",
    sourceAdapter: "TEST",
    ...extra,
  } as BankTransaction;
}

function settlement(netExpectedMinor: number): SettlementBatch {
  return {
    id: "SETTLE-1",
    tenantId,
    branchId,
    connectionId: "connection-demo-uber-eats",
    externalSettlementId: "PAYOUT-1",
    periodStart: "2026-08-24T00:00:00.000Z",
    periodEnd: "2026-08-30T23:59:59.000Z",
    settledAt: "2026-08-30T12:00:00.000Z",
    currency: "KES",
    grossSalesMinor: netExpectedMinor,
    commissionsMinor: 0,
    serviceFeesMinor: 0,
    deliveryAdjustmentsMinor: 0,
    promotionsMinor: 0,
    refundsMinor: 0,
    taxAdjustmentsMinor: 0,
    otherAdjustmentsMinor: 0,
    netExpectedMinor,
    netSettledMinor: 0,
    status: "IMPORTED",
    importedBy: "tester",
    importedAt: "2026-08-30T13:00:00.000Z",
  } as SettlementBatch;
}

function account(id: string, code: string): PaymentAccount {
  return {
    id,
    tenantId,
    code,
    name: `Bank ${code}`,
    type: "BANK",
    currency: "KES",
    active: true,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

describe("Payment Control chooses the same bank entry whatever the row order", () => {
  it("never offers a money-out entry for an app payout", () => {
    const rows = [bank("DEBIT", -50_000), bank("CREDIT", 50_000)];
    for (const order of [rows, [...rows].reverse()]) {
      const choice = resolveSettlementBankEntry(settlement(50_000), order);
      expect(choice).toMatchObject({ kind: "one", value: { id: "CREDIT" } });
    }
    const debitOnly = resolveSettlementBankEntry(settlement(50_000), [bank("DEBIT", -50_000)]);
    expect(debitOnly).toEqual({ kind: "none" });
  });

  it("asks the person to pick when two money-in entries have the payout's amount", () => {
    const rows = [
      bank("FAR", 50_000, { date: "2026-08-20T12:00:00.000Z" }),
      bank("NEAR", 50_000, { date: "2026-08-30T15:00:00.000Z" }),
    ];
    for (const order of [rows, [...rows].reverse()]) {
      const choice = resolveSettlementBankEntry(settlement(50_000), order);
      expect(choice.kind).toBe("choose");
      if (choice.kind === "choose") {
        expect(choice.options.map((row) => row.id)).toEqual(["NEAR", "FAR"]);
      }
      expect(resolveSettlementBankEntry(settlement(50_000), order, "FAR")).toMatchObject({
        kind: "one",
        value: { id: "FAR" },
      });
    }
  });

  it("skips used, ignored and other-branch entries", () => {
    const rows = [
      bank("USED", 50_000, { status: "MATCHED" }),
      bank("IGNORED", 50_000, { status: "IGNORED" }),
      bank("OTHER-BRANCH", 50_000, { branchId: "branch-elsewhere" }),
      bank("OK", 50_000),
    ];
    expect(resolveSettlementBankEntry(settlement(50_000), rows)).toMatchObject({
      kind: "one",
      value: { id: "OK" },
    });
  });

  it("asks which bank account a statement is from when there are several", () => {
    const accounts = [account("ACC-B", "1020"), account("ACC-A", "1010")];
    for (const order of [accounts, [...accounts].reverse()]) {
      expect(bankImportAccounts(order, { tenantId }).map((row) => row.id)).toEqual([
        "ACC-A",
        "ACC-B",
      ]);
      expect(resolveBankImportAccount(order, { tenantId }).kind).toBe("choose");
      expect(resolveBankImportAccount(order, { tenantId }, "ACC-B")).toMatchObject({
        kind: "one",
        value: { id: "ACC-B" },
      });
    }
    expect(resolveBankImportAccount([account("ACC-A", "1010")], { tenantId })).toMatchObject({
      kind: "one",
      value: { id: "ACC-A" },
    });
  });
});

describe("reconciliation only matches money coming in", () => {
  const reconciliation = new ReconciliationEngine();
  beforeEach(() => {
    const platform = createDefaultDemoPlatformState();
    setConfigurationRepositoryForTests(new ConfigurationRepository(platform));
  });

  function stateWithBankRows(rows: BankTransaction[], batches: SettlementBatch[] = []) {
    const state = normalizeTransactionState(createEmptyTransactionState(tenantId));
    state.paymentOperations!.bankTransactions.push(...rows);
    state.paymentOperations!.settlementBatches.push(...batches);
    return state;
  }

  it("refuses to match an app payout to a debit of the same size", () => {
    const state = stateWithBankRows([bank("DEBIT", -50_000)], [settlement(50_000)]);
    expect(() =>
      reconciliation.matchSettlementToBank(state, {
        tenantId,
        settlementBatchId: "SETTLE-1",
        bankTransactionId: "DEBIT",
        actor: "tester",
      }),
    ).toThrow(/money-in bank entry/);
  });

  it("refuses a bank entry from another branch", () => {
    const state = stateWithBankRows(
      [bank("CREDIT", 50_000, { branchId: "branch-elsewhere" })],
      [settlement(50_000)],
    );
    expect(() =>
      reconciliation.matchSettlementToBank(state, {
        tenantId,
        settlementBatchId: "SETTLE-1",
        bankTransactionId: "CREDIT",
        actor: "tester",
      }),
    ).toThrow(/another branch/);
  });

  it("still matches the payout to its money-in entry", () => {
    const before = stateWithBankRows([bank("CREDIT", 50_000)], [settlement(50_000)]);
    const state = reconciliation.matchSettlementToBank(before, {
      tenantId,
      settlementBatchId: "SETTLE-1",
      bankTransactionId: "CREDIT",
      actor: "tester",
    });
    expect(state.paymentOperations!.settlementBatches[0]!.status).toBe("MATCHED");
  });
});

describe("rider journals use the branch business day", () => {
  function ledger() {
    const platform = createDefaultDemoPlatformState();
    const branch = platform.branches.find((candidate) => candidate.id === branchId)!;
    branch.timezone = "Africa/Nairobi";
    branch.metadata["businessDayCutoffMinutes"] = 240;
    const configuration = new ConfigurationRepository(platform);
    setConfigurationRepositoryForTests(configuration);
    return new CustodyLedger(configuration);
  }

  function remitAt(occurredAt: string) {
    const custody = ledger();
    let state = custody.createObligation(createEmptyTransactionState(tenantId), {
      tenantId,
      branchId,
      orderId: "ORD-RIDER-1",
      currency: "KES",
      collectionMode: "CASH_DUE",
      amountDueMinor: 100_000,
      merchantAmountDueMinor: 100_000,
      custodyAccountId: "account-demo-rider-custody",
    });
    const obligationId = state.paymentOperations!.custodyObligations[0]!.id;
    state = custody.recordCustomerCollection(state, {
      tenantId,
      obligationId,
      amountMinor: 100_000,
      merchantAppliedMinor: 100_000,
      marketplaceFeeAppliedMinor: 0,
      unclassifiedAppliedMinor: 0,
      tender: "CASH",
      actor: "tester",
      occurredAt,
    });
    state = custody.recordRemittance(state, {
      tenantId,
      obligationId,
      amountMinor: 100_000,
      tender: "CASH",
      toHolder: "CASH_DRAWER",
      destinationAccountId: "account-demo-cash",
      actor: "tester",
      occurredAt,
    });
    return state.paymentOperations!.journals.find(
      (journal) => journal.sourceType === "CUSTODY_REMITTANCE",
    )!;
  }

  it("keeps a 3:30 AM remittance on the previous business day before a 4:00 AM cutoff", () => {
    // 00:30 UTC is 03:30 in Nairobi.
    expect(remitAt("2026-08-31T00:30:00.000Z").businessDate).toBe("2026-08-30");
  });

  it("moves to the new business day after the cutoff", () => {
    // 01:30 UTC is 04:30 in Nairobi.
    expect(remitAt("2026-08-31T01:30:00.000Z").businessDate).toBe("2026-08-31");
  });
});

describe("email money uses each currency's minor units", () => {
  it("shows UGX 1,000 as 1,000, not 10", () => {
    expect(formatMoney(1_000, "UGX")).toMatch(/1,000/);
    expect(formatMoney(1_000, "UGX")).not.toMatch(/\b10\b/);
  });

  it("keeps two decimals for KES", () => {
    expect(formatMoney(123_456, "KES")).toMatch(/1,234\.56/);
  });
});
