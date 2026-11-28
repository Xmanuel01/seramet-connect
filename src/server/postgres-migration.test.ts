import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  compileSqliteMigrationForPostgres,
  postgresCompatibilityPrelude,
} from "@/server/database/postgres-migration-compiler";
import { migrationFiles } from "@/server/database/sqlite-test-adapter";

describe("PostgreSQL migration compatibility", () => {
  it("migrates the complete production schema from zero with translated invariants", async () => {
    const database = new PGlite();
    try {
      await database.exec(postgresCompatibilityPrelude);
      let triggerCount = 0;
      for (const file of migrationFiles) {
        const source = readFileSync(resolve(process.cwd(), "migrations", file), "utf8");
        const compiled = compileSqliteMigrationForPostgres(source);
        triggerCount += compiled.triggerCount;
        await database.exec(compiled.sql);
      }
      const versions = await database.query<{ version: number }>(
        "SELECT version FROM schema_migrations ORDER BY version",
      );
      const tables = await database.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema='public'",
      );
      expect(versions.rows.map((row) => row.version)).toEqual(
        migrationFiles.map((file) => Number(file.slice(0, 4))),
      );
      expect(tables.rows.length).toBeGreaterThan(140);
      const photoTables = [
        "menu_image_searches",
        "menu_image_history",
        "menu_image_cache",
        "menu_image_provider_usage",
        "menu_image_provider_settings",
        "menu_image_library",
      ];
      const photoRls = await database.query<{ relname: string; relrowsecurity: boolean }>(
        "SELECT relname,relrowsecurity FROM pg_class WHERE relname=ANY($1::text[])",
        [photoTables],
      );
      expect(photoRls.rows).toHaveLength(6);
      expect(photoRls.rows.every((row) => row.relrowsecurity)).toBe(true);
      const byteCounter = await database.query<{ data_type: string }>(
        "SELECT data_type FROM information_schema.columns WHERE table_name='menu_image_provider_usage' AND column_name='request_count'",
      );
      expect(byteCounter.rows[0]?.data_type).toBe("bigint");
      const defaults = await database.query<{ provider: string; enabled: number }>(
        "SELECT provider,enabled FROM menu_image_provider_settings ORDER BY priority",
      );
      expect(defaults.rows).toEqual([
        { provider: "openverse", enabled: 1 },
        { provider: "commons", enabled: 1 },
        { provider: "pexels", enabled: 0 },
        { provider: "unsplash", enabled: 0 },
        { provider: "ai", enabled: 0 },
      ]);
      await database.exec(`
        INSERT INTO menu_image_cache VALUES ('business-a','probe','[]','2099-01-01'),('business-b','probe','[]','2099-01-01');
        CREATE ROLE photo_data_api_probe NOSUPERUSER NOBYPASSRLS;
        GRANT SELECT,INSERT ON menu_image_searches,menu_image_history,menu_image_cache,menu_image_provider_usage,menu_image_provider_settings,menu_image_library TO photo_data_api_probe;
        SET ROLE photo_data_api_probe;
      `);
      try {
        for (const table of photoTables) {
          const result = await database.query(`SELECT * FROM ${table}`);
          expect(result.rows).toHaveLength(0);
        }
        await expect(
          database.exec(
            "INSERT INTO menu_image_cache VALUES ('business-a','forged','[]','2099-01-01')",
          ),
        ).rejects.toThrow(/row-level security/i);
        await expect(
          database.exec(
            "INSERT INTO menu_image_provider_settings VALUES ('openverse',1,1,CURRENT_TIMESTAMP)",
          ),
        ).rejects.toThrow(/row-level security/i);
      } finally {
        await database.exec("RESET ROLE");
      }
      expect(triggerCount).toBeGreaterThan(120);
      const triggers = await database.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM information_schema.triggers WHERE trigger_schema='public'",
      );
      expect(triggers.rows[0]?.count).toBeGreaterThan(120);
      await database.exec(
        `INSERT INTO tenants
          (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at)
         VALUES ('trigger-tenant','trigger-tenant','Trigger Ltd','Trigger','KES','Africa/Nairobi','en-KE',1,'{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
         INSERT INTO realtime_events
          (tenant_id,id,branch_id,topic,entity_type,entity_id,event_type,correlation_id,payload_json,created_at,expires_at)
         VALUES ('trigger-tenant','event-1',NULL,'orders','ORDER','order-1','UPDATED','correlation-1','{}',CURRENT_TIMESTAMP,NULL);`,
      );
      await expect(
        database.exec(
          "UPDATE realtime_events SET topic='payments' WHERE tenant_id='trigger-tenant' AND id='event-1'",
        ),
      ).rejects.toThrow(/append-only/i);
    } finally {
      await database.close();
    }
  }, 120_000);
});
