import { readFileSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { D1Database, D1PreparedStatement, D1Result } from "@/server/database/d1";
import { migrationFiles } from "@/server/database/sqlite-test-adapter";
import { CURRENT_SCHEMA_VERSION } from "@/server/database/schema-version";
import { LOCAL_SCHEMA_VERSION, localMigrations } from "@/local-runtime/local-schema";

/**
 * The embedded database (docs/hybrid/phase-3/LOCAL_DATABASE.md).
 *
 * SQLite through Node's built-in `node:sqlite` (no native add-on to ship or rebuild), opened
 * with write-ahead logging and `synchronous=FULL`: a commit is acknowledged only after its WAL
 * frames are synced, so an acknowledged sale survives a crash or power loss. The adapter
 * implements the same D1 interface the cloud repositories use, so the authoritative
 * transaction repository runs here unchanged. Statements are prepared once and cached.
 */
export class LocalSqliteDatabase implements D1Database {
  readonly provider = "sqlite" as const;
  readonly sqlite: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();
  private depth = 0;

  constructor(
    readonly path: string,
    private readonly options: { busyTimeoutMs: number; statementCacheSize: number },
  ) {
    this.sqlite = new DatabaseSync(path, { timeout: options.busyTimeoutMs });
    for (const pragma of [
      "PRAGMA journal_mode = WAL",
      // FULL: every committed transaction is synced before it is acknowledged.
      "PRAGMA synchronous = FULL",
      "PRAGMA foreign_keys = ON",
      `PRAGMA busy_timeout = ${options.busyTimeoutMs}`,
      // Bounded WAL: checkpoint at about 4 MB and truncate the file afterwards.
      "PRAGMA wal_autocheckpoint = 1000",
      "PRAGMA journal_size_limit = 16777216",
      "PRAGMA temp_store = MEMORY",
      // About 8 MB of page cache: enough for one branch's working set, bounded for small PCs.
      "PRAGMA cache_size = -8000",
      "PRAGMA trusted_schema = OFF",
    ])
      this.sqlite.exec(pragma);
  }

  statement(query: string) {
    let prepared = this.cache.get(query);
    if (prepared) {
      // Keep recently used statements at the end of the map (LRU order).
      this.cache.delete(query);
      this.cache.set(query, prepared);
      return prepared;
    }
    prepared = this.sqlite.prepare(query);
    this.cache.set(query, prepared);
    if (this.cache.size > this.options.statementCacheSize) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    return prepared;
  }

  prepare(query: string): D1PreparedStatement {
    return new LocalStatement(this, query, []);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    return this.inTransaction(async () => {
      const results: D1Result<T>[] = [];
      for (const statement of statements) results.push(await statement.run<T>());
      return results;
    });
  }

  async transaction<T>(operation: (database: D1Database) => Promise<T>): Promise<T> {
    return this.inTransaction(() => operation(this));
  }

  /** BEGIN IMMEDIATE takes the write lock up front; nested calls join the outer transaction. */
  private async inTransaction<T>(operation: () => Promise<T>): Promise<T> {
    if (this.depth > 0) return operation();
    this.sqlite.exec("BEGIN IMMEDIATE");
    this.depth += 1;
    try {
      const result = await operation();
      this.depth -= 1;
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      this.depth -= 1;
      if (this.sqlite.isTransaction) this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  async exec(query: string) {
    this.sqlite.exec(query);
    return { success: true };
  }

  /** Synchronous helpers for runtime infrastructure tables. */
  get<T>(query: string, ...values: unknown[]) {
    return this.statement(query).get(...(values as SQLInputValue[])) as T | undefined;
  }

  all<T>(query: string, ...values: unknown[]) {
    return this.statement(query).all(...(values as SQLInputValue[])) as T[];
  }

  run(query: string, ...values: unknown[]) {
    return this.statement(query).run(...(values as SQLInputValue[]));
  }

  /** A synchronous transaction for infrastructure writes (no awaits inside). */
  write<T>(operation: () => T): T {
    if (this.depth > 0) return operation();
    this.sqlite.exec("BEGIN IMMEDIATE");
    this.depth += 1;
    try {
      const result = operation();
      this.depth -= 1;
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      this.depth -= 1;
      if (this.sqlite.isTransaction) this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    this.cache.clear();
    try {
      this.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Closing still releases the file; the WAL is replayed at the next open.
    }
    this.sqlite.close();
  }
}

class LocalStatement implements D1PreparedStatement {
  constructor(
    private readonly database: LocalSqliteDatabase,
    private readonly query: string,
    private readonly values: SQLInputValue[],
  ) {}

  bind(...values: unknown[]) {
    return new LocalStatement(this.database, this.query, values as SQLInputValue[]);
  }

  async first<T = unknown>(column?: string): Promise<T | null> {
    const row = this.database.statement(this.query).get(...this.values) as
      Record<string, unknown> | undefined;
    if (!row) return null;
    if (column) return (row[column] ?? null) as T | null;
    return row as T;
  }

  async all<T = unknown>() {
    const rows = this.database.statement(this.query).all(...this.values) as T[];
    return { success: true, results: rows, meta: { rows_read: rows.length } };
  }

  async run<T = unknown>() {
    const result = this.database.statement(this.query).run(...this.values);
    return {
      success: true,
      results: [] as T[],
      meta: {
        changes: Number(result.changes),
        last_row_id: Number(result.lastInsertRowid),
        rows_written: Number(result.changes),
      },
    };
  }
}

export class SchemaCompatibilityError extends Error {}

export type MigrationReport = {
  cloudSchemaVersion: number;
  localSchemaVersion: number;
  appliedCloud: number[];
  appliedLocal: number[];
};

function readVersion(database: LocalSqliteDatabase, table: string) {
  try {
    return Number(
      database.get<{ version: number }>(`SELECT COALESCE(MAX(version),0) AS version FROM ${table}`)
        ?.version ?? 0,
    );
  } catch {
    return 0;
  }
}

/**
 * Applies the repository's cloud schema (SQLite dialect, the same files the cloud tests and
 * local development use) and then the local infrastructure schema. Each migration is one
 * transaction. A database newer than this runtime is refused rather than opened.
 */
export function migrateLocalDatabase(
  database: LocalSqliteDatabase,
  migrationsDirectory: string,
): MigrationReport {
  const cloudVersion = readVersion(database, "schema_migrations");
  if (cloudVersion > CURRENT_SCHEMA_VERSION)
    throw new SchemaCompatibilityError(
      `The local database schema ${cloudVersion} is newer than this runtime (${CURRENT_SCHEMA_VERSION})`,
    );
  const appliedCloud: number[] = [];
  for (const file of migrationFiles) {
    const version = Number(file.slice(0, 4));
    if (version <= cloudVersion) continue;
    const sql = readFileSync(join(migrationsDirectory, file), "utf8");
    database.write(() => database.sqlite.exec(sql));
    appliedCloud.push(version);
  }
  database.sqlite.exec(
    "CREATE TABLE IF NOT EXISTS local_schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
  );
  const localVersion = readVersion(database, "local_schema_migrations");
  if (localVersion > LOCAL_SCHEMA_VERSION)
    throw new SchemaCompatibilityError(
      `The local infrastructure schema ${localVersion} is newer than this runtime (${LOCAL_SCHEMA_VERSION})`,
    );
  const appliedLocal: number[] = [];
  for (const migration of localMigrations) {
    if (migration.version <= localVersion) continue;
    database.write(() => {
      database.sqlite.exec(migration.sql);
      database.run(
        "INSERT INTO local_schema_migrations (version,name,applied_at) VALUES (?,?,?)",
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
    });
    appliedLocal.push(migration.version);
  }
  const finalCloud = readVersion(database, "schema_migrations");
  if (finalCloud !== CURRENT_SCHEMA_VERSION)
    throw new SchemaCompatibilityError(
      `Expected cloud schema ${CURRENT_SCHEMA_VERSION} after migration, found ${finalCloud}`,
    );
  return {
    cloudSchemaVersion: finalCloud,
    localSchemaVersion: readVersion(database, "local_schema_migrations"),
    appliedCloud,
    appliedLocal,
  };
}

/** `quick_check` at start-up (seconds on a large file is avoided); `integrity_check` on demand. */
export function checkDatabaseIntegrity(database: LocalSqliteDatabase, full = false) {
  const rows = database.all<Record<string, string>>(
    full ? "PRAGMA integrity_check(20)" : "PRAGMA quick_check(20)",
  );
  const messages = rows.map((row) => String(Object.values(row)[0]));
  const foreignKeys = database.all<Record<string, unknown>>("PRAGMA foreign_key_check").length;
  // Referential gaps are reported, not fatal: the bootstrap copies one branch's slice of the
  // cloud, where a row may reference another branch's record (docs: LOCAL_DATABASE.md).
  return {
    ok: messages.length === 1 && messages[0] === "ok",
    messages,
    foreignKeyViolations: foreignKeys,
  };
}

export function freeDiskBytes(path: string) {
  try {
    const stats = statfsSync(dirname(path));
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

export function openLocalDatabase(input: {
  path: string;
  migrationsDirectory: string;
  busyTimeoutMs: number;
  statementCacheSize: number;
}) {
  const database = new LocalSqliteDatabase(input.path, {
    busyTimeoutMs: input.busyTimeoutMs,
    statementCacheSize: input.statementCacheSize,
  });
  try {
    const integrity = checkDatabaseIntegrity(database);
    if (!integrity.ok) throw new DatabaseCorruptionError(integrity.messages);
    const migrations = migrateLocalDatabase(database, input.migrationsDirectory);
    return { database, migrations, integrity };
  } catch (error) {
    database.sqlite.close();
    throw error;
  }
}

export class DatabaseCorruptionError extends Error {
  constructor(readonly messages: string[]) {
    super(`The local database failed its integrity check: ${messages.slice(0, 3).join("; ")}`);
  }
}
