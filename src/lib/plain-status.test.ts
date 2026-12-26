import { describe, expect, it } from "vitest";
import { plainStatus } from "./plain-status";

describe("plain status words", () => {
  it("turns status codes into words staff understand", () => {
    expect(plainStatus("SENT_TO_KITCHEN")).toBe("Sent to kitchen");
    expect(plainStatus("PROVIDER_RECEIVABLE")).toBe("App payout due");
    expect(plainStatus("SENT TO KITCHEN")).toBe("Sent to kitchen");
    expect(plainStatus("MPESA")).toBe("M-Pesa");
    expect(plainStatus("BANK_TRANSFER")).toBe("Bank transfer");
    expect(plainStatus("UNPAID")).toBe("Not paid");
    expect(plainStatus("SOME_NEW_CODE")).toBe("Some new code");
  });

  it("leaves ordinary words alone", () => {
    expect(plainStatus("On time")).toBe("On time");
    expect(plainStatus("3 rider(s) eligible")).toBe("3 rider(s) eligible");
  });
});
