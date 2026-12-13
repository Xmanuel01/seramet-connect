import type { TransactionOrder } from "@/lib/transaction-engine";

export function elapsedTime(start: string, now: number) {
  const parsed = Date.parse(start);
  if (!Number.isFinite(parsed)) return null;
  const seconds = Math.max(0, Math.floor((now - parsed) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function orderTiming(order: TransactionOrder, now: number, lateMinutes = 20) {
  if (["CANCELLED", "PAID", "REFUNDED", "SERVED"].includes(order.status)) return null;
  const pending = order.lines.filter(
    (line) => !["CANCELLED", "READY", "SERVED"].includes(line.productionStatus ?? "NEW"),
  );
  if (!pending.length || order.status === "READY") return null;
  const scheduled =
    order.externalSource?.scheduledReadyAt ?? order.externalSource?.estimatedReadyAt;
  const sent = pending
    .map((line) => line.sentAt)
    .filter((stamp): stamp is string => !!stamp && Number.isFinite(Date.parse(stamp)))
    .sort();
  const start = sent[0] ?? order.createdAt;
  const due = scheduled ? Date.parse(scheduled) : Date.parse(start) + lateMinutes * 60_000;
  if (!Number.isFinite(due)) return null;
  const future = Date.parse(start) > now;
  return {
    start,
    due,
    late: now >= due,
    label: future ? "Order starts in" : sent.length ? "Order waiting" : "Order opened",
    elapsed: future
      ? elapsedTime(new Date(now).toISOString(), Date.parse(start))
      : elapsedTime(start, now),
  };
}

export function activeTableOrders(orders: TransactionOrder[], branchId: string, table: string) {
  return orders
    .filter(
      (order) =>
        order.branchId === branchId &&
        order.table === table &&
        !["CANCELLED", "PAID", "REFUNDED"].includes(order.status),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
