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
  /** Set when the movement belongs to a payment, e.g. change given on a cash sale. */
  paymentTransactionId?: string;
  branchId: string;
  type: string;
  amountMinor: number;
  currency: string;
  reason: string;
  actor: string;
  timestamp: string;
};

type Branch = { id: string; timezone: string; business_day_cutoff_minutes: number };

/**
 * Only cash paid out by staff is an expense. A PAID_OUT tied to a payment (change given in the
 * base currency on a foreign-currency cash sale) is part of that sale, not a payout.
 */
export function isTillPayout(movement: { type?: unknown; paymentTransactionId?: unknown }) {
  return (
    typeof movement.type === "string" &&
    expenseMovementTypes.has(movement.type) &&
    !movement.paymentTransactionId
  );
}

type MappedAccount = {
  mapping_key: string;
  scope_key: string;
  account_id: string;
  account_type: string;
  currency: string;
  active: number;
  branch_id: string | null;
};

const refuse = (message: string) => new ServerOperationError("VALIDATION_FAILED", 409, message);

/**
 * The approved account mapped for a key at the branch, falling back to the restaurant-wide
 * mapping. The account must be active, of an allowed type, in the restaurant currency and
 * either restaurant-wide or this branch's own.
 */
function resolveMapping(
  rows: readonly MappedAccount[],
  input: { key: string; branchId: string; currency: string; types: readonly string[] },
) {
  const candidates = rows
    .filter((row) => row.mapping_key === input.key)
    .filter((row) => row.scope_key === `BRANCH:${input.branchId}` || row.scope_key === "TENANT")
    .sort((a, b) => (a.scope_key === "TENANT" ? 1 : 0) - (b.scope_key === "TENANT" ? 1 : 0));
  const chosen = candidates[0];
  if (!chosen) return undefined;
  if (
    chosen.active !== 1 ||
    !input.types.includes(chosen.account_type) ||
    chosen.currency !== input.currency ||
    (chosen.branch_id !== null && chosen.branch_id !== input.branchId)
  ) {
    throw refuse(
      `The account mapped for ${input.key === "CASH" ? "cash" : "till payouts"} cannot take this entry; fix it in Setup Centre`,
    );
  }
  return chosen.account_id;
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
  for (const movement of payouts) {
    if (movement.currency !== input.currency) {
      throw refuse(
        `Record cash paid out in ${input.currency}; other currencies are not booked as expenses yet`,
      );
    }
  }
  const mappings = await db
    .prepare(
      `SELECT m.mapping_key,m.scope_key,m.account_id,a.account_type,a.currency,a.active,a.branch_id
       FROM setup_account_mappings m
       JOIN accounts a ON a.tenant_id=m.tenant_id AND a.id=m.account_id
       WHERE m.tenant_id=? AND m.status='CONFIGURED' AND m.finance_signoff_status='APPROVED'
         AND m.mapping_key IN ('CASH',?)`,
    )
    .bind(input.tenantId, TILL_PAYOUT_MAPPING_KEY)
    .all<MappedAccount>();
  const rows = mappings.results ?? [];
  const statements: D1PreparedStatement[] = [];
  let createdExpenseAccountId: string | undefined;
  for (const movement of payouts) {
    const branch = input.branches.get(movement.branchId);
    if (!branch) throw new Error("Cash movement branch is invalid");
    const cashAccountId = resolveMapping(rows, {
      key: "CASH",
      branchId: branch.id,
      currency: input.currency,
      types: ["CASH", "ASSET"],
    });
    if (!cashAccountId) {
      throw refuse("Set up the cash account in Setup Centre before recording cash paid out");
    }
    let expenseAccountId = resolveMapping(rows, {
      key: TILL_PAYOUT_MAPPING_KEY,
      branchId: branch.id,
      currency: input.currency,
      types: [TILL_PAYOUT_ACCOUNT.accountType],
    });
    if (!expenseAccountId) {
      if (!createdExpenseAccountId) {
        const created = await tillPayoutAccountStatements(db, input);
        createdExpenseAccountId = created.accountId;
        statements.push(...created.statements);
      }
      expenseAccountId = createdExpenseAccountId;
    }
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
 * part of the standard chart: reuse a matching restaurant-wide 6200 account, otherwise create one
 * (6200-STD when 6200 is already used for something else), and map it. The mapping is a plain
 * insert: if someone maps the account at the same moment, the unique key aborts this whole
 * batch and the payout is retried against the mapping they chose.
 */
async function tillPayoutAccountStatements(
  db: D1Database,
  input: { tenantId: string; currency: string; actorId: string; stamp: string },
) {
  const accounts = await db
    .prepare(
      `SELECT id,code,account_type,currency,active FROM accounts
       WHERE tenant_id=? AND branch_id IS NULL AND code IN (?,?)`,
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
         VALUES (?,?,NULL,'TENANT',?,'OPTIONAL',?,'CONFIGURED','APPROVED',?,?,?,?)`,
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
