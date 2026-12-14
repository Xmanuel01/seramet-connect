import { afterEach, describe, expect, it } from "vitest";
import { createMigratedTestDatabase } from "./sqlite-test-adapter";
import { tillPayoutJournalStatements, type TillPayoutMovement } from "./till-payout-ledger";

const tenantId = "tenant-a";
const branch = { id: "branch-a", timezone: "Africa/Nairobi", business_day_cutoff_minutes: 240 };
const stamp = "2026-12-14T09:00:00.000Z";
let db: ReturnType<typeof createMigratedTestDatabase> | undefined;
afterEach(() => db?.close());

function setup({
  cashMapping = true,
  existing6200,
}: { cashMapping?: boolean; existing6200?: string } = {}) {
  db = createMigratedTestDatabase();
  db.sqlite
    .prepare(
      "INSERT INTO tenants(id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
    )
    .run(tenantId, tenantId, "A", "A", stamp, stamp);
  db.sqlite
    .prepare(
      "INSERT INTO branches(tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,?,?,?,'Africa/Nairobi',240,1,'{}')",
    )
    .run(tenantId, branch.id, "BR", "Branch");
  const account = db.sqlite.prepare(
    "INSERT INTO accounts (tenant_id,id,branch_id,code,name,account_type,currency,active,payload_json) VALUES (?,?,NULL,?,?,?,'KES',1,'{}')",
  );
  account.run(tenantId, "acc-cash", "1000", "Cash on hand", "CASH");
  if (existing6200) account.run(tenantId, "acc-6200", "6200", "Something else", existing6200);
  if (cashMapping) {
    db.sqlite
      .prepare(
        `INSERT INTO setup_account_mappings
          (tenant_id,id,branch_id,scope_key,mapping_key,requirement,account_id,status,
           finance_signoff_status,signed_off_by,signed_off_at,updated_by,updated_at)
         VALUES (?,?,NULL,'TENANT','CASH','REQUIRED','acc-cash','CONFIGURED','APPROVED','owner',?,'owner',?)`,
      )
      .run(tenantId, "map-cash", stamp, stamp);
  }
  return db;
}

const movement = (overrides: Partial<TillPayoutMovement> = {}): TillPayoutMovement => ({
  id: "CASHMOV-0002",
  branchId: branch.id,
  type: "PAID_OUT",
  amountMinor: 30000,
  currency: "KES",
  reason: "Charcoal delivery",
  actor: "Cashier A",
  // 02:00 Nairobi is before the 04:00 cutoff, so it belongs to the previous business day.
  timestamp: "2026-12-13T23:00:00.000Z",
  ...overrides,
});

async function post(database: ReturnType<typeof setup>, movements: TillPayoutMovement[]) {
  const statements = await tillPayoutJournalStatements(database, {
    tenantId,
    currency: "KES",
    movements,
    branches: new Map([[branch.id, branch]]),
    actorId: "owner",
    correlationId: "corr-1",
    stamp,
  });
  if (statements.length) await database.batch(statements);
  return statements.length;
}

