import { RateLimitError } from "@/integrations/runtime/integration-errors";
import type { ExternalResourceMapping } from "@/integrations/runtime/models";

/** Waits between resends: 15 minutes, doubling to 6 hours, for about two days in all. */
const FIRST_WAIT_MS = 15 * 60_000;
const LONGEST_WAIT_MS = 6 * 60 * 60_000;
const MAX_RESENDS = 12;
/** A few per store each minute, so a long list never floods the app again. */
export const RESENDS_PER_STORE_PER_RUN = 10;

const FIELD = { availability: "availabilityResend", price: "priceResend" } as const;
export type DishResendKind = keyof typeof FIELD;

/** `at` is set only while a resend is waiting; without it the change is on its way or given up. */
type DishResend = { version: string; count: number; at?: string };

const read = (mapping: ExternalResourceMapping, kind: DishResendKind, version: string) => {
  const saved = mapping.metadata[FIELD[kind]] as DishResend | undefined;
  return saved?.version === version ? saved : undefined;
};

/** After a failed change: when to send it again, or nothing more when the app refused it. */
export function afterFailedDish(
  mapping: ExternalResourceMapping,
  kind: DishResendKind,
  version: string,
  temporary: boolean,
  now = Date.now(),
) {
  const count = read(mapping, kind, version)?.count ?? 0;
  const wait = Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** count);
  const next: DishResend = {
    version,
    count,
    ...(temporary && count < MAX_RESENDS ? { at: new Date(now + wait).toISOString() } : {}),
  };
  return { [FIELD[kind]]: next };
}

/** Whether a change that failed is due to be sent again, is already on its way, or must wait. */
export function dishResendState(
  mapping: ExternalResourceMapping,
  kind: DishResendKind,
  version: string,
  now: number,
): "DUE" | "ON_ITS_WAY" | "WAIT" {
  const saved = read(mapping, kind, version);
  if (saved?.at) return Date.parse(saved.at) <= now ? "DUE" : "WAIT";
  if (mapping.syncStatus !== "FAILED") return "ON_ITS_WAY";
  // Failed before resends were kept: only the app's own "slow down" is known to be temporary.
  return !saved && version && mapping.lastError === new RateLimitError().message ? "DUE" : "WAIT";
}

export function startDishResend(
  mapping: ExternalResourceMapping,
  kind: DishResendKind,
  version: string,
  at: Date,
): ExternalResourceMapping {
  const count = (read(mapping, kind, version)?.count ?? 0) + 1;
  return {
    ...mapping,
    syncStatus: "PENDING",
    updatedAt: at.toISOString(),
    metadata: { ...mapping.metadata, [FIELD[kind]]: { version, count } satisfies DishResend },
  };
}

/** Each resend is its own queue entry; the same one is never queued twice. */
export function dishResendSuffix(
  mapping: ExternalResourceMapping,
  kind: DishResendKind,
  version: string,
) {
  const count = read(mapping, kind, version)?.count;
  return count ? `:resend-${count}` : "";
}

export const withoutDishResend = (kind: DishResendKind) => ({ [FIELD[kind]]: undefined });
