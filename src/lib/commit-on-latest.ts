import type { ServerActor } from "@/lib/seramet-auth";
import { TransactionConflictError, type TransactionRepository } from "@/lib/seramet-repository";
import type { TransactionState } from "@/lib/transaction-engine";

const MAX_ATTEMPTS = 12;

export function isRevisionConflict(error: unknown) {
  return (
    error instanceof TransactionConflictError ||
    (error as { code?: string } | null)?.code === "CONFLICT"
  );
}

/**
 * Applies a server change to the newest records and saves it only if they are still the newest.
 * saveState replaces a restaurant's records with the ones given, so saving a copy read earlier
 * would undo whatever a till saved meanwhile. On a clash the records are read again and `change`
 * runs again on them: it must work only from the state it is given and call nothing outside.
 * Returning no state saves nothing.
 */
export async function commitOnLatest<T>(
  transactions: TransactionRepository,
  tenantId: string,
  change: (state: TransactionState) => { state?: TransactionState; value: T },
  actor: ServerActor,
  reason: string,
): Promise<T> {
  if (transactions.authoritative && !transactions.loadStateWithRevision)
    throw new Error("A server change needs the revision its records were read at");
  for (let attempt = 1; ; attempt += 1) {
    const loaded = transactions.loadStateWithRevision
      ? await transactions.loadStateWithRevision(tenantId)
      : { state: await transactions.loadState(tenantId), revision: undefined };
    const { state, value } = change(loaded.state);
    if (!state) return value;
    try {
      await transactions.saveState(
        state,
        actor,
        reason,
        loaded.revision === undefined ? undefined : { expectedRevision: loaded.revision },
      );
      return value;
    } catch (error) {
      if (!isRevisionConflict(error) || attempt >= MAX_ATTEMPTS) throw error;
      // A short, growing, uneven pause, so writers that clash don't clash again.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 25 * attempt));
    }
  }
}
