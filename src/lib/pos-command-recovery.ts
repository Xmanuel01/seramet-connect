// The browser retains only a command identity, payload digest, revision and generated line IDs.
// No payment details, customer contacts, credentials or complete transaction payloads are stored.
export const recoverablePosActions = new Set([
  "upsertOrderDraft",
  "upsertAndSendKitchen",
  "requestBillWithDraft",
]);

export type PendingPosCommand = {
  key: string;
  action: string;
  digest: string;
  revision: number;
  lineIds: string[];
  /**
   * Where the first attempt went: the cloud or the branch hub. A command whose outcome is
   * unconfirmed is only ever retried, and checked, where it was first sent
   * (docs/hybrid/phase-3/FRONTEND_ROUTING.md). Absent on markers written before the hub existed,
   * which were all sent to the cloud.
   */
  target?: "CLOUD" | "LOCAL";
};

const prefix = "seramet.pos.pending-command.v1:";
const storageKey = (scope: string) => prefix + encodeURIComponent(scope);

export function readPendingPosCommand(scope: string): PendingPosCommand | null {
  if (typeof window === "undefined") return null;
  const raw = window.sessionStorage.getItem(storageKey(scope));
  if (!raw) return null;
  const pending = JSON.parse(raw) as PendingPosCommand;
  if (
    !pending ||
    !/^command:[a-f0-9-]{36}$/i.test(pending.key) ||
    !recoverablePosActions.has(pending.action) ||
    !/^[a-f0-9]{64}$/.test(pending.digest) ||
    !Number.isSafeInteger(pending.revision) ||
    pending.revision < 0 ||
    !Array.isArray(pending.lineIds) ||
    pending.lineIds.length > 500 ||
    !pending.lineIds.every((id) => typeof id === "string" && id.length <= 256) ||
    (pending.target !== undefined && pending.target !== "CLOUD" && pending.target !== "LOCAL")
  )
    throw new Error(
      "An unresolved POS command needs manager review before this till can send another order.",
    );
  return pending;
}

export function clearPendingPosCommand(scope: string, key: string) {
  const pending = readPendingPosCommand(scope);
  if (pending?.key === key) window.sessionStorage.removeItem(storageKey(scope));
}

export function updatePendingPosCommandRevision(scope: string, key: string, revision: number) {
  const pending = readPendingPosCommand(scope);
  if (!pending || pending.key !== key)
    throw new Error("The previous order recovery reference changed.");
  window.sessionStorage.setItem(storageKey(scope), JSON.stringify({ ...pending, revision }));
}

/** Records where the command is about to be sent, before the first send. */
export function setPendingPosCommandTarget(scope: string, key: string, target: "CLOUD" | "LOCAL") {
  const pending = readPendingPosCommand(scope);
  if (!pending || pending.key !== key)
    throw new Error("The previous order recovery reference changed.");
  if (pending.target === target) return pending;
  if (pending.target)
    throw new Error("The previous order was sent elsewhere. Check it there before retrying.");
  const next = { ...pending, target };
  window.sessionStorage.setItem(storageKey(scope), JSON.stringify(next));
  return next;
}

/** Where an unconfirmed command must be retried and checked. */
export const pendingCommandTarget = (pending: PendingPosCommand) => pending.target ?? "CLOUD";

type DraftPayload = { draft?: { lines?: { id: string; productId?: string; sentAt?: string }[] } };

