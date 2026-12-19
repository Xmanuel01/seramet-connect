import { describe, expect, it } from "vitest";
import {
  kenyanMobile,
  normalizeReceiptPayment,
  readReceiptPayment,
  receiptPaymentLines,
} from "./receipt-payment";

describe("M-Pesa details on receipts", () => {
  it("accepts a till, a paybill with account, and Pochi la Biashara", () => {
    expect(normalizeReceiptPayment({ method: "TILL", number: " 4235484 " })).toEqual({
      ok: true,
      details: { method: "TILL", number: "4235484" },
    });
    expect(
      normalizeReceiptPayment({ method: "PAYBILL", number: "247247", accountNumber: "MONA-01" }),
    ).toEqual({
      ok: true,
      details: { method: "PAYBILL", number: "247247", accountNumber: "MONA-01" },
    });
    expect(normalizeReceiptPayment({ method: "POCHI", number: "+254 712 345678" })).toEqual({
      ok: true,
      details: { method: "POCHI", number: "0712 345 678" },
    });
  });

  it("says what to fix when a number is wrong", () => {
    expect(normalizeReceiptPayment({ method: "TILL", number: "12" })).toEqual({
      ok: false,
      message: "Enter the till number: 5 to 7 digits.",
    });
    expect(normalizeReceiptPayment({ method: "PAYBILL", number: "247247" })).toMatchObject({
      ok: false,
      message: "Enter the account number customers should use.",
    });
    expect(normalizeReceiptPayment({ method: "POCHI", number: "0612" })).toMatchObject({
      ok: false,
    });
    expect(normalizeReceiptPayment({ method: "CARD", number: "1" })).toMatchObject({ ok: false });
  });

  it("reads Kenyan mobile numbers in their usual forms", () => {
    expect(kenyanMobile("0712345678")).toBe("0712 345 678");
    expect(kenyanMobile("254112345678")).toBe("0112 345 678");
    expect(kenyanMobile("0812345678")).toBeUndefined();
  });

  it("prints one or two plain lines and ignores anything invalid that was stored", () => {
    expect(receiptPaymentLines({ method: "TILL", number: "4235484" })).toEqual([
      "Buy Goods Till: 4235484",
    ]);
    expect(
      receiptPaymentLines({ method: "PAYBILL", number: "247247", accountNumber: "MONA-01" }),
    ).toEqual(["M-Pesa Paybill: 247247", "Account: MONA-01"]);
    expect(receiptPaymentLines({ method: "POCHI", number: "0712 345 678" })).toEqual([
      "Pochi la Biashara: 0712 345 678",
    ]);
    expect(readReceiptPayment({ receiptPayment: { method: "TILL", number: "abc" } })).toBe(
      undefined,
    );
    expect(readReceiptPayment({})).toBeUndefined();
  });
});
