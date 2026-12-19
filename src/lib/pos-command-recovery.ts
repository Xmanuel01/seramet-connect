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
    !pending.lineIds.every((id) => typeof id === "string" && id.length <= 256)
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
