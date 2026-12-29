import { pendingGuestReview } from "@/guest/pending-review";
import { businessDateForTimestamp } from "@/lib/business-date";
import type { Product } from "@/lib/menu-product";
import type { ProductionStatus, TransactionLine, TransactionOrder } from "@/lib/transaction-engine";
import type { Station } from "@/platform/types";

export type KitchenState = Exclude<ProductionStatus, "CANCELLED">;
export type KitchenSlaState = "ON_TIME" | "APPROACHING" | "LATE" | "UNTARGETED";

export type KitchenTicket = {
  id: string;
  orderId: string;
  station: string;
  stationLabel: string;
  stationConfigured: boolean;
  table: string;
  startedAt: string;
  /** When the newest item still to be served was sent; items can be added on a later day. */
  latestSentAt: string;
  ageMinutes: number;
  targetMinutes: number | null;
  slaState: KitchenSlaState;
  state: KitchenState;
  items: Array<{
    id: string;
    label: string;
    note?: string;
  }>;
  orderNote?: string;
  paymentStatus: TransactionOrder["paymentStatus"];
};

/** Food sent shortly before the business day changes is still being cooked. */
const stillCookingMs = 6 * 60 * 60_000;

/**
 * A ticket nobody marked served leaves the active screen once its business day is over; it stays
 * in the history. Nothing about the order changes. This never keeps a ticket sent more than a
 * day ago, so the open records a screen loads always hold every active ticket.
 */
export function hasLeftKitchen(
  ticket: Pick<KitchenTicket, "state" | "latestSentAt">,
  now: number,
  timeZone: string,
  cutoffMinutes: number,
) {
  if (ticket.state === "SERVED") return true;
  const sent = Date.parse(ticket.latestSentAt);
  if (!Number.isFinite(sent) || now - sent < stillCookingMs) return false;
  return (
    businessDateForTimestamp(ticket.latestSentAt, timeZone, cutoffMinutes) <
    businessDateForTimestamp(new Date(now), timeZone, cutoffMinutes)
  );
}

export function shouldShowKitchenOrder(order: TransactionOrder) {
  if (
    pendingGuestReview(order) ||
    ["DRAFT", "HELD", "OPEN", "CANCELLED", "REFUNDED"].includes(order.status)
  )
    return false;
  return !isProductionComplete(order);
}

export function isProductionComplete(order: TransactionOrder) {
  const production = order.lines.filter(isProductionLine);
  if (production.length === 0) return true;
  return production.every(
    (line) => line.productionStatus === "SERVED" || line.productionStatus === "CANCELLED",
  );
}

export function buildKitchenTickets(
  order: TransactionOrder,
  configuredStations: readonly Station[],
  menuItems: readonly Product[],
  nowMs = Date.now(),
): KitchenTicket[] {
  if (
    pendingGuestReview(order) ||
    ["DRAFT", "HELD", "OPEN", "CANCELLED", "REFUNDED"].includes(order.status)
  )
    return [];
  const grouped = new Map<string, TransactionLine[]>();
  for (const line of order.lines) {
    if (!isDispatchedProductionLine(order, line) || line.productionStatus === "CANCELLED") continue;
    const station = line.productionStation!.trim();
    grouped.set(station, [...(grouped.get(station) ?? []), line]);
  }

  return [...grouped.entries()].map(([station, lines]) => {
    const configured = configuredStation(configuredStations, station);
    const startedAt = ticketStart(order, lines);
    const state = aggregateState(lines);
    const readyTimes = lines.map((line) => Date.parse(line.productionReadyAt ?? ""));
    const allReadyTimesKnown = readyTimes.every(Number.isFinite);
    const endMs =
      (state === "READY" || state === "SERVED") && allReadyTimesKnown
        ? Math.min(nowMs, Math.max(...readyTimes))
        : nowMs;
    const ageMinutes = minutesBetween(startedAt, endMs);
    const targetMinutes = ticketTargetMinutes(order, lines, menuItems, startedAt);
    return {
      id: `${order.id}:${station}`,
      orderId: order.id,
      station,
      stationLabel: configured?.name ?? station,
      stationConfigured: Boolean(configured),
      table: order.table ?? `ORDER ${order.id.replace("ORD-", "")}`,
      startedAt,
      latestSentAt: latestUnservedSent(order, lines),
      ageMinutes,
      targetMinutes,
      slaState: slaState(ageMinutes, targetMinutes),
      state,
      items: lines.map((line) => ({
        id: line.id,
        label: `${line.name} x${line.quantity}`,
        ...(line.itemNote ? { note: line.itemNote } : {}),
      })),
      ...(order.kitchenNote ? { orderNote: order.kitchenNote } : {}),
      paymentStatus: order.paymentStatus,
    };
  });
}

