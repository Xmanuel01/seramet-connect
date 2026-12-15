import type { ProductionStatus, TransactionLine } from "@/lib/transaction-engine";

export type StationReference = { id: string; code: string; name: string };

export type OrderStationStatusRow = {
  stationId: string;
  status: ProductionStatus;
  payload: {
    stationCode: string;
    lineCount: number;
    queuedAt?: string;
    startedAt?: string;
    readyAt?: string;
    servedAt?: string;
  };
};

const rank = { NEW: 0, PREPARING: 1, READY: 2, SERVED: 3 } as const;

/**
 * One row per station an order's lines are made at: where that station's part of the order
 * stands and when it was sent, started, ready and served. Kitchen Analytics and the
 * Management station figures read these rows. A station name that matches no station on the
 * branch is left out (the kitchen screen shows those lines as an unmapped station).
 */
export function orderStationRows(
  lines: readonly TransactionLine[],
  stations: readonly StationReference[],
): OrderStationStatusRow[] {
  const byName = new Map<string, StationReference>();
  for (const station of stations) {
    byName.set(normalizeStation(station.name), station);
    byName.set(normalizeStation(station.code), station);
  }
  const groups = new Map<string, { station: StationReference; lines: TransactionLine[] }>();
  for (const line of lines) {
    const name = normalizeStation(line.productionStation ?? "");
    if (!name || name === "NONE") continue;
    const station = byName.get(name);
    if (!station) continue;
    const group = groups.get(station.id) ?? { station, lines: [] };
    group.lines.push(line);
    groups.set(station.id, group);
  }
  return [...groups.values()].map(({ station, lines: stationLines }) => {
    const active = stationLines.filter((line) => line.productionStatus !== "CANCELLED");
    const status: ProductionStatus =
      active.length === 0
        ? "CANCELLED"
        : active
            .map((line) => (line.productionStatus ?? "NEW") as keyof typeof rank)
            .reduce((lowest, current) => (rank[current] < rank[lowest] ? current : lowest));
    const queuedAt = earliest(active.map((line) => line.sentAt));
    const startedAt = earliest(active.map((line) => line.productionStartedAt));
    const readyAt =
      status === "READY" || status === "SERVED"
        ? latest(active.map((line) => line.productionReadyAt))
        : undefined;
    const servedAt =
      status === "SERVED" ? latest(active.map((line) => line.productionServedAt)) : undefined;
    return {
      stationId: station.id,
      status,
      payload: {
        stationCode: station.code,
        lineCount: active.length,
        ...(queuedAt ? { queuedAt } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(readyAt ? { readyAt } : {}),
        ...(servedAt ? { servedAt } : {}),
      },
    };
  });
}

function normalizeStation(value: string) {
  return value.trim().replace(/[-_]+/g, " ").replace(/\s+/g, " ").toUpperCase();
}

function earliest(values: readonly (string | undefined)[]) {
  return values.filter((value): value is string => Boolean(value)).sort()[0];
}

function latest(values: readonly (string | undefined)[]) {
  return values
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
}
