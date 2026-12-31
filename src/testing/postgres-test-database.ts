import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { PostgresD1Database } from "@/server/database/postgres-database";
import {
  compileSqliteMigrationForPostgres,
  postgresCompatibilityPrelude,
} from "@/server/database/postgres-migration-compiler";
import { migrationFiles } from "@/server/database/sqlite-test-adapter";

let template: Promise<PGlite> | undefined;
async function migratedPostgres() {
  const postgres = new PGlite();
  await postgres.exec(postgresCompatibilityPrelude);
  for (const file of migrationFiles)
    await postgres.exec(
      compileSqliteMigrationForPostgres(
        readFileSync(resolve(process.cwd(), "migrations", file), "utf8"),
      ).sql,
    );
  return postgres;
}

/**
 * Test-only: the compiled PostgreSQL schema behind the production adapter. The embedded database
 * has one connection, so a checked-out client holds it until release, as a pool of one would.
 */
export async function createPostgresTestDatabase() {
  // Applying every migration takes seconds, so a test file does it once and copies the result.
  template ??= migratedPostgres();
  const postgres = (await (await template).clone()) as PGlite;
  const run = async (sql: string, values?: unknown[]) => {
    const result = await postgres.query(sql, values);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };
  let turn: Promise<void> = Promise.resolve();
  const take = async () => {
    const before = turn;
    let release!: () => void;
    turn = new Promise((done) => (release = done));
    await before;
    return release;
  };
  const db = new PostgresD1Database({
    query: async (sql: string, values?: unknown[]) => {
      const release = await take();
      try {
        return await run(sql, values);
      } finally {
        release();
      }
    },
    connect: async () => ({ query: run, release: await take() }),
  } as unknown as Pool);
  return { db, close: () => postgres.close() };
}
