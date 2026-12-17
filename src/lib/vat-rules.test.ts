import { describe, expect, it } from "vitest";
import { posInvoicePricing } from "@/payments/pos-invoice-components";
import { defaultVatRule, vatRuleFor, vatTotals, type VatRule } from "./vat-rules";

const businessVat = (mode: VatRule["calculation_mode"]): VatRule => ({
  id: "tax-rule-tenant-vat",
  rule_type: "TAX",
  rate_bps: 1600,
  calculation_mode: mode,
});
const service: VatRule = {
  id: "service-10",
  rule_type: "SERVICE_CHARGE",
  rate_bps: 1000,
  calculation_mode: "EXCLUSIVE",
};

/** The POS's own path: VAT from the rules, then the invoice amounts it saves. */
function posSale(lines: Array<{ taxRuleId?: string; amountMinor: number }>, rules: VatRule[]) {
  const itemsMinor = lines.reduce((sum, line) => sum + line.amountMinor, 0);
  const vat = vatTotals(lines, rules);
  return posInvoicePricing({
    currency: "KES",
    itemsMinor,
    taxMinor: vat.reportedMinor,
    serviceMinor: 0,
    exclusiveChargesMinor: vat.addedMinor,
  }).financialComponents;
}

describe("VAT for items with no rule of their own", () => {
  it("INCLUSIVE: splits 16% out of the price and keeps the total", () => {
    // The live sample: KES 900 of items with no rule, business VAT 16% inclusive.
    const sale = posSale(
      [{ amountMinor: 60000 }, { taxRuleId: undefined, amountMinor: 30000 }],
      [service, businessVat("INCLUSIVE")],
    );
    expect(sale).toMatchObject({ totalMinor: 90000, taxMinor: 12414, netSalesMinor: 77586 });
  });

  it("EXCLUSIVE: adds 16% on top of the price", () => {
    const sale = posSale([{ amountMinor: 90000 }], [businessVat("EXCLUSIVE")]);
    expect(sale).toMatchObject({ totalMinor: 104400, taxMinor: 14400, netSalesMinor: 90000 });
  });

  it("charges no VAT when the business has no VAT rule", () => {
    const sale = posSale([{ amountMinor: 90000 }], [service]);
    expect(sale).toMatchObject({ totalMinor: 90000, taxMinor: 0 });
  });

  it("keeps an item's own rule, such as a 0% rule for exempt items", () => {
    const zeroRated: VatRule = { ...businessVat("INCLUSIVE"), id: "zero", rate_bps: 0 };
    const rules = [businessVat("INCLUSIVE"), zeroRated];
    expect(vatRuleFor("zero", rules)).toBe(zeroRated);
    expect(
      vatTotals([{ taxRuleId: "zero", amountMinor: 50000 }, { amountMinor: 11600 }], rules),
    ).toEqual({ reportedMinor: 1600, addedMinor: 0 });
  });

  it("falls back to the business rule when the item's rule is inactive or not a TAX rule", () => {
    const rules = [businessVat("INCLUSIVE"), service];
    expect(vatRuleFor("expired-rule", rules)?.id).toBe("tax-rule-tenant-vat");
    expect(vatRuleFor("service-10", rules)?.id).toBe("tax-rule-tenant-vat");
  });

  it("prefers the branch's own VAT rule, which the rules queries list first", () => {
    const branchRule: VatRule = { ...businessVat("EXCLUSIVE"), id: "branch-vat", rate_bps: 800 };
    expect(defaultVatRule([service, branchRule, businessVat("INCLUSIVE")])).toBe(branchRule);
  });

  it("spreads a discount over the rules before working out VAT", () => {
    const own: VatRule = { ...businessVat("EXCLUSIVE"), id: "own", rate_bps: 800 };
    const totals = vatTotals(
      [{ amountMinor: 30000 }, { taxRuleId: "own", amountMinor: 10000 }],
      [businessVat("EXCLUSIVE"), own],
      4000,
    );
    // 27,000 at 16% plus 9,000 at 8%.
    expect(totals).toEqual({ reportedMinor: 4320 + 720, addedMinor: 5040 });
  });

  it("rounds each rule once for the whole bill", () => {
    const lines = Array.from({ length: 7 }, () => ({ amountMinor: 333 }));
    expect(vatTotals(lines, [businessVat("INCLUSIVE")]).reportedMinor).toBe(322);
  });
});
