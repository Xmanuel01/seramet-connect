import { pendingGuestReview } from "@/guest/pending-review";
import type { TransactionLine, TransactionOrder } from "@/lib/transaction-engine";

/**
 * Orders at a branch without a kitchen screen.
 *
 * Only a kitchen screen (KDS) lets the kitchen mark an order ready. A branch that prints its
 * kitchen tickets, on one printer or several, has nobody who can, so its orders stayed
 * "Preparing" and a rider could never pick them up (KI-495-READY-WITHOUT-SCREEN). At such a
 * branch the till asks whether an order is ready once its preparation time is up, and sending it
 * out with a rider counts as ready. A branch with a kitchen screen keeps the kitchen's ready step.
 */

/** Why an order was marked ready without the kitchen screen, kept in the audit trail. */
export type ReadyWithoutScreenCause = "PREP_TIME_PROMPT" | "DISPATCH";

export const readyWithoutScreenCauseLabel: Record<ReadyWithoutScreenCause, string> = {
  PREP_TIME_PROMPT: "confirmed at the till when preparation time was up",
  DISPATCH: "implied by sending it out with the rider",
};

/**
 * Minutes an order takes when nothing gives a ready time. The same fallback the order timers use
 * (`orderTiming` in `src/lib/service-timing.ts`, HC-306-ops-defaults).
 */
export const fallbackPrepMinutes = 20;

const notSentStatuses = ["DRAFT", "HELD", "OPEN", "CANCELLED", "REFUNDED"];

function isProductionLine(line: TransactionLine) {
  const station = line.productionStation?.trim();
  return Boolean(station && station.toUpperCase() !== "NONE");
}

/** The kitchen's lines on this order that are not ready yet. */
export function linesAwaitingReady(order: TransactionOrder) {
  return order.lines.filter(
    (line) =>
      isProductionLine(line) &&
      !["READY", "SERVED", "CANCELLED"].includes(line.productionStatus ?? "NEW"),
  );
}

/**
 * The food can leave the kitchen: the order says ready or served, or every kitchen line on it is
 * ready, whatever the bill says (a billed or paid order keeps its payment status). An order with
 * nothing for the kitchen to make is ready once it has been sent.
 */
export function readyForPickup(order: TransactionOrder) {
  if (order.status === "READY" || order.status === "SERVED") return true;
  if (notSentStatuses.includes(order.status)) return false;
  return linesAwaitingReady(order).length === 0;
}

/** When the food should be ready: the app's or the schedule's time, else sent time plus prep. */
export function prepDueAt(order: TransactionOrder) {
  const planned = order.externalSource?.scheduledReadyAt ?? order.externalSource?.estimatedReadyAt;
  const plannedAt = planned ? Date.parse(planned) : Number.NaN;
  if (Number.isFinite(plannedAt)) return plannedAt;
  // The items still cooking set the time: items added later are due later.
  const sent = linesAwaitingReady(order)
    .map((line) => line.sentAt)
    .filter((stamp): stamp is string => Boolean(stamp && Number.isFinite(Date.parse(stamp))))
    .sort()[0];
  const start = Date.parse(sent ?? order.createdAt);
  return Number.isFinite(start) ? start + fallbackPrepMinutes * 60_000 : Number.NaN;
}

/** Older orders are left alone: an order still open hours later is for the day close. */
const promptWindowMs = 6 * 60 * 60_000;

/**
 * Orders at this branch whose preparation time is up and that nobody has marked ready, oldest
 * first. Only for a branch without a kitchen screen: the caller checks that.
 */
export function ordersDueReady(
  orders: readonly TransactionOrder[],
  branchId: string,
  now: number,
): TransactionOrder[] {
  return orders
    .filter(
      (order) =>
        order.branchId === branchId &&
        !notSentStatuses.includes(order.status) &&
        order.status !== "READY" &&
        order.status !== "SERVED" &&
        !pendingGuestReview(order) &&
        linesAwaitingReady(order).some((line) => Boolean(line.sentAt)),
    )
    .map((order) => ({ order, due: prepDueAt(order) }))
    .filter(({ due }) => Number.isFinite(due) && due <= now && now - due <= promptWindowMs)
    .sort((a, b) => a.due - b.due)
    .map(({ order }) => order);
}
