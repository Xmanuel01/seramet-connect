import {
  ALWAYS,
  CODE_FIELDS,
  FINISHED,
  NAMEABLE,
  SEPARATORS,
} from "@/server/database/command-records";

/**
 * Reads from the database only the records `selectCommandRecords` could pick for an everyday
 * command, so closed history stays there (TD-445-COMMAND-TIME-GROWS).
 *
 * It rests on one rule: a record that names an order, bill or payment was written no earlier than
 * that order, bill or payment. So everything linked to them was written `since` the oldest one.
 * The repository checks the result and widens it, or reads everything, when that is not enough.
 */
export type CommandRecordQuery = {
  tenantId: string;
  /** Records named by the command or by a record it reaches. */
  ids: readonly string[];
  /** Exact quoted record identifiers whose incoming links must be read. */
  links: readonly string[];
  /** Payment codes and app order numbers, capital letters and digits only. */
  codes: readonly string[];
  /** Earliest possible incoming link; undefined when no linked record has been found. */
  since: string | undefined;
  /** Closed days from this date on. */
  closesFrom: string;
  closeDates: readonly string[];
  /** The records with the last number used, as the last commit left them. */
  lastNumbers: Readonly<Record<string, readonly string[]>>;
  /** Records whose code the database cannot compare (`hasUnusualCode`). */
  unusualCodes: Readonly<Record<string, readonly string[]>>;
};

const LEDGER = ["state:payments", "payments:transactions"];

const list = (values: Iterable<string>) => [...values].map((value) => `'${value}'`).join(", ");
const marks = (values: readonly unknown[]) => values.map(() => "?").join(", ");

/**
 * A stored code as `normalizedCode` compares it. The optional indexes repeat this and the conditions
 * below word for word (`migrations/optional`), which is what lets the database use them;
 * `command-record-query.test.ts` holds them together.
 */
export const codeColumn = (path: readonly string[]) =>
  `upper(${[...SEPARATORS].reduce(
    (sql, character) => `replace(${sql}, '${character}', '')`,
    `json_extract(payload_json, '$.${path.join(".")}')`,
  )})`;

/** Payment requests still waiting for an answer. */
export const OPEN = `(${Object.entries(FINISHED)
  .map(
    ([entityType, statuses]) =>
      `(entity_type = '${entityType}' AND (status IS NULL OR status NOT IN (${list(statuses)})))`,
  )
  .join(" OR ")})`;

/** The state's rows, without idempotency records, provider events and the like. */
export const STATE = "(entity_type LIKE 'state:%' OR entity_type LIKE 'payments:%')";

export function commandRecordQuery(query: CommandRecordQuery, columns: string) {
  const parts: string[] = [];
  const binds: unknown[] = [];
  const add = (where: string, ...values: unknown[]) => {
    parts.push(
      `SELECT entity_type, entity_id FROM authoritative_records WHERE tenant_id = ? AND ${where}`,
    );
    binds.push(query.tenantId, ...values);
  };

  add(`entity_type IN (${list(ALWAYS)})`);
  add(OPEN);
  add(
    `entity_type = 'payments:dayCloses' AND (status IS NULL OR status <> 'CLOSED'
       OR business_date IS NULL OR business_date >= ?${
         query.closeDates.length ? ` OR business_date IN (${marks(query.closeDates)})` : ""
       })`,
    query.closesFrom,
    ...query.closeDates,
  );
  if (query.ids.length)
    add(`entity_type IN (${list(NAMEABLE)}) AND entity_id IN (${marks(query.ids)})`, ...query.ids);
  // LIKE is only a candidate filter: the selector checks exact JSON string mentions.
  // Escape SQL wildcard characters, including the escape character itself.
  if (query.since && query.links.length)
    add(
      `${STATE} AND updated_at >= ? AND (${query.links
        .map(() => "payload_json LIKE ? ESCAPE '!'")
        .join(" OR ")})`,
      query.since,
      ...query.links.map((id) => `%${JSON.stringify(id).replace(/[!%_]/g, "!$&")}%`),
    );
  if (query.codes.length)
    for (const { entityType, path } of CODE_FIELDS)
      add(
        `entity_type = '${entityType}' AND ${codeColumn(path)} IN (${marks(query.codes)})`,
        ...query.codes,
      );
  if (query.codes.length)
    for (const [entityType, ids] of Object.entries(query.unusualCodes))
      if (ids.length) add(`entity_type = ? AND entity_id IN (${marks(ids)})`, entityType, ...ids);
  for (const [entityType, ids] of Object.entries(query.lastNumbers))
    if (ids.length) add(`entity_type = ? AND entity_id IN (${marks(ids)})`, entityType, ...ids);

  // Joining '' to a kind keeps the database from reading every allocation instead of recent ones.
  // The last payment and ledger entry come with what belongs to them (see `selectCommandRecords`).
  const ledger = LEDGER.flatMap((type) => query.lastNumbers[type] ?? []);
  const ledgerRows = ledger.length
    ? `ledger AS MATERIALIZED (
      SELECT entity_id, created_at FROM authoritative_records
      WHERE tenant_id = ? AND entity_type IN (${list(LEDGER)}) AND entity_id IN (${marks(ledger)})
    ),
    entries AS MATERIALIZED (
      SELECT DISTINCT r.entity_type, r.entity_id FROM authoritative_records r
      JOIN ledger l ON r.payload_json LIKE '%"' || l.entity_id || '"%'
      WHERE r.tenant_id = ? AND r.entity_type IN ('payments:transactions', 'payments:allocations')
        AND (r.entity_type LIKE 'state:%' OR r.entity_type LIKE 'payments:%')
        AND r.updated_at >= (SELECT substr(MIN(created_at), 1, 10) FROM ledger)
    ),
    entry_allocations AS MATERIALIZED (
      SELECT DISTINCT r.entity_type, r.entity_id FROM authoritative_records r
      JOIN entries e ON e.entity_type = 'payments:transactions'
        AND r.payload_json LIKE '%"' || e.entity_id || '"%'
      WHERE r.tenant_id = ? AND r.entity_type || '' = 'payments:allocations'
        AND (r.entity_type LIKE 'state:%' OR r.entity_type LIKE 'payments:%')
        AND r.updated_at >= (SELECT substr(MIN(created_at), 1, 10) FROM ledger)
    ),
    `
    : "";

  return {
    sql: `WITH ${ledgerRows}wanted AS MATERIALIZED (
      SELECT DISTINCT entity_type, entity_id FROM (
        ${parts.join("\n        UNION ALL ")}${
          ledger.length
            ? `
        UNION ALL SELECT entity_type, entity_id FROM entries
        UNION ALL SELECT entity_type, entity_id FROM entry_allocations`
            : ""
        }
      ) found
    )
    SELECT ${columns
      .split(",")
      .map((column) => `r.${column.trim()} AS ${column.trim()}`)
      .join(", ")}
    FROM wanted w
    CROSS JOIN authoritative_records r
    WHERE r.tenant_id = ? AND r.entity_type = w.entity_type AND r.entity_id = w.entity_id`,
    binds: [
      ...(ledger.length ? [query.tenantId, ...ledger, query.tenantId, query.tenantId] : []),
      ...binds,
      query.tenantId,
    ],
  };
}
