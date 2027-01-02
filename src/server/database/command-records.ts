import { commandTargetIds } from "@/lib/command-rebase";
import { transactionRecordIdNamespace, type TransactionState } from "@/lib/transaction-engine";
import type { RecordKeys } from "@/lib/transaction-state-changes";
import { normalizedCode } from "@/payments/mpesa-matching";

/**
 * Which of a restaurant's records an everyday till command has to work on.
 *
 * Reading a restaurant's whole history, and running the business rules, comparing and hashing over
 * all of it, made each command slower with every order ever taken
 * (TD-445-COMMAND-TIME-GROWS). For the commands named here the rules look only at:
 *
 * - the records the command names, and the orders, bills, payments and tickets linked to them;
 * - any record carrying a payment reference or delivery-app order number the command gives, in
 *   any case, so a code used years ago is still caught;
 * - open payment requests, every drawer, stock, recipes and payment setup;
 * - day closes from around the dates involved;
 * - the highest number in each sequence, so the next record gets the number it always would.
 *
 * Everything else is left exactly as stored, and for a till's command not even read
 * (`command-record-query.ts`). `D1AuthoritativeTransactionRepository` runs the
 * command on all records instead whenever this selection fails for any reason, and new records are
 * inserted strictly, so a number wrongly thought to be free fails the commit and never overwrites.
 * `src/test/verify-command-records.ts` makes every test compare both ways.
 *
 * Before adding a command: its rules must not count, sum or search orders, bills or closed records.
 * `recordCashPayment` stays out because it numbers its reference by counting all payments.
 */
const SELECTIVE_COMMANDS = new Set([
  "holdOrder",
  "createOrder",
  "updateOrderDraft",
  "upsertOrderDraft",
  "upsertAndSendKitchen",
  "amendKitchenOrder",
  "sendToKitchen",
  "releaseHeldOrder",
  "claimKitchenPrintObligation",
  "claimKitchenPrintObligations",
  "settleKitchenPrintObligation",
  "releaseUnsentKitchenPrint",
  "setProductionStationStatus",
  "recallProductionStation",
  "markOrderServed",
  "markOrderReady",
  "createOpenBill",
  "requestBillWithDraft",
  "prepareInvoiceForPayment",
  "applyConfiguredPayment",
  "settleInvoice",
]);

export const isSelectiveCommand = (action: string) => SELECTIVE_COMMANDS.has(action);

type StoredRecord = {
  entity_type: string;
  entity_id: string;
  business_date: string | null;
  status: string | null;
  payload_json: string;
  created_at: string;
};

/** Read whole: small, or looked through by the rules without being named. */
export const ALWAYS: ReadonlySet<string> = new Set([
  "state:root",
  "state:inventory",
  "state:recipes",
  "state:employees",
  "state:cashDrawers",
  "payments:accounts",
  "payments:closingPolicies",
  "payments:reconciliationRules",
  "payments:storedValueAccounts",
  "payments:customerAccounts",
  "payments:drawerSessions",
]);

/**
 * Payment requests in one of these statuses are finished; one not named here counts as open and is
 * always read. Open orders and bills are not: the rules only ever look up the one they are given,
 * and delivery-app orders stay open until the app pays, so they would pile up.
 */
export const FINISHED: Record<string, ReadonlySet<string>> = {
  "state:paymentIntents": new Set(["SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED"]),
  "payments:intents": new Set(["CONFIRMED", "FAILED", "CANCELLED", "EXPIRED", "REFUNDED"]),
};

/** Records whose links are followed, in both directions. */
export const LINKED: ReadonlySet<string> = new Set([
  "state:orders",
  "state:bills",
  "state:paymentIntents",
  "state:marketplaceReceivables",
  "payments:intents",
  "payments:transactions",
  "payments:custodyObligations",
]);

/** Records a command can name. */
export const NAMEABLE: ReadonlySet<string> = new Set([...LINKED, "state:kitchenPrintObligations"]);

const REFERENCE_KEY = /reference$|^externalOrderId$/i;
export const DAY_MS = 24 * 60 * 60 * 1_000;

const quoted = (value: string) => JSON.stringify(value);

/** The payment codes and app order numbers the rules look for among old records. */
export const CODE_FIELDS = [
  { entityType: "payments:transactions", path: ["providerTransactionId"] },
  { entityType: "payments:transactions", path: ["customerReference"] },
  { entityType: "state:orders", path: ["externalSource", "externalOrderId"] },
] as const;

/** A code as it is compared: without case, spaces and punctuation, or as given if only those. */
const comparable = (reference: string) =>
  normalizedCode(reference) || reference.trim().toLowerCase();

function codesOf(entityType: string, payloadJson: string): string[] {
  const fields = CODE_FIELDS.filter((field) => field.entityType === entityType);
  if (!fields.length) return [];
  const record = JSON.parse(payloadJson) as unknown;
  return fields.flatMap(({ path }) => {
    const value = path.reduce<unknown>(
      (owner, key) => (owner as Record<string, unknown> | undefined)?.[key],
      record,
    );
    return typeof value === "string" && value.trim() ? [value] : [];
  });
}

