import type { D1Database, D1PreparedStatement } from "@/server/database/d1";
import { businessDateForTimestamp } from "@/lib/business-date";
import { ServerOperationError } from "@/server/errors";

/**
 * Cash paid out of a till (a supplier paid from the drawer, petty cash) is an operating
 * expense. Each such drawer movement posts one balanced journal: debit "Till payouts and petty
 * cash", credit the cash account. Safe drops and cash added stay out of the ledger: they move
 * cash between the till and the safe, which are both cash on hand.
 */
export const TILL_PAYOUT_MAPPING_KEY = "TILL_PAYOUTS";
export const TILL_PAYOUT_ACCOUNT = {
  code: "6200",
  name: "Till payouts and petty cash",
  accountType: "EXPENSE",
} as const;
const expenseMovementTypes = new Set(["PAID_OUT", "PETTY_CASH"]);

export type TillPayoutMovement = {
  id: string;
  branchId: string;
  type: string;
  amountMinor: number;
  currency: string;
  reason: string;
  actor: string;
  timestamp: string;
};

type Branch = { id: string; timezone: string; business_day_cutoff_minutes: number };

export function isTillPayout(movement: { type?: unknown }) {
  return typeof movement.type === "string" && expenseMovementTypes.has(movement.type);
}

/** Statements posting each till payout, creating the expense account the first time. */
export async function tillPayoutJournalStatements(
  db: D1Database,
  input: {
    tenantId: string;
    currency: string;
    movements: readonly TillPayoutMovement[];
    branches: ReadonlyMap<string, Branch>;
    actorId: string;
    correlationId: string;
    stamp: string;
  },
): Promise<D1PreparedStatement[]> {
  const payouts = input.movements.filter(isTillPayout);
  if (!payouts.length) return [];
  const mappings = await db
    .prepare(
      `SELECT mapping_key,account_id FROM setup_account_mappings
       WHERE tenant_id=? AND scope_key='TENANT' AND status='CONFIGURED'
         AND mapping_key IN ('CASH',?)`,
    )
    .bind(input.tenantId, TILL_PAYOUT_MAPPING_KEY)
    .all<{ mapping_key: string; account_id: string }>();
  const mapped = new Map((mappings.results ?? []).map((row) => [row.mapping_key, row.account_id]));
  const cashAccountId = mapped.get("CASH");
  if (!cashAccountId) {
    throw new ServerOperationError(
      "VALIDATION_FAILED",
      409,
      "Set up the cash account in Setup Centre before recording cash paid out",
    );
  }
  const statements: D1PreparedStatement[] = [];
  let expenseAccountId = mapped.get(TILL_PAYOUT_MAPPING_KEY);
  if (!expenseAccountId) {
    const created = await tillPayoutAccountStatements(db, input);
    expenseAccountId = created.accountId;
    statements.push(...created.statements);
  }
  for (const movement of payouts) {
    const branch = input.branches.get(movement.branchId);
    if (!branch) throw new Error("Cash movement branch is invalid");
    const journalId = `JRN-TILL-${movement.id}`;
    const businessDate = businessDateForTimestamp(
      movement.timestamp,
      branch.timezone,
      Number(branch.business_day_cutoff_minutes ?? 0),
    );
    const description = `${movement.type === "PETTY_CASH" ? "Petty cash" : "Cash paid out"}: ${movement.reason}`;
    statements.push(
      db
        .prepare(
          `INSERT INTO journal_entries
            (tenant_id,id,branch_id,source_type,source_id,business_date,status,description,
             correlation_id,payload_json,created_at,posted_at)
           VALUES (?,?,?,'CASH_MOVEMENT',?,?,'DRAFT',?,?,?,?,NULL)`,
        )
        .bind(
          input.tenantId,
          journalId,
          branch.id,
          movement.id,
          businessDate,
          description,
          input.correlationId,
          JSON.stringify({
            cashMovementId: movement.id,
            movementType: movement.type,
            recordedBy: movement.actor,
          }),
          input.stamp,
        ),
      ...[
        [expenseAccountId, movement.amountMinor, 0],
        [cashAccountId, 0, movement.amountMinor],
      ].map(([accountId, debit, credit], index) =>
        db
          .prepare(
            `INSERT INTO journal_lines
              (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,
               currency,payload_json) VALUES (?,?,?,?,?,?,?,'{}')`,
          )
          .bind(input.tenantId, journalId, index + 1, accountId, debit, credit, movement.currency),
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

/**
 * The standard "Till payouts and petty cash" account for a restaurant onboarded before it was
 * part of the standard chart: reuse a matching 6200 account, otherwise create one (6200-STD when
 * 6200 is already used for something else), and map it.
 */
async function tillPayoutAccountStatements(
  db: D1Database,
  input: { tenantId: string; currency: string; actorId: string; stamp: string },
) {
  const accounts = await db
    .prepare(
      `SELECT id,code,account_type,currency,active FROM accounts
       WHERE tenant_id=? AND code IN (?,?)`,
    )
    .bind(input.tenantId, TILL_PAYOUT_ACCOUNT.code, `${TILL_PAYOUT_ACCOUNT.code}-STD`)
    .all<{ id: string; code: string; account_type: string; currency: string; active: number }>();
  const byCode = new Map((accounts.results ?? []).map((row) => [row.code, row]));
  const fits = (row?: { account_type: string; currency: string; active: number }) =>
    row &&
    row.account_type === TILL_PAYOUT_ACCOUNT.accountType &&
    row.currency === input.currency &&
    row.active === 1;
  const standard = byCode.get(TILL_PAYOUT_ACCOUNT.code);
  const code =
    standard && !fits(standard) ? `${TILL_PAYOUT_ACCOUNT.code}-STD` : TILL_PAYOUT_ACCOUNT.code;
  const existing = byCode.get(code);
  if (existing && !fits(existing)) {
    throw new ServerOperationError(
      "VALIDATION_FAILED",
      409,
      "Map an expense account for till payouts in Setup Centre before recording cash paid out",
    );
  }
  const accountId = existing?.id ?? `account-standard-${code.toLowerCase()}`;
  const statements: D1PreparedStatement[] = [];
  if (!existing) {
    statements.push(
      db
        .prepare(
          `INSERT INTO accounts (tenant_id,id,branch_id,code,name,account_type,currency,active,payload_json)
           VALUES (?,?,NULL,?,?,?,?,1,?)`,
        )
        .bind(
          input.tenantId,
          accountId,
          code,
          TILL_PAYOUT_ACCOUNT.name,
          TILL_PAYOUT_ACCOUNT.accountType,
          input.currency,
          JSON.stringify({ source: "standard-restaurant-chart" }),
        ),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO setup_account_mappings
          (tenant_id,id,branch_id,scope_key,mapping_key,requirement,account_id,status,
           finance_signoff_status,signed_off_by,signed_off_at,updated_by,updated_at)
         VALUES (?,?,NULL,'TENANT',?,'OPTIONAL',?,'CONFIGURED','APPROVED',?,?,?,?)
         ON CONFLICT(tenant_id,scope_key,mapping_key) DO NOTHING`,
      )
      .bind(
        input.tenantId,
        "account-map-tenant-till-payouts",
        TILL_PAYOUT_MAPPING_KEY,
        accountId,
        input.actorId,
        input.stamp,
        input.actorId,
        input.stamp,
      ),
  );
  return { accountId, statements };
}
