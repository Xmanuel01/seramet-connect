import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runStandalone, type D1Database } from "@/server/database/d1";
import { PostgresD1Database } from "@/server/database/postgres-database";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { DatabaseRateLimiter } from "@/server/rate-limit";

// Every statement sent through Hyperdrive counts toward the daily query allowance, BEGIN and
// COMMIT included.
function countingPostgres() {
  const sent: string[] = [];
  const query = async (sql: string) => {
    sent.push(sql.trim().split(/\s+/)[0]!.toUpperCase());
    return { rows: [{ count: 1 }], rowCount: 1 };
  };
  const db = new PostgresD1Database({
    query,
    connect: async () => ({ query, release() {} }),
  } as unknown as Pool);
  return { db, sent };
}

describe("standalone writes", () => {
  it("sends one statement on PostgreSQL where run() sends three", async () => {
    const { db, sent } = countingPostgres();
    await db.prepare("UPDATE worker_jobs SET status = ? WHERE id = ?").bind("SUCCEEDED", "a").run();
    expect(sent).toEqual(["BEGIN", "UPDATE", "COMMIT"]);
    sent.length = 0;
    const result = await runStandalone(
      db.prepare("UPDATE worker_jobs SET status = ? WHERE id = ?").bind("SUCCEEDED", "a"),
    );
    expect(sent).toEqual(["UPDATE"]);
    expect(result.meta?.changes).toBe(1);
  });

  it("falls back to run() where a database has no standalone statement", async () => {
    let runs = 0;
    const statement = {
      bind: () => statement,
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => {
        runs += 1;
        return { meta: { changes: 1 } };
      },
    };
    expect((await runStandalone(statement)).meta?.changes).toBe(1);
    expect(runs).toBe(1);
  });
});

describe("rate limits", () => {
  let db: SqliteD1TestDatabase;
  beforeEach(() => {
    db = createMigratedTestDatabase();
  });
  afterEach(() => db.close());

  it("counts each request and refuses past the limit", async () => {
    const limiter = new DatabaseRateLimiter(db);
    const policy = { bucket: "test-bucket", limit: 2, windowSeconds: 60 };
    expect((await limiter.consume("guest:1", policy)).remaining).toBe(1);
    expect((await limiter.consume("guest:1", policy)).remaining).toBe(0);
    await expect(limiter.consume("guest:1", policy)).rejects.toThrow(/Rate limit exceeded/);
    // Another caller has its own count.
    expect((await limiter.consume("guest:2", policy)).remaining).toBe(1);
  });

  it("checks a limit with a single PostgreSQL statement", async () => {
    const { db: postgres, sent } = countingPostgres();
    await new DatabaseRateLimiter(postgres as D1Database).consume("guest:1", {
      bucket: "test-bucket",
      limit: 5,
      windowSeconds: 60,
    });
    expect(sent).toEqual(["INSERT"]);
  });
});