const carriesCode = (row: StoredRecord, codes: ReadonlySet<string>) =>
  codesOf(row.entity_type, row.payload_json).some((value) => codes.has(comparable(value)));

/** What the database takes out of a stored code before comparing it (`codeColumn`). */
export const SEPARATORS = " -/._#:+*(),&@!=";

/**
 * Whether the database cannot find this record by its code, because the code has other characters
 * in it (BANK?123). Each commit notes such records, and a command then always reads them.
 */
export const hasUnusualCode = (entityType: string, payloadJson: string) =>
  codesOf(entityType, payloadJson).some((value) => {
    const code = normalizedCode(value);
    const stored = [...value]
      .filter((character) => !SEPARATORS.includes(character))
      .join("")
      .toUpperCase();
    return code !== "" && code !== stored;
  });

/** What each commit notes for the next command, beside the revision it made. */
export type CommandNotes = {
  /** The records with the last number used, by kind. */
  lastNumbers: Record<string, string[]>;
  /** Records the database cannot find by their code, by kind. */
  unusualCodes: Record<string, string[]>;
};

export function unusualCodes(
  records: Iterable<{ entity_type: string; entity_id: string; payload_json: string }>,
  known: Readonly<Record<string, readonly string[]>> = {},
): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  for (const [entityType, ids] of Object.entries(known)) found[entityType] = [...ids];
  for (const { entity_type: entityType, entity_id: entityId, payload_json: payload } of records) {
    if (!hasUnusualCode(entityType, payload)) continue;
    const ids = (found[entityType] ??= []);
    if (!ids.includes(entityId)) ids.push(entityId);
  }
  return found;
}

export function referencesIn(value: unknown, depth = 0, found = new Set<string>()) {
  if (depth > 6 || value === null || typeof value !== "object") return found;
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === "string" && REFERENCE_KEY.test(key)) {
      if (field.trim()) found.add(comparable(field));
    } else referencesIn(field, depth + 1, found);
  }
  return found;
}

/**
 * The records with the last number used, which the next record's number follows. Both numbering
 * rules: the highest trailing number in the collection, and the highest for each prefix
 * (ORD-00012, or ORD-<installation>-00012 on a branch hub).
 */
export function lastNumbers(
  records: Iterable<{ entity_type: string; entity_id: string }>,
): Record<string, string[]> {
  const highest = new Map<string, { sequence: number; entityType: string; entityId: string }>();
  const namespace = transactionRecordIdNamespace();
  const keep = (key: string, sequence: number, entityType: string, entityId: string) => {
    const known = highest.get(key);
    // On a tie the later id, so the choice does not depend on the order records were read in.
    if (
      !known ||
      sequence > known.sequence ||
      (sequence === known.sequence && entityId > known.entityId)
    )
      highest.set(key, { sequence, entityType, entityId });
  };
  for (const { entity_type: entityType, entity_id: entityId } of records) {
    const digits = /(\d+)$/.exec(entityId)?.[1];
    if (!digits) continue;
    keep(entityType, Number(digits), entityType, entityId);
    const prefix = entityId.slice(0, -digits.length);
    if (
      /^(?:(?=[A-Z0-9]*[A-Z])[A-Z0-9]+-)+$/.test(prefix) ||
      (namespace && prefix.endsWith(`-${namespace}-`))
    )
      keep(`${entityType} ${prefix}`, Number(digits), entityType, entityId);
  }
  const numbers: Record<string, string[]> = {};
  for (const { entityType, entityId } of highest.values()) {
    const ids = (numbers[entityType] ??= []);
    if (!ids.includes(entityId)) ids.push(entityId);
  }
  return numbers;
}

/** Ids that never name a linked record; leaving them out saves asking the database for them. */
const NOT_LINKS =
  /^id$|^(tenant|branch|station|menuItem|product|variant|modifier|item|user|device|employee|account|connection|providerConnection|paymentMethod|provider|table|line|amendment|externalOrder)Ids?$/i;

/** The ids in a stored record that can name an order, bill, payment or the like. */
function linkIds(record: unknown): Set<string> {
  return commandTargetIds(record, (key) => !NOT_LINKS.test(key));
}

