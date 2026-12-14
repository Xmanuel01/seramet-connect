import { describe, expect, it } from "vitest";
import { createMigratedTestDatabase } from "./sqlite-test-adapter";

describe("fiscal period migration", () => {
  it("is additive, scoped and immutable, with no active closing capability", () => {
    const db = createMigratedTestDatabase();
    try {
      const stamp = "2026-01-01T00:00:00Z";
      for (const tenant of ["a", "b"]) {
        db.sqlite
          .prepare(
            "INSERT INTO tenants(id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
          )
          .run(tenant, tenant, tenant, tenant, stamp, stamp);
        db.sqlite
          .prepare(
            "INSERT INTO branches(tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,?,?,?,'Africa/Nairobi',240,1,'{}')",
          )
          .run(tenant, "branch", "BR", "Branch");
      }
      expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM fiscal_calendars").get()?.count).toBe(
        0,
      );
      expect(
        db.sqlite.prepare("SELECT COUNT(*) AS count FROM financial_periods").get()?.count,
      ).toBe(0);
      const calendar = db.sqlite.prepare(
        "INSERT INTO fiscal_calendars(tenant_id,branch_id,start_month,currency,created_at) VALUES (?,?,?,?,?)",
      );
      calendar.run("a", "branch", 7, "KES", stamp);
      expect(() => calendar.run("a", "branch", 1, "KES", stamp)).toThrow();
      expect(() => calendar.run("b", "missing", 1, "KES", stamp)).toThrow();
      expect(() => calendar.run("b", "branch", 13, "KES", stamp)).toThrow();
      for (const currency of ["K1S", "kes", "KÉS", "KE", "KESS"]) {
        expect(() => calendar.run("b", "branch", 1, currency, stamp)).toThrow();
      }
      const period = db.sqlite.prepare(
        "INSERT INTO financial_periods(tenant_id,branch_id,fiscal_start_year,kind,ordinal,created_at) VALUES (?,?,?,?,?,?)",
      );
      period.run("a", "branch", 2026, "MONTHLY", 1, stamp);
      expect(() => period.run("a", "branch", 2026, "MONTHLY", 1, stamp)).toThrow();
      expect(() => period.run("a", "branch", 2026, "QUARTERLY", 5, stamp)).toThrow();
      expect(() => period.run("a", "branch", 2026, "ANNUAL", 2, stamp)).toThrow();
      expect(() => period.run("b", "branch", 2026, "MONTHLY", 1, stamp)).toThrow();
      expect(() => period.run("a", "branch", 2026.5, "MONTHLY", 2, stamp)).toThrow();
      expect(() => db.sqlite.exec("UPDATE fiscal_calendars SET start_month=1")).toThrow(
        /IMMUTABLE/,
      );
      expect(() => db.sqlite.exec("DELETE FROM fiscal_calendars")).toThrow(/IMMUTABLE/);
      expect(() => db.sqlite.exec("UPDATE financial_periods SET ordinal=2")).toThrow(/IMMUTABLE/);
      expect(() => db.sqlite.exec("DELETE FROM financial_periods")).toThrow(/IMMUTABLE/);
      expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM day_closes").get()?.count).toBe(0);
      expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM journal_entries").get()?.count).toBe(
        0,
      );
    } finally {
      db.close();
    }
  });
});
