import { describe, expect, it } from "vitest";
import { hasUnusualCode, isSelectiveCommand, selectCommandRecords } from "./command-records";

const now = Date.parse("2026-12-28T09:00:00.000Z");

function record(
  entity_type: string,
  entity_id: string,
  payload: Record<string, unknown> = {},
  status: string | null = null,
  business_date: string | null = null,
) {
  return {
    entity_type,
    entity_id,
    business_date,
    status,
    created_at: "2026-10-01T09:00:00.000Z",
    payload_json: JSON.stringify({ id: entity_id, ...payload }),
  };
}

const chosen = (rows: ReturnType<typeof record>[], payload: unknown) =>
  selectCommandRecords(rows, payload, now).selected.map((row) => row.entity_id);

describe("records an everyday command works on", () => {
  it("leaves history alone but keeps open payment requests and the last number used", () => {
    const rows = [
      record("state:orders", "ORD-00001", {}, "PAID"),
      record("state:orders", "ORD-00002", {}, "SERVED"),
      record("state:orders", "ORD-00003", {}, "PAID"),
      record("payments:intents", "INT-00001", {}, "PENDING"),
      record("payments:intents", "INT-00002", {}, "CONFIRMED"),
      record("payments:intents", "INT-00003", {}, "CONFIRMED"),
      record("state:receipts", "RCT-00001"),
      record("state:receipts", "RCT-00002"),
      record("state:inventory", "stock-1"),
    ];
    expect(chosen(rows, {})).toEqual([
      "ORD-00003",
      "INT-00001",
      "INT-00003",
      "RCT-00002",
      "stock-1",
    ]);
  });

  it("keeps the last number of each numbering prefix", () => {
    const rows = [
      record("state:orders", "ORD-HUB-00009", {}, "PAID"),
      record("state:orders", "ORD-00004", {}, "PAID"),
      record("state:orders", "ORD-00003", {}, "PAID"),
    ];
    expect(chosen(rows, {})).toEqual(["ORD-HUB-00009", "ORD-00004"]);
  });

  it("brings everything linked to an old order the command names, and that day's close", () => {
    const rows = [
      record("state:orders", "ORD-00001", {}, "PAID"),
      record("state:orders", "ORD-00002", {}, "PAID"),
      record("state:orders", "ORD-00009", {}, "PAID"),
      record("state:bills", "BILL-00001", { orderIds: ["ORD-00001"] }, "PAID"),
      record("state:bills", "BILL-00002", { orderIds: ["ORD-00002"] }, "PAID"),
      record("state:bills", "BILL-00009", { orderIds: ["ORD-00009"] }, "PAID"),
      record("state:payments", "PAY-00001", { invoiceId: "BILL-00001" }),
      record("state:payments", "PAY-00009", { invoiceId: "BILL-00009" }),
      record("payments:transactions", "PTX-00001", { metadata: { legacyPaymentId: "PAY-00001" } }),
      record("payments:transactions", "PTX-00009", { metadata: { legacyPaymentId: "PAY-00009" } }),
      record("payments:allocations", "PTX-00001-ALLOC-1", { paymentTransactionId: "PTX-00001" }),
      record("payments:dayCloses", "DAY-old", {}, "CLOSED", "2026-10-01"),
      record("payments:dayCloses", "DAY-older", {}, "CLOSED", "2026-08-01"),
    ];
    const ids = chosen(rows, { orderId: "ORD-00001" });
    expect(ids).toEqual(
      expect.arrayContaining([
        "ORD-00001",
        "BILL-00001",
        "PAY-00001",
        "PTX-00001",
        "PTX-00001-ALLOC-1",
        "DAY-old",
      ]),
    );
    expect(ids).not.toContain("ORD-00002");
    expect(ids).not.toContain("BILL-00002");
    expect(ids).not.toContain("DAY-older");
  });

  it.each(["QX12AB34", "qx12ab34", " QX12-AB34 ", "QX 12 AB 34"])(
    "finds an old payment by its code typed as %j",
    (reference) => {
      const rows = [
        record("payments:transactions", "PTX-00001", { customerReference: "QX12AB34" }),
        record("payments:transactions", "PTX-00002", { providerTransactionId: "qx12-ab34" }),
        record("payments:transactions", "PTX-00003", { customerReference: "QX12AB345" }),
        record("payments:transactions", "PTX-00004", { customerReference: "OTHER" }),
      ];
      expect(chosen(rows, { input: { reference } })).toEqual([
        "PTX-00001",
        "PTX-00002",
        "PTX-00004",
      ]);
    },
  );

  it("finds an old delivery-app order by its number", () => {
    const rows = [
      record(
        "state:orders",
        "ORD-00001",
        { externalSource: { externalOrderId: "GLV-77" } },
        "PAID",
      ),
      record(
        "state:orders",
        "ORD-00002",
        { externalSource: { externalOrderId: "GLV-78" } },
        "PAID",
      ),
      record("state:orders", "ORD-00003", {}, "PAID"),
    ];
    expect(chosen(rows, { appOrder: { externalOrderId: "glv-77" } })).toEqual([
      "ORD-00001",
      "ORD-00003",
    ]);
  });

  it("never narrows closing, refunds, or cash payments numbered by counting", () => {
    for (const action of ["closeBusinessDay", "refundPayment", "recordCashPayment", "anythingNew"])
      expect(isSelectiveCommand(action)).toBe(false);
  });

  it.each([
    ["QX12AB34", false],
    [" qx12-ab/34 ", false],
    ["BANK?123", true],
    ["BANK\u00a0123", true],
    ["Mar\u00eda 12", true],
    ["???", false],
  ])("knows whether the database can compare %j", (customerReference, unusual) => {
    expect(hasUnusualCode("payments:transactions", JSON.stringify({ customerReference }))).toBe(
      unusual,
    );
  });
});