/** Splits the stored records into those the command works on and those it leaves alone. */
export function selectCommandRecords<T extends StoredRecord>(
  rows: readonly T[],
  payload: unknown,
  now = Date.now(),
): {
  selected: T[];
  untouched: T[];
  /** What was followed from the command, so a partial read can tell whether it held enough. */
  followed: { rows: T[]; ids: Set<string>; references: Set<string> };
} {
  const selected = new Set<T>();
  const nameable = new Map<string, T[]>();
  const remember = (row: T) => {
    const known = nameable.get(row.entity_id);
    if (known) known.push(row);
    else nameable.set(row.entity_id, [row]);
  };

  for (const row of rows) {
    if (ALWAYS.has(row.entity_type)) selected.add(row);
    const finished = FINISHED[row.entity_type];
    if (finished && !finished.has(row.status ?? "")) selected.add(row);
    if (NAMEABLE.has(row.entity_type)) remember(row);
  }
  const numbers = lastNumbers(rows);
  for (const row of rows) if (numbers[row.entity_type]?.includes(row.entity_id)) selected.add(row);

  // Follow the links of what the command names. Only these are followed, not every open record.
  const reached = new Set<T>();
  let frontier: T[] = [...commandTargetIds(payload)].flatMap((id) => nameable.get(id) ?? []);
  let references = referencesIn(payload);
  const askedIds = new Set<string>();
  const namedIds = new Set(commandTargetIds(payload));
  const askedReferences = new Set<string>();
  while (frontier.length || references.size) {
    const ids = new Set<string>();
    const nextReferences = new Set<string>();
    const reach: T[] = [];
    for (const row of frontier) {
      if (reached.has(row)) continue;
      reached.add(row);
      selected.add(row);
      if (row.entity_type === "state:kitchenPrintObligations") {
        reach.push(...parentsOf(row));
        continue;
      }
      if (!LINKED.has(row.entity_type)) continue;
      if (!askedIds.has(row.entity_id)) ids.add(row.entity_id);
      askedIds.add(row.entity_id);
      reach.push(...parentsOf(row));
      if (row.entity_type === "state:orders")
        for (const reference of referencesIn(
          (JSON.parse(row.payload_json) as { externalSource?: unknown }).externalSource,
        ))
          nextReferences.add(reference);
    }
    const mentions = [...ids].map(quoted);
    const codes = new Set([...references].filter((reference) => !askedReferences.has(reference)));
    references.forEach((reference) => askedReferences.add(reference));
    if (mentions.length || codes.size)
      for (const row of rows) {
        if (reached.has(row)) continue;
        if (
          mentions.some((mention) => row.payload_json.includes(mention)) ||
          (codes.size && carriesCode(row, codes))
        )
          reach.push(row);
      }
    frontier = reach.filter((row) => !reached.has(row));
    references = new Set(
      [...nextReferences].filter((reference) => !askedReferences.has(reference)),
    );
  }

  // Loading the state converts a payment that has no ledger entry, and works out what is left of
  // a ledger entry from its allocations. Both must come with the record that needs them.
  const ledger = rows.filter(
    (row) =>
      row.entity_type === "payments:transactions" || row.entity_type === "payments:allocations",
  );
  for (const [needs, brings] of [
    ["state:payments", ["payments:transactions", "payments:allocations"]],
    ["payments:transactions", ["payments:allocations"]],
  ] as const) {
    const mentions = [...selected]
      .filter((row) => row.entity_type === needs)
      .map((row) => quoted(row.entity_id));
    if (mentions.length)
      for (const row of ledger)
        if (
          !selected.has(row) &&
          (brings as readonly string[]).includes(row.entity_type) &&
          mentions.some((mention) => row.payload_json.includes(mention))
        )
          selected.add(row);
  }

  // A closed day refuses changes to its orders, so its close must be among the records.
  const earliest = [...reached].reduce((time, row) => {
    const created = Date.parse(row.created_at);
    return Number.isFinite(created) ? Math.min(time, created) : time;
  }, now);
  const from = new Date(earliest - 3 * DAY_MS).toISOString().slice(0, 10);
  const dates = new Set([...reached].map((row) => row.business_date));
  for (const row of rows)
    if (
      row.entity_type === "payments:dayCloses" &&
      (row.status !== "CLOSED" ||
        !row.business_date ||
        row.business_date >= from ||
        dates.has(row.business_date))
    )
      selected.add(row);

  return {
    selected: rows.filter((row) => selected.has(row)),
    untouched: rows.filter((row) => !selected.has(row)),
    followed: { rows: [...reached], ids: namedIds, references: askedReferences },
  };

  function parentsOf(row: T) {
    const ids = linkIds(JSON.parse(row.payload_json));
    ids.forEach((id) => namedIds.add(id));
    return [...ids].flatMap((id) =>
      (nameable.get(id) ?? []).filter((parent) => LINKED.has(parent.entity_type)),
    );
  }
}

/** Set only by tests: told what both ways of running a command changed, and of each rerun. */
export const commandRecordsCheck: {
  fellBack?: (action: string, error: unknown) => void;
  /** The records picked from a partial read, and from all records. */
  verifyRead?: (input: { action: string; read: string[]; expected: string[] }) => void;
  verify?: (input: {
    action: string;
    selective: string[];
    complete: string[];
    /** The state handed back, and what it would have been, record by record in order. */
    returned: string[];
    expected: string[];
  }) => void;
  /** The whole state before and after a commit, and the changes a screen would be sent. */
  verifyChanges?: (input: {
    action: string;
    before: TransactionState;
    after: TransactionState;
    changes: { keys: RecordKeys; state: TransactionState };
    since: number;
  }) => Promise<void>;
  /** The open records a till screen loads long after the commit, and the whole state. */
  verifyOpenRecords?: (input: {
    action: string;
    open: TransactionState | undefined;
    whole: TransactionState;
  }) => Promise<void>;
} = {};
