import { describe, expect, it } from "vitest";
import type { AppOrderBalance } from "@/payments/app-order-balance";
import {
  invoiceDisplayStatus,
  marketplaceSettlementPresentation,
} from "./invoice-settlement-display";

const split: AppOrderBalance = {
  orderId: "order",
  providerId: "provider",
  currency: "KES",
  appOwes: 56,
  toCollect: 544,
  collected: 0,
};

describe("invoice settlement presentation", () => {
  it("shows cash due and the exact remaining split with a proportional bar", () => {
    expect(invoiceDisplayStatus("PROVIDER_RECEIVABLE", split, false)).toBe("Cash Due");
    expect(marketplaceSettlementPresentation(split, "Uber Eats", false)).toEqual({
      kind: "split",
      provider: "Uber Eats",
      currency: "KES",
      cashDue: 544,
      providerDue: 56,
      cashPercent: (544 / 600) * 100,
    });
  });

  it("keeps cash due after partial collection and removes it after full collection", () => {
    const partial = { ...split, toCollect: 100, collected: 444 };
    expect(invoiceDisplayStatus("PROVIDER_RECEIVABLE", partial, false)).toBe("Cash Due");
    expect(marketplaceSettlementPresentation(partial, "Uber Eats", false)).toMatchObject({
      cashDue: 100,
      providerDue: 56,
    });
    const collected = { ...split, toCollect: 0, collected: 544 };
    expect(invoiceDisplayStatus("PROVIDER_RECEIVABLE", collected, false)).toBe("Receivable");
    expect(marketplaceSettlementPresentation(collected, "Uber Eats", false)).toEqual({
      kind: "single",
      label: "Uber Eats",
    });
  });

  it("uses one source for prepaid and cash-only balances", () => {
    const prepaid = { ...split, toCollect: 0 };
    expect(invoiceDisplayStatus("PROVIDER_RECEIVABLE", prepaid, false)).toBe("Receivable");
    expect(marketplaceSettlementPresentation(prepaid, "Glovo", false)).toEqual({
      kind: "single",
      label: "Glovo",
    });
    const cashOnly = { ...split, appOwes: 0 };
    expect(invoiceDisplayStatus("PROVIDER_RECEIVABLE", cashOnly, false)).toBe("Cash Due");
    expect(marketplaceSettlementPresentation(cashOnly, "Glovo", false)).toEqual({
      kind: "single",
      label: "Cash",
    });
  });

  it("displays paid only for confirmed settlement with no balance", () => {
    const zero = { ...split, toCollect: 0, appOwes: 0 };
    expect(invoiceDisplayStatus("PROVIDER_RECEIVABLE", zero, true)).toBe("PAID");
    expect(marketplaceSettlementPresentation(zero, "Glovo", true)).toEqual({
      kind: "single",
      label: "Settled",
    });
    expect(invoiceDisplayStatus("PROVIDER_RECEIVABLE", zero, false)).toBe("PENDING");
    expect(marketplaceSettlementPresentation(zero, "Glovo", false)).toEqual({
      kind: "single",
      label: "Pending",
    });
    expect(invoiceDisplayStatus("PROVIDER_RECEIVABLE", undefined, true)).toBe("PENDING");
    expect(marketplaceSettlementPresentation(undefined, "Glovo", false)).toEqual({
      kind: "single",
      label: "Glovo",
    });
    expect(invoiceDisplayStatus("PROVIDER_RECEIVABLE", split, true)).toBe("Cash Due");
    expect(invoiceDisplayStatus("PROVIDER_RECEIVABLE", { ...zero, appOwes: 1 }, true)).toBe(
      "Receivable",
    );
  });

  it("does not reclassify ordinary or void invoices", () => {
    const statuses = ["PAID", "OPEN", "PENDING", "PARTIAL", "VOID", "MERGED", "SPLIT"] as const;
    for (const status of statuses) {
      expect(invoiceDisplayStatus(status, undefined, false)).toBe(status);
    }
  });
});