async function digest(action: string, payload: unknown) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify({ action, payload })),
  );
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function preparePosCommand(
  scope: string,
  action: string,
  payload: unknown,
  revision: number,
): Promise<{ pending: PendingPosCommand; payload: DraftPayload; resumed: boolean }> {
  const original = readPendingPosCommand(scope);
  const copy = structuredClone(payload) as DraftPayload;
  const lines = copy.draft?.lines ?? [];
  if (original) {
    if (original.action !== action || original.lineIds.length !== lines.length)
      throw new Error(
        "A previous order may already be saved. Check its status before starting another operation.",
      );
    // New line IDs are generated when the cashier builds the cart again. Restore only the
    // unsent generated IDs; the full payload digest must still be exactly the original.
    lines.forEach((line, index) => {
      const oldId = original.lineIds[index]!;
      if (
        !line.sentAt &&
        line.productId &&
        line.id.startsWith(line.productId + "-") &&
        oldId.startsWith(line.productId + "-")
      )
        line.id = oldId;
    });
    if ((await digest(action, copy)) !== original.digest)
      throw new Error(
        "The previous order has an unconfirmed outcome and this cart has changed. Check its status before retrying.",
      );
    return { pending: original, payload: copy, resumed: true };
  }
  const commandDigest = await digest(action, copy);
  // Hashing yields to other callers. Check again before claiming this tab’s command slot.
  if (readPendingPosCommand(scope)) return preparePosCommand(scope, action, payload, revision);
  const pending: PendingPosCommand = {
    key: `command:${crypto.randomUUID()}`,
    action,
    digest: commandDigest,
    revision,
    lineIds: lines.map((line) => line.id),
  };
  // If the recovery marker cannot be retained, do not send an untraceable sale.
  try {
    window.sessionStorage.setItem(storageKey(scope), JSON.stringify(pending));
  } catch {
    throw new Error(
      "This browser cannot retain the order recovery reference. Use a supported till before sending.",
    );
  }
  return { pending, payload: copy, resumed: false };
}

// Commands other than the order drafts above carry no recovery marker, so each send used a new
// idempotency key. When a send to the branch hub gets no answer, the hub may still have recorded
// it (a payment, a refund, a drawer movement); a retry with a new key would record it twice. The
// key of such a send is kept for a while, under a digest of the action and payload only, and an
// identical retry reuses it, so the hub records the command at most once.
const unconfirmedPrefix = "seramet.pos.unconfirmed-hub-command.v1:";
export const UNCONFIRMED_HUB_COMMAND_TTL_MS = 30 * 60_000;

type UnconfirmedHubCommand = { key: string; at: number };

async function unconfirmedStorageKey(scope: string, action: string, payload: unknown) {
  return `${unconfirmedPrefix}${encodeURIComponent(scope)}:${await digest(action, payload)}`;
}

/** The key of an identical earlier send whose outcome was never confirmed, if still recent. */
export async function unconfirmedHubCommandKey(
  scope: string,
  action: string,
  payload: unknown,
  now = Date.now(),
): Promise<string | null> {
  if (typeof window === "undefined") return null;
  const storage = await unconfirmedStorageKey(scope, action, payload);
  try {
    const raw = window.sessionStorage.getItem(storage);
    if (!raw) return null;
    const entry = JSON.parse(raw) as UnconfirmedHubCommand;
    if (
      !entry ||
      typeof entry.key !== "string" ||
      !/^command:[a-f0-9-]{36}$/i.test(entry.key) ||
      !Number.isFinite(entry.at) ||
      now - entry.at > UNCONFIRMED_HUB_COMMAND_TTL_MS
    ) {
      window.sessionStorage.removeItem(storage);
      return null;
    }
    return entry.key;
  } catch {
    return null;
  }
}

export async function rememberUnconfirmedHubCommand(
  scope: string,
  action: string,
  payload: unknown,
  key: string,
  now = Date.now(),
) {
  if (typeof window === "undefined") return;
  const storage = await unconfirmedStorageKey(scope, action, payload);
  try {
    window.sessionStorage.setItem(storage, JSON.stringify({ key, at: now }));
  } catch {
    /* Without storage the retry falls back to a new key, as before. */
  }
}

export async function forgetUnconfirmedHubCommand(scope: string, action: string, payload: unknown) {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(await unconfirmedStorageKey(scope, action, payload));
  } catch {
    /* Nothing to forget. */
  }
}
