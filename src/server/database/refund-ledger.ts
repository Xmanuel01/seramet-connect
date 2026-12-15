import type { D1Database, D1PreparedStatement } from "@/server/database/d1";
import { ServerOperationError } from "@/server/errors";

/**
 * A refund handed back to a customer is booked once, when it is paid out: debit "Refunds and
 * returns" (a contra-income account, so net sales fall by the amount) and credit where the money
 * left from. Cash refunds leave the cash account (the drawer); refunds by M-Pesa, card or bank
 * leave the payment clearing account the original collection went into.
 */
export type CompletedRefund = {
  id: string;
  branchId: string;
  method: string;
  amountMinor: number;
  currency: string;
  businessDate: string;
  reason: string;
  completedBy: string;
  reference?: string;
};

type MappedAccount = {
  mapping_key: string;
  scope_key: string;
  account_id: string;
  active: number;
  currency: string;
  branch_id: string | null;
};

const refuse = (message: string) => new ServerOperationError("VALIDATION_FAILED", 409, message);

function mapped(rows: readonly MappedAccount[], key: string, branchId: string, currency: string) {
  const chosen = rows
    .filter((row) => row.mapping_key === key)
    .filter((row) => row.scope_key === `BRANCH:${branchId}` || row.scope_key === "TENANT")
    .sort((a, b) => (a.scope_key === "TENANT" ? 1 : 0) - (b.scope_key === "TENANT" ? 1 : 0))[0];
  if (!chosen) return undefined;
  if (
    chosen.active !== 1 ||
    chosen.currency !== currency ||
    (chosen.branch_id !== null && chosen.branch_id !== branchId)
  )
    throw refuse(
      `The account mapped for ${key.toLowerCase()} cannot take this refund; fix it in Setup Centre`,
    );
  return chosen.account_id;
}

export async function refundJournalStatements(
  db: D1Database,
  input: {
    tenantId: string;
    refunds: readonly CompletedRefund[];
    cashMethodCodes: ReadonlySet<string>;
    methodAccounts: ReadonlyMap<string, string>;
    correlationId: string;
    stamp: string;
  },
): Promise<D1PreparedStatement[]> {
  if (!input.refunds.length) return [];
  const rows =
    (
      await db
        .prepare(
          `SELECT m.mapping_key,m.scope_key,m.account_id,a.active,a.currency,a.branch_id
           FROM setup_account_mappings m
           JOIN accounts a ON a.tenant_id=m.tenant_id AND a.id=m.account_id
           WHERE m.tenant_id=? AND m.status='CONFIGURED' AND m.finance_signoff_status='APPROVED'
             AND m.mapping_key IN ('REFUNDS','SALES_REVENUE','CASH','PAYMENT_CLEARING')`,
        )
        .bind(input.tenantId)
        .all<MappedAccount>()
    ).results ?? [];
  const statements: D1PreparedStatement[] = [];
  for (const refund of input.refunds) {
    const isCash = input.cashMethodCodes.has(refund.method);
    // A restaurant that has no refunds account yet books the refund against sales directly.
    const debitAccount =
      mapped(rows, "REFUNDS", refund.branchId, refund.currency) ??
      mapped(rows, "SALES_REVENUE", refund.branchId, refund.currency);
    const creditAccount =
      input.methodAccounts.get(refund.method) ??
      mapped(rows, isCash ? "CASH" : "PAYMENT_CLEARING", refund.branchId, refund.currency);
    if (!debitAccount || !creditAccount)
      throw refuse(
        `Set up the refunds and ${isCash ? "cash" : "payment clearing"} accounts in Setup Centre before paying out refunds`,
      );
    const journalId = `JRN-REFUND-${refund.id}`;
    statements.push(
      db
        .prepare(
          `INSERT INTO journal_entries
            (tenant_id,id,branch_id,source_type,source_id,business_date,status,description,
             correlation_id,payload_json,created_at,posted_at)
           VALUES (?,?,?,'REFUND',?,?,'DRAFT',?,?,?,?,NULL)`,
        )
        .bind(
          input.tenantId,
          journalId,
          refund.branchId,
          refund.id,
          refund.businessDate,
          `Refund ${refund.id}: ${refund.reason}`,
          input.correlationId,
          JSON.stringify({
            refundId: refund.id,
            method: refund.method,
            paidOutBy: refund.completedBy,
            ...(refund.reference ? { reference: refund.reference } : {}),
          }),
          input.stamp,
        ),
      ...[
        [debitAccount, refund.amountMinor, 0],
        [creditAccount, 0, refund.amountMinor],
      ].map(([accountId, debit, credit], index) =>
        db
          .prepare(
            `INSERT INTO journal_lines
              (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,
               currency,payload_json) VALUES (?,?,?,?,?,?,?,'{}')`,
          )
          .bind(input.tenantId, journalId, index + 1, accountId, debit, credit, refund.currency),
      ),
      db
        .prepare(
          "UPDATE journal_entries SET status='POSTED',posted_at=? WHERE tenant_id=? AND id=? AND status='DRAFT'",
        )
        .bind(input.stamp, input.tenantId, journalId),
    );
  }
  return statements;
}
