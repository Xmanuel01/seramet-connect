import { commandTargetIds } from "@/lib/command-rebase";
import { transactionRecordIdNamespace, type TransactionState } from "@/lib/transaction-engine";
import type { RecordKeys } from "@/lib/transaction-state-changes";
import { normalizedCode } from "@/payments/mpesa-matching";

/**
 * Which of a restaurant's records an everyday till command has to work on.
 *
 * Every command reads the restaurant's whole history. Running the business rules, comparing and
 * hashing over all of it made each command slower with every order ever taken
 * (TD-445-COMMAND-TIME-GROWS). For the commands named here the rules look only at:
 *
 * - the records the command names, and the orders, bills, payments and tickets linked to them;
 * - any record carrying a payment reference or delivery-app order number the command gives, in
 *   any case, so a code used years ago is still caught;
 * - open orders, bills and payment requests, every drawer, stock, recipes and payment setup;
 * - day closes from around the dates involved;
 * - the highest number in each sequence, so the next record gets the number it always would.
 *
 * Everything else is left exactly as stored. `D1AuthoritativeTransactionRepository` runs the
 * command on all records instead whenever this selection fails for any reason, and new records are
 * inserted strictly, so a number wrongly thought to be free fails the commit and never overwrites.
 * `src/test/verify-command-records.ts` makes every test compare both ways.
 *
 * Before adding a command: its rules must not count, sum or search closed records.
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
  "setProductionStationStatus",
  "recallProductionStation",
  "markOrderServed",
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
const ALWAYS = new Set([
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

/** Finished statuses; a status not named here counts as open. */
const FINISHED: Record<string, ReadonlySet<string>> = {
  "state:orders": new Set(["PAID", "CANCELLED", "REFUNDED"]),
  "state:bills": new Set(["PAID", "VOID", "MERGED", "SPLIT"]),
  "state:paymentIntents": new Set(["SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED"]),
  "payments:intents": new Set(["CONFIRMED", "FAILED", "CANCELLED", "EXPIRED", "REFUNDED"]),
};

/** Records whose links are followed, in both directions. */
const LINKED = new Set([
  "state:orders",
  "state:bills",
  "state:paymentIntents",
  "state:marketplaceReceivables",
  "payments:intents",
  "payments:transactions",
  "payments:custodyObligations",
]);

const REFERENCE_KEY = /reference$|^externalOrderId$/i;
const DAY_MS = 24 * 60 * 60 * 1_000;

const quoted = (value: string) => JSON.stringify(value);

/** Finds a reference as a whole value, ignoring case, spaces and punctuation around its letters. */
function referencePattern(reference: string) {
  const code = normalizedCode(reference);
  if (!code) return new RegExp(quoted(reference).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  return new RegExp(`"[^A-Za-z0-9"]*${[...code].join('[^A-Za-z0-9"]*')}[^A-Za-z0-9"]*"`, "i");
}

function referencesIn(value: unknown, depth = 0, found = new Set<string>()) {
  if (depth > 6 || value === null || typeof value !== "object") return found;
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === "string" && REFERENCE_KEY.test(key)) {
      if (field.trim()) found.add(normalizedCode(field) || field.trim());
    } else referencesIn(field, depth + 1, found);
  }
  return found;
}

/** Splits the stored records into those the command works on and those it leaves alone. */
export function selectCommandRecords<T extends StoredRecord>(
  rows: readonly T[],
  payload: unknown,
  now = Date.now(),
): { selected: T[]; untouched: T[] } {
  const selected = new Set<T>();
  const nameable = new Map<string, T[]>();
  const remember = (row: T) => {
    const known = nameable.get(row.entity_id);
    if (known) known.push(row);
    else nameable.set(row.entity_id, [row]);
  };

  const highest = new Map<string, { sequence: number; row: T }>();
  const namespace = transactionRecordIdNamespace();
  const keepHighest = (key: string, sequence: number, row: T) => {
    if (sequence > (highest.get(key)?.sequence ?? -1)) highest.set(key, { sequence, row });
  };

  for (const row of rows) {
    if (ALWAYS.has(row.entity_type)) selected.add(row);
    const finished = FINISHED[row.entity_type];
    if (finished && !finished.has(row.status ?? "")) selected.add(row);
    if (LINKED.has(row.entity_type) || row.entity_type === "state:kitchenPrintObligations")
      remember(row);

    // Both numbering rules: the highest trailing number in the collection, and the highest for
    // each prefix (ORD-00012, or ORD-<installation>-00012 on a branch hub).
    const digits = /(\d+)$/.exec(row.entity_id)?.[1];
    if (!digits) continue;
    keepHighest(row.entity_type, Number(digits), row);
    const prefix = row.entity_id.slice(0, -digits.length);
    if (
      /^(?:(?=[A-Z0-9]*[A-Z])[A-Z0-9]+-)+$/.test(prefix) ||
      (namespace && prefix.endsWith(`-${namespace}-`))
    )
      keepHighest(`${row.entity_type} ${prefix}`, Number(digits), row);
  }
  for (const { row } of highest.values()) selected.add(row);

  // Follow the links of what the command names. Only these are followed, not every open record.
  const reached = new Set<T>();
  let frontier: T[] = [...commandTargetIds(payload)].flatMap((id) => nameable.get(id) ?? []);
  let references = referencesIn(payload);
  const askedIds = new Set<string>();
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
    const codes = [...references]
      .filter((reference) => !askedReferences.has(reference))
      .map(referencePattern);
    references.forEach((reference) => askedReferences.add(reference));
    if (mentions.length || codes.length)
      for (const row of rows) {
        if (reached.has(row)) continue;
        if (
          mentions.some((mention) => row.payload_json.includes(mention)) ||
          (codes.length &&
            LINKED.has(row.entity_type) &&
            codes.some((code) => code.test(row.payload_json)))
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
  };

  function parentsOf(row: T) {
    return [...commandTargetIds(JSON.parse(row.payload_json))].flatMap((id) =>
      (nameable.get(id) ?? []).filter((parent) => LINKED.has(parent.entity_type)),
    );
  }
}

/** Set only by tests: told what both ways of running a command changed, and of each rerun. */
export const commandRecordsCheck: {
  fellBack?: (action: string, error: unknown) => void;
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
} = {};
