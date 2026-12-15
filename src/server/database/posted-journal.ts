import type { D1Database, D1PreparedStatement } from "@/server/database/d1";
import {
  refuse,
  resolveMapping,
  standardAccountStatements,
  type MappedAccount,
  type StandardAccount,
} from "@/server/database/till-payout-ledger";

/** One debit or credit on a journal; exactly one of the two amounts is above zero. */
export type JournalLine = { accountId: string; debitMinor: number; creditMinor: number };

/**
 * Statements writing one balanced, posted journal. The journal is inserted as a draft with its
 * lines and then posted, so the balance check and the closed-period lock both apply to it.
 */
export function postedJournalStatements(
  db: D1Database,
  input: {
    tenantId: string;
    id: string;
    branchId: string;
    sourceType: string;
    sourceId: string;
    businessDate: string;
    description: string;
    correlationId: string;
    currency: string;
    payload: Record<string, unknown>;
    stamp: string;
    lines: readonly JournalLine[];
  },
): D1PreparedStatement[] {
  const lines = input.lines.filter((line) => line.debitMinor > 0 || line.creditMinor > 0);
  const debit = lines.reduce((sum, line) => sum + line.debitMinor, 0);
  const credit = lines.reduce((sum, line) => sum + line.creditMinor, 0);
  if (
    lines.length < 2 ||
    debit !== credit ||
    lines.some(
      (line) =>
        !Number.isSafeInteger(line.debitMinor) ||
        !Number.isSafeInteger(line.creditMinor) ||
        line.debitMinor < 0 ||
        line.creditMinor < 0 ||
        line.debitMinor > 0 === line.creditMinor > 0,
    )
  )
    throw new Error(`Journal ${input.id} does not balance`);
  return [
    db
      .prepare(
        `INSERT INTO journal_entries
          (tenant_id,id,branch_id,source_type,source_id,business_date,status,description,
           correlation_id,payload_json,created_at,posted_at)
         VALUES (?,?,?,?,?,?,'DRAFT',?,?,?,?,NULL)`,
      )
      .bind(
        input.tenantId,
        input.id,
        input.branchId,
        input.sourceType,
        input.sourceId,
        input.businessDate,
        input.description,
        input.correlationId,
        JSON.stringify(input.payload),
        input.stamp,
      ),
    ...lines.map((line, index) =>
      db
        .prepare(
          `INSERT INTO journal_lines
            (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,
             currency,payload_json) VALUES (?,?,?,?,?,?,?,'{}')`,
        )
        .bind(
          input.tenantId,
          input.id,
          index + 1,
          line.accountId,
          line.debitMinor,
          line.creditMinor,
          input.currency,
        ),
    ),
    db
      .prepare(
        "UPDATE journal_entries SET status='POSTED',posted_at=? WHERE tenant_id=? AND id=? AND status='DRAFT'",
      )
      .bind(input.stamp, input.tenantId, input.id),
  ];
}

/**
 * The accounts a posting needs, by Setup Centre mapping key. A key with a standard account
 * creates and maps that account the first time; a key without one must already be mapped.
 */
export async function mappedAccounts(
  db: D1Database,
  input: { tenantId: string; branchId: string; currency: string; actorId: string; stamp: string },
  wanted: ReadonlyArray<{
    key: string;
    types: readonly string[];
    label: string;
    standard?: Omit<StandardAccount, "mappingKey">;
  }>,
): Promise<{ accounts: Map<string, string>; statements: D1PreparedStatement[] }> {
  const keys = wanted.map((item) => item.key);
  const rows =
    (
      await db
        .prepare(
          `SELECT m.mapping_key,m.scope_key,m.account_id,a.account_type,a.currency,a.active,a.branch_id
           FROM setup_account_mappings m
           JOIN accounts a ON a.tenant_id=m.tenant_id AND a.id=m.account_id
           WHERE m.tenant_id=? AND m.status='CONFIGURED' AND m.finance_signoff_status='APPROVED'
             AND m.mapping_key IN (${keys.map(() => "?").join(",")})`,
        )
        .bind(input.tenantId, ...keys)
        .all<MappedAccount>()
    ).results ?? [];
  const accounts = new Map<string, string>();
  const statements: D1PreparedStatement[] = [];
  for (const item of wanted) {
    const found = resolveMapping(rows, {
      key: item.key,
      branchId: input.branchId,
      currency: input.currency,
      types: item.types,
    });
    if (found) {
      accounts.set(item.key, found);
      continue;
    }
    if (!item.standard)
      throw refuse(`Set up the ${item.label} account in Setup Centre before posting this`);
    const created = await standardAccountStatements(db, input, {
      ...item.standard,
      mappingKey: item.key,
    });
    accounts.set(item.key, created.accountId);
    statements.push(...created.statements);
  }
  return { accounts, statements };
}
