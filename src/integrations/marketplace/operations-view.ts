import type { TransactionState } from "@/lib/transaction-engine";
import type { ExternalResourceMapping, IntegrationOutbox } from "@/integrations/runtime/models";
import { businessDateForTimestamp } from "@/lib/business-date";
import { marketplaceProgress } from "./order-progress";
import { durationSchema, type AvailabilityDuration } from "./policies";
export type { AvailabilityDuration } from "./policies";

// Operational lists retain closed orders received on this branch-local calendar day.
// History is unbounded; active orders are never hidden by a day rollover.
export function visibleInOperationalDay(
  closed: boolean,
  receivedAt: string,
  now: Date,
  timeZone: string,
  history: boolean,
) {
  return (
    history ||
    !closed ||
    businessDateForTimestamp(receivedAt, timeZone) === businessDateForTimestamp(now, timeZone)
  );
}

/** Filter on the actual receipt date in the order's branch timezone. Active
 * backlog remains visible when neither date bound is selected. */
export function matchesMarketplaceReceiptDate(
  receivedAt: string,
  from: string,
  to: string,
  timeZone: string,
) {
  if (!from && !to) return true;
  if (!Number.isFinite(Date.parse(receivedAt))) return false;
  const date = businessDateForTimestamp(receivedAt, timeZone);
  return (!from || date >= from) && (!to || date <= to);
}

export function marketplacePreparationLabel(
  order: TransactionState["orders"][number],
  now: Date,
  timeZone: string,
  closed: boolean,
) {
  if (closed) return "Closed";
  const receivedAt = order.externalSource?.receivedAt;
  const scheduled = order.externalSource?.scheduledFor;
  const fromPriorDay =
    receivedAt &&
    Number.isFinite(Date.parse(receivedAt)) &&
    businessDateForTimestamp(receivedAt, timeZone) < businessDateForTimestamp(now, timeZone);
  // A future or current-day scheduled order received earlier is not stale.
  const scheduledForTodayOrLater =
    scheduled &&
    Number.isFinite(Date.parse(scheduled)) &&
    businessDateForTimestamp(scheduled, timeZone) >= businessDateForTimestamp(now, timeZone);
  if (fromPriorDay && !scheduledForTodayOrLater) return "From an earlier day";
  return prepCountdown(order, now);
}

export const orderStages = [
  "All active",
  "New",
  "Preparing",
  "Ready",
  "Collected",
  "Scheduled",
  "Completed",
] as const;
export type OrderStage = (typeof orderStages)[number];
export function orderStage(
  order: TransactionState["orders"][number],
  outbox: IntegrationOutbox[],
): OrderStage {
  const progress = marketplaceProgress(order, outbox);
  if (progress.closed) return "Completed";
  if (progress.progress === "Collected") return "Collected";
  if (progress.progress === "Scheduled") return "Scheduled";
  if (progress.progress === "Ready") return "Ready";
  if (["Preparing", "Kitchen queued", "Accepted"].includes(progress.progress)) return "Preparing";
  return "New";
}

export function prepCountdown(order: TransactionState["orders"][number], now: Date) {
  if (order.externalSource?.completedAt || order.status === "CANCELLED") return "Closed";
  if (!order.externalSource?.metadata["acceptanceConfirmedAt"]) return "Awaiting acceptance";
  if (order.externalSource.pickedUpAt) return "Collected";
  if (order.status === "READY") return "Ready for collection";
  const target = order.externalSource.scheduledFor ?? order.externalSource.estimatedReadyAt;
  if (!target || !Number.isFinite(Date.parse(target))) return "Ready time not set";
  const minutes = Math.ceil((Date.parse(target) - now.getTime()) / 60_000);
  return minutes >= 0 ? `${minutes} min left` : `${Math.abs(minutes)} min late`;
}

export function restorationTime(
  duration: AvailabilityDuration,
  now: Date,
  timeZone: string,
): string | undefined {
  if (!durationSchema.safeParse(duration).success)
    throw new Error("Duration must be 1 to 10080 whole minutes, midnight, or manual");
  if (duration === "MANUAL") return undefined;
  if (duration !== "TODAY")
    return new Date(now.getTime() + Number(duration) * 60_000).toISOString();
  const today = businessDateForTimestamp(now, timeZone);
  // Find the next local midnight, including 23/25-hour daylight-saving days.
  let low = Math.floor(now.getTime() / 1000),
    high = low + 27 * 3600;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (businessDateForTimestamp(new Date(middle * 1000), timeZone) === today) low = middle;
    else high = middle;
  }
  return new Date(high * 1000).toISOString();
}

export type StoreState = { label: string; note?: { text: string; at: string }; error?: string };

/**
 * One word for a store on the app. What the app itself said last counts, whoever changed it;
 * until it is asked again after a change from here, what it confirmed does.
 */
export function storeState(mapping: ExternalResourceMapping | undefined, now: Date): StoreState {
  const wanted = mapping?.metadata["storeOverride"] as
    { status?: string; startsAt?: string; resumeAt?: string } | undefined;
  const later = (at?: string) => at !== undefined && Date.parse(at) > now.getTime();
  const note = later(wanted?.startsAt)
    ? { text: "Pauses", at: wanted!.startsAt! }
    : wanted?.status !== "OPEN" && later(wanted?.resumeAt)
      ? { text: "Opens again", at: wanted!.resumeAt! }
      : undefined;
  const read = mapping?.metadata["providerStoreStatus"] as
    { online?: boolean; reason?: string; offlineUntil?: string; checkedAt?: string } | undefined;
  const online =
    typeof read?.online === "boolean" && (read.checkedAt ?? "") >= (mapping?.lastSyncedAt ?? "")
      ? read.online
      : undefined;
  const confirmed = {
    OPEN: "Open",
    PAUSED: "Paused",
    CLOSED_TEMPORARILY: "Closed",
  }[String(mapping?.metadata["confirmedStoreStatus"])];
  const label =
    mapping?.syncStatus === "FAILED"
      ? "Not updated"
      : mapping?.syncStatus === "PENDING" && !later(wanted?.startsAt)
        ? "Updating"
        : online === true
          ? "Open"
          : online === false && (!confirmed || confirmed === "Open")
            ? "Offline"
            : (confirmed ?? "Not checked");
  const offline = label === "Offline";
  const back = offline && later(read?.offlineUntil) ? read!.offlineUntil! : undefined;
  const shownNote = back
    ? { text: "Opens again", at: back }
    : label === "Open" && note?.text !== "Pauses"
      ? undefined
      : note;
  const error = mapping?.lastError ?? (offline ? read?.reason : undefined);
  return { label, ...(shownNote ? { note: shownNote } : {}), ...(error ? { error } : {}) };
}

/** Whether the app has confirmed the last change to a dish. */
export function dishUpdate(mapping?: ExternalResourceMapping) {
  if (mapping?.syncStatus === "FAILED") return "FAILED";
  return ["PENDING", "SYNCING"].includes(mapping?.syncStatus ?? "") ? "SENDING" : "DONE";
}

/** Extra cooking time the app is adding for now, if any. */
export function storeBusy(mapping: ExternalResourceMapping | undefined, now: Date) {
  const busy = mapping?.metadata["busyMode"] as
    { extraMinutes?: number; until?: string } | undefined;
  return busy?.until && Date.parse(busy.until) > now.getTime()
    ? { extraMinutes: busy.extraMinutes ?? 0, until: busy.until }
    : undefined;
}
