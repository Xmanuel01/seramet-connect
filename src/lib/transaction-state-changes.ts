import type { TransactionState } from "@/lib/transaction-engine";

/**
 * What changed in the transaction state since a revision a screen already holds, so a restaurant's
 * whole history is not sent after every action (TD-445-COMMAND-TIME-GROWS).
 *
 * The server only describes changes on top of the exact copy the screen names; the screen applies
 * them to that same copy, never to what it happens to show. Anything else gets the full state.
 */

/** Sent by a screen: `<revision>:<view>` of the copy it holds, or `none`. */
export const HOLDS_HEADER = "x-seramet-holds";

/** Record ids by stored entity type: `state:orders`, `payments:allocations`. */
export type RecordKeys = Record<string, string[]>;

export type TransactionStateChanges = {
  since: number;
  /** New and changed records, whole, by entity type. */
  records: Record<string, Array<{ id: string }>>;
  /** Records deleted, or no longer visible to this person. */
  removed: RecordKeys;
};

/** A copy of the state exactly as the server gave it. */
export type HeldState = { state: TransactionState; revision: number; view: string };

type Collections = Record<string, Array<{ id: string }> | undefined>;

function collectionOf(state: TransactionState, entityType: string) {
  const [group, key] = entityType.split(":") as [string, string];
  const owner = (group === "payments" ? state.paymentOperations : state) as Collections | undefined;
  return owner?.[key] ?? [];
}

/** `visible` is the state after the changes as this person sees it; it may hold only `keys`. */
export function describeChanges(
  visible: TransactionState,
  keys: RecordKeys,
  since: number,
): TransactionStateChanges {
  const records: TransactionStateChanges["records"] = {};
  const removed: RecordKeys = {};
  for (const [entityType, ids] of Object.entries(keys)) {
    const wanted = new Set(ids);
    const found = collectionOf(visible, entityType).filter((record) => wanted.has(record.id));
    if (found.length) records[entityType] = found;
    found.forEach((record) => wanted.delete(record.id));
    if (wanted.size) removed[entityType] = [...wanted];
  }
  return { since, records, removed };
}

/** The held copy with the changes applied. Collections without changes keep their identity. */
export function applyChanges(
  held: TransactionState,
  changes: TransactionStateChanges,
): TransactionState {
  const next = { ...held } as TransactionState;
  if (held.paymentOperations) next.paymentOperations = { ...held.paymentOperations };
  for (const entityType of new Set([
    ...Object.keys(changes.records),
    ...Object.keys(changes.removed),
  ])) {
    const [group, key] = entityType.split(":") as [string, string];
    const owner = (group === "payments" ? next.paymentOperations : next) as Collections | undefined;
    if (!owner) continue;
    const incoming = new Map((changes.records[entityType] ?? []).map((row) => [row.id, row]));
    const removed = new Set(changes.removed[entityType] ?? []);
    const kept: Array<{ id: string }> = [];
    let altered = false;
    for (const record of owner[key] ?? []) {
      if (removed.has(record.id)) {
        altered = true;
        continue;
      }
      const replacement = incoming.get(record.id);
      if (replacement) {
        incoming.delete(record.id);
        altered = true;
      }
      kept.push(replacement ?? record);
    }
    // New records come first, as the engine adds them.
    if (altered || incoming.size) owner[key] = [...incoming.values(), ...kept];
  }
  return next;
}

/** Reads the header; anything malformed means the screen holds nothing usable. */
export function parseHolds(header: string | null): { revision: number; view: string } | undefined {
  const match = /^(\d{1,15}):([a-f0-9]{8,64})$/.exec(header ?? "");
  return match ? { revision: Number(match[1]), view: match[2]! } : undefined;
}

export const holdsHeader = (held: HeldState | null | undefined) =>
  held ? `${held.revision}:${held.view}` : "none";

/** The state an answer stands for: sent whole, or as changes to the copy named in the request. */
export function stateFromAnswer(
  answer: { state?: TransactionState; changes?: TransactionStateChanges } | undefined,
  held: HeldState | null | undefined,
): TransactionState | undefined {
  if (answer?.state) return answer.state;
  if (!answer?.changes || !held || answer.changes.since !== held.revision) return undefined;
  return applyChanges(held.state, answer.changes);
}
