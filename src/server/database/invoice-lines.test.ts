import { describe, expect, it } from "vitest";
import { QUANTITY_SCALE } from "@/inventory/quantity";
import { allocateMinor, invoiceLineRows } from "./invoice-lines";

describe("invoice lines from a POS bill", () => {
  it("writes one row per line with the scaled quantity, price and source order", () => {
    const rows = invoiceLineRows(
      "BILL-1",
      {
        orderIds: ["ORD-1"],
        tax: 0,
        lines: [
          {
            id: "l1",
            productId: "menu-ugali",
            name: "Ugali",
            category: "Mains",
            quantity: 2,
            unitPrice: 150,
          },
          { id: "l2", name: "Tea", quantity: 1, unitPrice: 80, sourceOrderId: "ORD-9" },
        ],
      },
      "KES",
    );
    expect(rows).toEqual([
      {
        id: "BILL-1:l1",
        orderId: "ORD-1",
        description: "Ugali",
        quantityMinor: 2 * QUANTITY_SCALE,
        unitPriceMinor: 15000,
        taxMinor: 0,
        amountMinor: 30000,
        payload: { lineId: "l1", productId: "menu-ugali", category: "Mains" },
      },
      {
        id: "BILL-1:l2",
        orderId: "ORD-9",
        description: "Tea",
        quantityMinor: QUANTITY_SCALE,
        unitPriceMinor: 8000,
        taxMinor: 0,
        amountMinor: 8000,
        payload: { lineId: "l2" },
      },
    ]);
  });

  it("spreads discount and tax so amount minus tax is each line's net sales", () => {
    const rows = invoiceLineRows(
      "BILL-2",
      {
        orderIds: ["A", "B"],
        lines: [
          { id: "a", name: "Steak", quantity: 1, unitPrice: 1000 },
          { id: "b", name: "Juice", quantity: 1, unitPrice: 333.33 },
        ],
        financialComponents: { discountsMinor: 13333, taxMinor: 19200 },
      },
      "KES",
    );
    const net = rows.map((row) => row.amountMinor - row.taxMinor);
    // Gross 133,333 less 13,333 discount: net 120,000 in total, tax 19,200 in total.
    expect(net.reduce((a, b) => a + b, 0)).toBe(120000);
    expect(rows.reduce((sum, row) => sum + row.taxMinor, 0)).toBe(19200);
    expect(rows.every((row) => row.orderId === null)).toBe(true);
  });

  it("skips lines without a usable quantity or price", () => {
    expect(
      invoiceLineRows(
        "BILL-3",
        {
          lines: [
            { name: "Free", quantity: 0, unitPrice: 10 },
            { name: "Bad", quantity: 1 },
          ],
        },
        "KES",
      ),
    ).toEqual([]);
  });

  it("allocates exactly, giving the remainder to the largest share", () => {
    expect(allocateMinor(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocateMinor(0, [5, 5])).toEqual([0, 0]);
    expect(allocateMinor(10, [0, 0])).toEqual([0, 0]);
  });
});
