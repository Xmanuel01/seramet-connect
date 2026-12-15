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
      expect(triggerCount).toBeGreaterThan(120);
      const triggers = await database.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM information_schema.triggers WHERE trigger_schema='public'",
      );
      expect(triggers.rows[0]?.count).toBeGreaterThan(120);
      // Where the Worker's role exists, every prelude run grants it both JSON helpers, so a
      // recreated function can never leave CRM queries with "permission denied".
      await database.exec("CREATE ROLE seramet_runtime");
      await database.exec("REVOKE EXECUTE ON FUNCTION json_each(TEXT) FROM PUBLIC");
      await database.exec(postgresCompatibilityPrelude);
      const granted = await database.query<{ each: boolean; extract: boolean }>(
        `SELECT has_function_privilege('seramet_runtime','json_each(text)','EXECUTE') AS each,
                has_function_privilege('seramet_runtime','json_extract(text,text)','EXECUTE') AS extract`,
      );
      expect(granted.rows[0]).toEqual({ each: true, extract: true });
      // Migration 0040: foreign keys ranked by production load are indexed.
      const foreignKeyIndexes = await database.query<{ indexname: string }>(
        "SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname LIKE 'idx_%_fk'",
      );
      expect(foreignKeyIndexes.rows.map((row) => row.indexname)).toEqual(
        expect.arrayContaining([
          "idx_worker_jobs_tenant_branch_fk",
          "idx_journal_lines_tenant_account_fk",
          "idx_role_permissions_permission_code_fk",
        ]),
      );
      expect(foreignKeyIndexes.rows.length).toBeGreaterThanOrEqual(21);
      // Each 0040 index covers exactly the table and columns, in order, that the migration declares.
      const declared = Array.from(
        readFileSync(
          resolve(process.cwd(), "migrations", "0040_foreign_key_lookup_indexes.sql"),
          "utf8",
        ).matchAll(/CREATE INDEX IF NOT EXISTS (\w+)\s+ON (\w+)\(([^)]+)\)/g),
      );
      expect(declared).toHaveLength(21);
      const definitions = await database.query<{ indexname: string; indexdef: string }>(
        "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public'",
      );
      const byName = new Map(definitions.rows.map((row) => [row.indexname, row.indexdef]));
      for (const [, name, table, columns] of declared) {
        const normalized = columns
          .split(",")
          .map((column) => column.trim())
          .join(", ");
        expect(byName.get(name)).toBe(
          `CREATE INDEX ${name} ON public.${table} USING btree (${normalized})`,
        );
      }
      // The schema-qualified compatibility functions still behave like SQLite's.
      const compatibility = await database.query<{ extracted: string; members: number }>(
        `SELECT json_extract('{"a":{"b":"c"}}', '$.a.b') AS extracted,
                (SELECT COUNT(*)::int FROM json_each('["x","y"]')) AS members`,
      );
      expect(compatibility.rows[0]).toEqual({ extracted: "c", members: 2 });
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