describe("till payouts in the ledger", () => {
  it("posts paid-outs and petty cash as expenses, creating the account once", async () => {
    const database = setup();
    await post(database, [
      movement(),
      movement({ id: "CASHMOV-0003", type: "PETTY_CASH", amountMinor: 5000, reason: "Soap" }),
    ]);
    const account = database.sqlite
      .prepare("SELECT id,code,name,account_type FROM accounts WHERE tenant_id=? AND code='6200'")
      .get(tenantId);
    expect(account).toMatchObject({
      id: "account-standard-6200",
      name: "Till payouts and petty cash",
      account_type: "EXPENSE",
    });
    const journals = database.sqlite
      .prepare(
        "SELECT id,source_type,source_id,business_date,status,description FROM journal_entries WHERE tenant_id=? ORDER BY id",
      )
      .all(tenantId);
    expect(journals).toEqual([
      {
        id: "JRN-TILL-CASHMOV-0002",
        source_type: "CASH_MOVEMENT",
        source_id: "CASHMOV-0002",
        business_date: "2026-12-13",
        status: "POSTED",
        description: "Cash paid out: Charcoal delivery",
      },
      {
        id: "JRN-TILL-CASHMOV-0003",
        source_type: "CASH_MOVEMENT",
        source_id: "CASHMOV-0003",
        business_date: "2026-12-13",
        status: "POSTED",
        description: "Petty cash: Soap",
      },
    ]);
    expect(
      database.sqlite
        .prepare(
          "SELECT account_id,debit_minor,credit_minor FROM journal_lines WHERE tenant_id=? AND journal_entry_id=? ORDER BY line_number",
        )
        .all(tenantId, "JRN-TILL-CASHMOV-0002"),
    ).toEqual([
      { account_id: "account-standard-6200", debit_minor: 30000, credit_minor: 0 },
      { account_id: "acc-cash", debit_minor: 0, credit_minor: 30000 },
    ]);

    // A later payout reuses the mapped account instead of creating another.
    await post(database, [movement({ id: "CASHMOV-0004", amountMinor: 100 })]);
    expect(
      database.sqlite
        .prepare("SELECT COUNT(*) AS count FROM accounts WHERE tenant_id=? AND code LIKE '6200%'")
        .get(tenantId),
    ).toEqual({ count: 1 });
  });

  it("leaves safe drops and cash added out of the ledger", async () => {
    const database = setup();
    expect(
      await post(database, [
        movement({ type: "CASH_DROP" }),
        movement({ id: "CASHMOV-0005", type: "PAID_IN" }),
      ]),
    ).toBe(0);
    expect(database.sqlite.prepare("SELECT COUNT(*) AS count FROM journal_entries").get()).toEqual({
      count: 0,
    });
  });

  it("uses 6200-STD when 6200 already holds a different kind of account", async () => {
    const database = setup({ existing6200: "ASSET" });
    await post(database, [movement()]);
    expect(
      database.sqlite
        .prepare("SELECT account_id FROM setup_account_mappings WHERE mapping_key='TILL_PAYOUTS'")
        .get(),
    ).toEqual({ account_id: "account-standard-6200-std" });
  });

  it("refuses a payout until the cash account is set up", async () => {
    const database = setup({ cashMapping: false });
    await expect(post(database, [movement()])).rejects.toThrow(/cash account/);
  });

  it("does not book change given on a sale as a payout", async () => {
    const database = setup();
    expect(await post(database, [movement({ paymentTransactionId: "PTX-0001" })])).toBe(0);
  });

  it("refuses a payout in a currency other than the restaurant's", async () => {
    const database = setup();
    await expect(post(database, [movement({ currency: "USD" })])).rejects.toThrow(
      /Record cash paid out in KES/,
    );
  });

  it("prefers the branch's own cash account and ignores unapproved mappings", async () => {
    const database = setup({ cashMapping: false });
    const account = database.sqlite.prepare(
      "INSERT INTO accounts (tenant_id,id,branch_id,code,name,account_type,currency,active,payload_json) VALUES (?,?,?,?,?,?,'KES',1,'{}')",
    );
    account.run(tenantId, "acc-branch-cash", branch.id, "1001", "Branch till", "CASH");
    const mapping = database.sqlite.prepare(
      `INSERT INTO setup_account_mappings
        (tenant_id,id,branch_id,scope_key,mapping_key,requirement,account_id,status,
         finance_signoff_status,signed_off_by,signed_off_at,updated_by,updated_at)
       VALUES (?,?,?,?,'CASH','REQUIRED',?,'CONFIGURED',?,'owner',?,'owner',?)`,
    );
    // An unapproved restaurant-wide mapping is not used.
    mapping.run(tenantId, "map-cash", null, "TENANT", "acc-cash", "PENDING", stamp, stamp);
    await expect(post(database, [movement()])).rejects.toThrow(/Set up the cash account/);
    mapping.run(
      tenantId,
      "map-branch-cash",
      branch.id,
      `BRANCH:${branch.id}`,
      "acc-branch-cash",
      "APPROVED",
      stamp,
      stamp,
    );
    await post(database, [movement()]);
    expect(
      database.sqlite.prepare("SELECT account_id FROM journal_lines WHERE credit_minor>0").get(),
    ).toEqual({ account_id: "acc-branch-cash" });
  });

  it("refuses a mapped cash account that is inactive", async () => {
    const database = setup();
    database.sqlite.prepare("UPDATE accounts SET active=0 WHERE id='acc-cash'").run();
    await expect(post(database, [movement()])).rejects.toThrow(/cannot take this entry/);
  });

  it("aborts when someone maps the payout account at the same moment", async () => {
    const database = setup();
    const statements = await tillPayoutJournalStatements(database, {
      tenantId,
      currency: "KES",
      movements: [movement()],
      branches: new Map([[branch.id, branch]]),
      actorId: "owner",
      correlationId: "corr-1",
      stamp,
    });
    database.sqlite
      .prepare(
        `INSERT INTO setup_account_mappings
          (tenant_id,id,branch_id,scope_key,mapping_key,requirement,account_id,status,
           finance_signoff_status,signed_off_by,signed_off_at,updated_by,updated_at)
         VALUES (?,'map-other',NULL,'TENANT','TILL_PAYOUTS','OPTIONAL','acc-cash','CONFIGURED','APPROVED','owner',?,'owner',?)`,
      )
      .run(tenantId, stamp, stamp);
    await expect(database.batch(statements)).rejects.toThrow();
    expect(database.sqlite.prepare("SELECT COUNT(*) AS count FROM journal_entries").get()).toEqual({
      count: 0,
    });
  });
});
