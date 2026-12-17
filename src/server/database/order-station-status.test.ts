import { describe, expect, it } from "vitest";
import type { TransactionLine } from "@/lib/transaction-engine";
import { orderStationRows } from "./order-station-status";

const stations = [
  { id: "k", code: "KITCHEN", name: "Main Kitchen" },
  { id: "b", code: "BAR", name: "Bar" },
];
const line = (station: string, extra: Partial<TransactionLine> = {}): TransactionLine => ({
  id: `${station}-${Math.random()}`,
  name: "Item",
  category: "Food",
  quantity: 1,
  unitPrice: 1,
  productionStation: station,
  ...extra,
});

describe("orderStationRows", () => {
  it("matches a station by code or name, ignoring case, spaces and dashes", () => {
    const rows = orderStationRows([line("main-kitchen"), line("kitchen"), line("Bar")], stations);
    expect(rows.map((row) => [row.stationId, row.payload.lineCount])).toEqual([
      ["k", 2],
      ["b", 1],
    ]);
  });

  it("is only as far along as its slowest line, and ready when the last line is", () => {
    const [row] = orderStationRows(
      [
        line("KITCHEN", {
          productionStatus: "READY",
          productionStartedAt: "2026-01-01T10:05:00Z",
          productionReadyAt: "2026-01-01T10:15:00Z",
        }),
        line("KITCHEN", {
          productionStatus: "PREPARING",
          productionStartedAt: "2026-01-01T10:01:00Z",
        }),
      ],
      stations,
    );
    expect(row).toMatchObject({
      status: "PREPARING",
      payload: { startedAt: "2026-01-01T10:01:00Z" },
    });
    expect(row!.payload.readyAt).toBeUndefined();

    const [served] = orderStationRows(
      [
        line("KITCHEN", {
          productionStatus: "SERVED",
          productionReadyAt: "2026-01-01T10:15:00Z",
          productionServedAt: "2026-01-01T10:20:00Z",
        }),
        line("KITCHEN", { productionStatus: "READY", productionReadyAt: "2026-01-01T10:18:00Z" }),
        line("KITCHEN", { productionStatus: "CANCELLED" }),
      ],
      stations,
    );
    expect(served).toMatchObject({
      status: "READY",
      payload: { lineCount: 2, readyAt: "2026-01-01T10:18:00Z" },
    });
    expect(served!.payload.servedAt).toBeUndefined();
  });

  it("leaves out lines with no station or a station the branch does not have", () => {
    expect(orderStationRows([line("NONE"), line(""), line("PASTRY")], stations)).toEqual([]);
  });
});
