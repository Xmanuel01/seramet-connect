import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  compileSqliteMigrationForPostgres,
  postgresCompatibilityPrelude,
} from "@/server/database/postgres-migration-compiler";
import { createMigratedTestDatabase, migrationFiles } from "@/server/database/sqlite-test-adapter";

// A bill left unpaid when its day closes is collected on a later day. The closed day's figures
// stay fixed, but the payment against the bill must go through (migration 0042), on SQLite and
// on PostgreSQL alike.
const stamp = "2026-11-02T09:00:00.000Z";
const setup = [
  `INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at)
   VALUES ('t','t','T','T','KES','Africa/Nairobi','en-KE',1,'{}','${stamp}','${stamp}')`,
  `INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json)
   VALUES ('t','b','B','B','Africa/Nairobi',240,1,'{}')`,
  `INSERT INTO invoices (tenant_id,id,branch_id,invoice_number,status,business_date,currency,total_minor,paid_minor,version,payload_json,created_at,updated_at)
   VALUES ('t','inv','b','INV-1','OPEN','2026-11-02','KES',60000,0,1,'{}','${stamp}','${stamp}')`,
  `INSERT INTO day_closes (tenant_id,id,branch_id,business_date,status,version,payload_json,created_at,updated_at)
   VALUES ('t','day','b','2026-11-02','CLOSED',1,'{}','${stamp}','${stamp}')`,
];
const collect = `UPDATE invoices SET status='PAID',paid_minor=60000,version=2,payload_json='{"paid":600}',updated_at='${stamp}' WHERE tenant_id='t' AND id='inv'`;
const refused = [
  "UPDATE invoices SET total_minor=50000 WHERE tenant_id='t' AND id='inv'",
  "UPDATE invoices SET status='VOID' WHERE tenant_id='t' AND id='inv'",
  "UPDATE invoices SET business_date='2026-11-03' WHERE tenant_id='t' AND id='inv'",
  "UPDATE invoices SET paid_minor=0 WHERE tenant_id='t' AND id='inv'",
];

describe("closed-day invoice lock", () => {
  it("collects a carried-over bill but keeps the closed day's figures on SQLite", () => {
    const db = createMigratedTestDatabase();
    try {
      for (const sql of setup) db.sqlite.exec(sql);
      db.sqlite.exec(collect);
      for (const sql of refused) expect(() => db.sqlite.exec(sql)).toThrow(/BUSINESS_DATE_CLOSED/);
    } finally {
      db.close();
    }
  });

  it("collects a carried-over bill but keeps the closed day's figures on PostgreSQL", async () => {
    const postgres = new PGlite();
    try {
      await postgres.exec(postgresCompatibilityPrelude);
      for (const file of migrationFiles) {
        await postgres.exec(
          compileSqliteMigrationForPostgres(
            readFileSync(resolve(process.cwd(), "migrations", file), "utf8"),
          ).sql,
        );
      }
      for (const sql of setup) await postgres.exec(sql);
      await postgres.exec(collect);
      for (const sql of refused)
        await expect(postgres.exec(sql)).rejects.toThrow(/BUSINESS_DATE_CLOSED/);
    } finally {
      await postgres.close();
    }
  }, 120_000);
});
