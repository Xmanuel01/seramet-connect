export type D1ResultMeta = {
  changes?: number;
  duration?: number;
  last_row_id?: number;
  rows_read?: number;
  rows_written?: number;
};

export type D1Result<T = unknown> = {
  success?: boolean;
  results?: T[];
  meta?: D1ResultMeta;
};

export type D1PreparedStatement = {
  bind: (...values: unknown[]) => D1PreparedStatement;
  first: <T = unknown>(column?: string) => Promise<T | null>;
  all: <T = unknown>() => Promise<D1Result<T>>;
  run: <T = unknown>() => Promise<D1Result<T>>;
  /**
   * One statement on its own, without the SERIALIZABLE BEGIN/COMMIT that run() adds on
   * PostgreSQL. Each BEGIN and COMMIT is a Hyperdrive query too, so this costs one query
   * instead of three. Only for single writes to tables with no balance-checking triggers
   * (job bookkeeping, rate-limit counters); everything else keeps run(). See runStandalone.
   */
  runStandalone?: <T = unknown>() => Promise<D1Result<T>>;
};

export type D1Database = {
  readonly provider?: "d1" | "sqlite" | "postgres";
  prepare: (query: string) => D1PreparedStatement;
  batch: <T = unknown>(statements: D1PreparedStatement[]) => Promise<D1Result<T>[]>;
  exec?: (query: string) => Promise<D1Result>;
  /** Run related reads and writes on one rollback-capable database transaction. */
  transaction?: <T>(operation: (database: D1Database) => Promise<T>) => Promise<T>;
};

/**
 * Runs one write as a single statement where the database supports it (one Hyperdrive query
 * instead of three), and as an ordinary run() elsewhere. Use it only for a lone write whose
 * table has no balance-checking triggers: PostgreSQL still runs the statement atomically.
 */
export function runStandalone<T = unknown>(statement: D1PreparedStatement) {
  return statement.runStandalone ? statement.runStandalone<T>() : statement.run<T>();
}

export async function assertDatabaseAvailable(db: D1Database) {
  const result = await db.prepare("SELECT 1 AS ok").first<{ ok: number }>();
  if (result?.ok !== 1) throw new Error("Authoritative database health check failed");
}
