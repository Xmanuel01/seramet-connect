import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  compileSqliteMigrationForPostgres,
  postgresCompatibilityPrelude,
} from "@/server/database/postgres-migration-compiler";
import { createMigratedTestDatabase, migrationFiles } from "@/server/database/sqlite-test-adapter";

// A closed month takes no new entries and no newly posted drafts, and its closed days stay
// closed, on SQLite and on PostgreSQL alike (migration 0043). Reopening the month lifts it.
const stamp = "2026-12-01T09:00:00.000Z";
const journal = (id: string, date: string, status: string) =>
  `INSERT INTO journal_entries (tenant_id,id,branch_id,source_type,source_id,business_date,status,description,correlation_id,payload_json,created_at,posted_at)
   VALUES ('t','${id}','b','MANUAL','${id}','${date}','${status}','x','c','{}','${stamp}',NULL)`;
const setup = [
  `INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at)
   VALUES ('t','t','T','T','KES','Africa/Nairobi','en-KE',1,'{}','${stamp}','${stamp}')`,
  `INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json)
   VALUES ('t','b','B','B','Africa/Nairobi',240,1,'{}')`,
  `INSERT INTO day_closes (tenant_id,id,branch_id,business_date,status,version,payload_json,created_at,updated_at)
   VALUES ('t','day','b','2026-11-02','CLOSED',1,'{}','${stamp}','${stamp}')`,
  "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency) VALUES ('t','cash','1000','Cash','ASSET','KES')",
  "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency) VALUES ('t','sales','4000','Sales','REVENUE','KES')",
  journal("draft", "2026-11-20", "DRAFT"),
  `INSERT INTO journal_lines (tenant_id,journal_entry_id,line_number,account_id,debit_minor,credit_minor,currency,payload_json)
   VALUES ('t','draft',1,'cash',100,0,'KES','{}'),('t','draft',2,'sales',0,100,'KES','{}')`,
  `INSERT INTO period_closes (tenant_id,branch_id,period_start,period_end,status,closed_by,closed_at,snapshot_json)
   VALUES ('t','b','2026-11-01','2026-11-30','CLOSED','Owner','${stamp}','{}')`,
];
const refused = [
  journal("late", "2026-11-15", "DRAFT"),
  "UPDATE journal_entries SET status='POSTED' WHERE tenant_id='t' AND id='draft'",
  "UPDATE day_closes SET status='REOPENED' WHERE tenant_id='t' AND id='day'",
];
const allowed = [journal("december", "2026-12-01", "DRAFT")];
const reopen = "UPDATE period_closes SET status='REOPENED' WHERE tenant_id='t' AND branch_id='b'";

describe("closed-month lock", () => {
  it("refuses entries into a closed month on SQLite", () => {
    const db = createMigratedTestDatabase();
    try {
      for (const sql of setup) db.sqlite.exec(sql);
      for (const sql of refused) expect(() => db.sqlite.exec(sql)).toThrow(/PERIOD_CLOSED/);
      for (const sql of allowed) db.sqlite.exec(sql);
      db.sqlite.exec(reopen);
      for (const sql of refused) db.sqlite.exec(sql);
    } finally {
      db.close();
    }
  });

  it("refuses entries into a closed month on PostgreSQL", async () => {
    const postgres = new PGlite();
    try {
      await postgres.exec(postgresCompatibilityPrelude);
      for (const file of migrationFiles)
        await postgres.exec(
          compileSqliteMigrationForPostgres(
            readFileSync(resolve(process.cwd(), "migrations", file), "utf8"),
          ).sql,
        );
      for (const sql of setup) await postgres.exec(sql);
      for (const sql of refused) await expect(postgres.exec(sql)).rejects.toThrow(/PERIOD_CLOSED/);
      for (const sql of allowed) await postgres.exec(sql);
      await postgres.exec(reopen);
      for (const sql of refused) await postgres.exec(sql);
    } finally {
      await postgres.close();
    }
  }, 120_000);
});
