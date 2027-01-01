import {
  IntegrationError,
  normalizeIntegrationError,
} from "@/integrations/runtime/integration-errors";
import type { IntegrationOutbox } from "@/integrations/runtime/models";

/** A customer is waiting and the delivery app cancels unanswered orders: always sent first. */
export const URGENT_OUTBOX_EVENTS = [
  "ORDER_ACCEPTED",
  "ORDER_REJECTED",
  "ORDER_CANCELLED",
  "ORDER_READY",
  "ORDER_READY_TIME",
  "STORE_STATUS",
] as const;

/** One message per dish, so there can be hundreds of these at a time. */
const DISH_EVENTS = ["ITEM_AVAILABILITY", "ITEM_PRICE"];
export const isDishUpdate = (eventType: string) => DISH_EVENTS.includes(eventType);

const DEFAULT_PAUSE_MS = 60_000;
const MIN_PAUSE_MS = 5_000;
const MAX_PAUSE_MS = 15 * 60_000;
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;

/**
 * When a menu write that the provider asked us to slow down should be tried again. Undefined
 * means the normal attempts apply: another kind of error, or a write that has waited a day.
 */
export function slowDownUntil(
  record: Pick<IntegrationOutbox, "createdAt">,
  error: unknown,
  now = Date.now(),
) {
  const { code, retryAfterMs } = normalizeIntegrationError(error);
  if (code !== "RATE_LIMITED" && code !== "CIRCUIT_OPEN") return undefined;
  if (now - Date.parse(record.createdAt) > GIVE_UP_AFTER_MS) return undefined;
  const wait = Math.min(MAX_PAUSE_MS, Math.max(MIN_PAUSE_MS, retryAfterMs ?? DEFAULT_PAUSE_MS));
  return new Date(now + wait).toISOString();
}

/** An order decision is retried in place, after a pause long enough for a rate limit to clear. */
export function spacedRateLimit(error: unknown) {
  const { code, message, retryAfterMs } = normalizeIntegrationError(error);
  if (code !== "RATE_LIMITED") return undefined;
  const wait = Math.min(30_000, retryAfterMs ?? MIN_PAUSE_MS);
  return new IntegrationError(message, code, true, 429, wait);
}