export function aggregateState(lines: readonly TransactionLine[]): KitchenState {
  const active = lines.filter((line) => line.productionStatus !== "CANCELLED");
  if (active.length === 0) return "SERVED";
  const statuses = active.map((line) => line.productionStatus ?? "NEW");
  if (statuses.every((status) => status === "SERVED")) return "SERVED";
  if (statuses.every((status) => status === "READY" || status === "SERVED")) return "READY";
  if (statuses.some((status) => status === "PREPARING")) return "PREPARING";
  return "NEW";
}

export function nextForwardKitchenState(state: KitchenState): KitchenState | null {
  if (state === "NEW") return "PREPARING";
  if (state === "PREPARING") return "READY";
  if (state === "READY") return "SERVED";
  return null;
}

export function configuredStation(
  stations: readonly Station[],
  productionStation: string,
): Station | undefined {
  const target = normalizeStation(productionStation);
  return stations.find(
    (station) =>
      station.active &&
      (normalizeStation(station.code) === target || normalizeStation(station.name) === target),
  );
}

/** Legacy dispatched orders may lack line send timestamps. Once an order has
 * explicit dispatch evidence, newly added unsent lines must not reach a station. */
export function isDispatchedProductionLine(order: TransactionOrder, line: TransactionLine) {
  if (
    !isProductionLine(line) ||
    ["DRAFT", "HELD", "OPEN", "CANCELLED", "REFUNDED"].includes(order.status)
  )
    return false;
  return Boolean(line.sentAt) || !order.lines.some((candidate) => Boolean(candidate.sentAt));
}

function isProductionLine(line: TransactionLine) {
  const station = line.productionStation?.trim();
  return Boolean(station && normalizeStation(station) !== "NONE");
}

function ticketStart(order: TransactionOrder, lines: readonly TransactionLine[]) {
  const sentTimes = lines
    .map((line) => line.sentAt)
    .filter((value): value is string => Boolean(value && Number.isFinite(Date.parse(value!))))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return sentTimes[0] ?? order.createdAt;
}

function latestUnservedSent(order: TransactionOrder, lines: readonly TransactionLine[]) {
  return lines
    .filter((line) => line.productionStatus !== "SERVED")
    .map((line) => line.sentAt)
    .filter((value): value is string => Boolean(value && Number.isFinite(Date.parse(value))))
    .reduce(
      (latest, value) => (Date.parse(value) > Date.parse(latest) ? value : latest),
      ticketStart(order, lines),
    );
}

function ticketTargetMinutes(
  order: TransactionOrder,
  lines: readonly TransactionLine[],
  menuItems: readonly Product[],
  startedAt: string,
) {
  const targets = lines
    .map((line) => {
      const product = menuItems.find(
        (item) =>
          (line.productId && item.id === line.productId) ||
          normalizeStation(item.name) === normalizeStation(line.name),
      );
      return product && Number.isFinite(product.prep) && product.prep > 0 ? product.prep : null;
    })
    .filter((value): value is number => value !== null);

  if (targets.length > 0) return Math.max(...targets);

  const estimatedReadyAt = order.externalSource?.estimatedReadyAt;
  if (!estimatedReadyAt) return null;
  const start = Date.parse(startedAt);
  const ready = Date.parse(estimatedReadyAt);
  if (!Number.isFinite(start) || !Number.isFinite(ready) || ready <= start) return null;
  return Math.max(1, Math.ceil((ready - start) / 60_000));
}

function slaState(ageMinutes: number, targetMinutes: number | null): KitchenSlaState {
  if (!targetMinutes) return "UNTARGETED";
  if (ageMinutes >= targetMinutes) return "LATE";
  if (ageMinutes >= Math.max(1, Math.floor(targetMinutes * 0.8))) return "APPROACHING";
  return "ON_TIME";
}

function minutesBetween(startedAt: string, nowMs: number) {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return 0;
  return Math.max(0, Math.floor((nowMs - start) / 60_000));
}

function normalizeStation(value: string) {
  return value.trim().replace(/[-_]+/g, " ").replace(/\s+/g, " ").toUpperCase();
}
