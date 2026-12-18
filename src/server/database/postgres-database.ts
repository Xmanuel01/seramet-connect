import { Pool, types as postgresTypes, type QueryResultRow } from "pg";
import type { D1Database, D1PreparedStatement, D1Result } from "@/server/database/d1";
import { DatabaseSerializationError } from "@/server/errors";

export type HyperdriveBinding = {
  connectionString: string;
};

type QueryExecutor = {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<{
    rows: T[];
    rowCount: number | null;
    fields?: Array<{ name: string; dataTypeID: number }>;
  }>;
};

// PostgreSQL returns NUMERIC as text, and SUM() over a BIGINT column is NUMERIC. The domain
// code is written for numbers (as SQLite and D1 return them): a summed total arriving as "125000"
// failed integer checks and broke pages once a restaurant had real sales. A value becomes a
// number only when the number is exactly the value: whole values (also written "125000.00")
// within the safe integer range, and fractions short enough to survive the conversion. A whole
// value outside the safe range is refused, like BIGINT; a longer fraction stays text.
const NUMERIC_TYPE_ID = 1700;

export function numericRows<T>(result: {
  rows: T[];
  fields?: Array<{ name: string; dataTypeID: number }>;
}): T[] {
  const columns = (result.fields ?? [])
    .filter((field) => field.dataTypeID === NUMERIC_TYPE_ID)
    .map((field) => field.name);
  if (!columns.length) return result.rows;
  for (const row of result.rows as Array<Record<string, unknown>>) {
    for (const column of columns) {
      const value = row[column];
      if (typeof value !== "string") continue;
      const whole = /^-?\d+(\.0+)?$/.test(value);
      const parsed = Number(value);
      if (whole) {
        if (!Number.isSafeInteger(parsed))
          throw new Error("PostgreSQL integer exceeds Seramet safe range");
      } else if (!/^-?\d+\.\d+$/.test(value) || value.replace(/[-.]/g, "").length > 15) {
        // Exponent forms, NaN and fractions too long to convert exactly are left as they came.
        continue;
      }
      row[column] = parsed;
    }
  }
  return result.rows;
}

// The database refuses a new connection when the runtime role or the server is at its
// connection limit. That happens before any statement runs, so waiting briefly and asking again
// is safe for reads and writes alike; without it the request failed and the page showed
// "Try again" during a short burst.
const capacityCodes = new Set(["53300", "53400", "57P03"]);
const capacityMessage = /too many connections|remaining connection slots|too many clients/i;
const capacityRetryDelaysMs = [50, 150, 400];

export function isConnectionCapacityError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && capacityCodes.has(code)) return true;
  const message = error instanceof Error ? error.message : "";
  return capacityMessage.test(message);
}

export async function retryConnectionCapacity<T>(
  attempt: () => Promise<T>,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await attempt();
    } catch (error) {
      const delay = capacityRetryDelaysMs[retry];
      if (delay === undefined || !isConnectionCapacityError(error)) throw error;
      await wait(delay + Math.floor(Math.random() * delay));
    }
  }
}

/**
 * Compatibility adapter used while domain repositories retain the small D1-style statement
 * contract. SQL is executed by PostgreSQL through Hyperdrive; browser code never receives the
 * connection string.
 */
export class PostgresD1Database implements D1Database {
  readonly provider = "postgres" as const;

  constructor(
    private readonly pool: Pool,
    // Names the database behind this per-request pool, so read-only caches can outlive one
    // request; connections themselves are never shared between requests.
    readonly cacheIdentity?: string,
  ) {}

  static fromHyperdrive(binding: HyperdriveBinding) {
    if (!binding.connectionString?.startsWith("postgres")) {
      throw new Error("Hyperdrive PostgreSQL connection string is missing or invalid");
    }
    postgresTypes.setTypeParser(20, (value) => {
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed))
        throw new Error("PostgreSQL integer exceeds Seramet safe range");
      return parsed;
    });
    return new PostgresD1Database(
      new Pool({
        connectionString: binding.connectionString,
        max: 5,
        connectionTimeoutMillis: 10_000,
        idleTimeoutMillis: 30_000,
        allowExitOnIdle: true,
      }),
      databaseIdentity(binding.connectionString),
    );
  }

  prepare(query: string): D1PreparedStatement {
    return new PostgresPreparedStatement(this.pool, normalizePostgresSql(query), [], this);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const client = await retryConnectionCapacity(() => this.pool.connect());
    try {
      // Match D1's serialized writers: aggregate balance guards must not both
      // commit after reading the same stock, points or stored-value balance.
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      const results: D1Result<T>[] = [];
      for (const statement of statements) {
        if (!(statement instanceof PostgresPreparedStatement)) {
          throw new Error("PostgreSQL batch received a statement from another database adapter");
        }
        results.push(await statement.runWith<T>(client));
      }
      await client.query("COMMIT");
      return results;
    } catch (error) {
      await client.query("ROLLBACK");
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error.code === "40001" || error.code === "40P01")
      ) {
        throw new DatabaseSerializationError();
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async transaction<T>(operation: (database: D1Database) => Promise<T>): Promise<T> {
    const client = await retryConnectionCapacity(() => this.pool.connect());
    try {
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      const scoped: D1Database = {
        provider: "postgres",
        prepare: (query) =>
          new PostgresPreparedStatement(client, normalizePostgresSql(query), [], scoped),
        batch: async <R = unknown>(statements: D1PreparedStatement[]) => {
          const results: D1Result<R>[] = [];
          for (const statement of statements) {
            if (!(statement instanceof PostgresPreparedStatement))
              throw new Error("Invalid PostgreSQL transaction statement");
            results.push(await statement.runWith<R>(client));
          }
          return results;
        },
      };
      const result = await operation(scoped);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error.code === "40001" || error.code === "40P01")
      ) {
        throw new DatabaseSerializationError();
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async exec(query: string): Promise<D1Result> {
    const result = await retryConnectionCapacity(() =>
      this.pool.query(normalizePostgresSql(query)),
    );
    return { success: true, meta: { changes: result.rowCount ?? 0 } };
  }

  async close() {
    await this.pool.end();
  }
}

class PostgresPreparedStatement implements D1PreparedStatement {
  constructor(
    private readonly executor: QueryExecutor,
    private readonly query: string,
    private readonly values: unknown[],
    private readonly database: Pick<D1Database, "batch">,
  ) {}

  bind(...values: unknown[]) {
    return new PostgresPreparedStatement(this.executor, this.query, values, this.database);
  }

  async first<T = unknown>(column?: string): Promise<T | null> {
    const result = await retryConnectionCapacity(() =>
      this.executor.query(this.query, this.values),
    );
    const row = numericRows(result)[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return (column ? (row[column] ?? null) : row) as T | null;
  }

  async all<T = unknown>(): Promise<D1Result<T>> {
    const result = await retryConnectionCapacity(() =>
      this.executor.query(this.query, this.values),
    );
    return {
      success: true,
      results: numericRows(result) as T[],
      meta: { rows_read: result.rows.length },
    };
  }

  async run<T = unknown>(): Promise<D1Result<T>> {
    // Single writes and their balance-checking triggers must participate in the
    // same serialization contract as batches, including expiry and reversals.
    return (await this.database.batch<T>([this]))[0]!;
  }

  async runStandalone<T = unknown>(): Promise<D1Result<T>> {
    // One autocommitted statement: one Hyperdrive query instead of BEGIN + statement + COMMIT.
    // Callers use it only for tables without balance-checking triggers (see d1.ts).
    return retryConnectionCapacity(() => this.runWith<T>(this.executor));
  }

  async runWith<T = unknown>(executor: QueryExecutor): Promise<D1Result<T>> {
    const result = await executor.query(this.query, this.values);
    return {
      success: true,
      results: numericRows(result) as T[],
      meta: { changes: result.rowCount ?? 0, rows_written: result.rowCount ?? 0 },
    };
  }
}

export function normalizePostgresSql(sql: string) {
  const normalized = sql
    .replace(/^\s*PRAGMA\s+foreign_keys\s*=\s*ON\s*;?/gim, "")
    .replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, "INSERT INTO")
    .replace(
      /datetime\(([^,]+),\s*'\+'\s*\|\|\s*([^|]+)\|\|\s*' minutes'\)/gi,
      "to_char((($1)::timestamptz + (($2)::text || ' minutes')::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .replace(
      /datetime\(\s*'now'\s*,\s*'([+-])\s*(\d+)\s+(minutes?|hours?|days?)'\s*\)/gi,
      (_match, sign: string, amount: string, unit: string) =>
        `to_char((CURRENT_TIMESTAMP ${sign} INTERVAL '${amount} ${unit}') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    )
    .replace(
      /datetime\(\s*'now'\s*\)/gi,
      "to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    );
  const withConflictHandling = /INSERT\s+OR\s+IGNORE/i.test(sql)
    ? `${normalized.trim().replace(/;$/, "")} ON CONFLICT DO NOTHING`
    : normalized;
  return replaceQuestionMarkParameters(withConflictHandling);
}

/** Rewrites D1 `?` placeholders without touching quoted SQL text. */
export function replaceQuestionMarkParameters(sql: string) {
  let output = "";
  let parameter = 0;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index]!;
    if (quote) {
      output += character;
      if (character === quote) {
        if (sql[index + 1] === quote) {
          output += sql[index + 1];
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      output += character;
      continue;
    }
    if (character === "?") {
      parameter += 1;
      const placeholder = "$" + parameter;
      const following = sql.slice(index + 1);
      output += /^\s+IS\s+NULL\b/i.test(following) ? `CAST(${placeholder} AS text)` : placeholder;
      continue;
    }
    output += character;
  }
  return output;
}

/** Host, port, user and database of a connection string, never its password. */
function databaseIdentity(connectionString: string) {
  const url = new URL(connectionString);
  return `postgres://${decodeURIComponent(url.username)}@${url.host}${url.pathname}`;
}
