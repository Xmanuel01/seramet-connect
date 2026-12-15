/**
 * Which VAT rule applies to a sold item, and how much VAT a sale carries.
 *
 * An item uses its own active TAX rule when it has one. Otherwise it uses the business's
 * VAT rule: the branch's own active TAX rule first, then the business-level one. Callers pass
 * the active rules already ordered with the branch's rules first, as every rules query does.
 * A business that sells VAT-exempt or zero-rated items gives those items a 0% TAX rule.
 */
export type VatRule = {
  id: string;
  rule_type: "TAX" | "SERVICE_CHARGE";
  rate_bps: number;
  calculation_mode: "INCLUSIVE" | "EXCLUSIVE";
};

/** The VAT rule for items that have none of their own. */
export function defaultVatRule<R extends VatRule>(rules: readonly R[]): R | undefined {
  return rules.find((rule) => rule.rule_type === "TAX");
}

/** The item's own active TAX rule, or the default VAT rule when it has none. */
export function vatRuleFor<R extends VatRule>(
  taxRuleId: string | null | undefined,
  rules: readonly R[],
): R | undefined {
  const own = taxRuleId
    ? rules.find((rule) => rule.id === taxRuleId && rule.rule_type === "TAX")
    : undefined;
  return own ?? defaultVatRule(rules);
}

/** VAT (or a charge) on an amount: split out of it when INCLUSIVE, on top of it when EXCLUSIVE. */
export function ruleAmountMinor(
  basisMinor: number,
  rule: Pick<VatRule, "rate_bps" | "calculation_mode">,
) {
  const numerator = BigInt(basisMinor) * BigInt(rule.rate_bps);
  const denominator = BigInt(
    rule.calculation_mode === "INCLUSIVE" ? 10_000 + rule.rate_bps : 10_000,
  );
  const value = Number((numerator + denominator / 2n) / denominator);
  if (!Number.isSafeInteger(value)) throw new RangeError("Amount exceeds supported range");
  return value;
}

/**
 * VAT on a sale. `reportedMinor` is the VAT the invoice shows and the ledger owes;
 * `addedMinor` is the part added on top of the item prices (EXCLUSIVE rules only).
 * Lines are grouped by rule and each group is rounded once, so a long bill does not drift.
 * `discountMinor` is spread over the groups in proportion to their amounts.
 */
export function vatTotals<R extends VatRule>(
  lines: ReadonlyArray<{ taxRuleId?: string | null; amountMinor: number }>,
  rules: readonly R[],
  discountMinor = 0,
) {
  const bases = new Map<string, { rule: R; amountMinor: number }>();
  let grossMinor = 0;
  for (const line of lines) {
    if (!(line.amountMinor > 0)) continue;
    grossMinor += line.amountMinor;
    const rule = vatRuleFor(line.taxRuleId, rules);
    if (!rule) continue;
    const group = bases.get(rule.id) ?? { rule, amountMinor: 0 };
    group.amountMinor += line.amountMinor;
    bases.set(rule.id, group);
  }
  const discount = Math.min(Math.max(0, discountMinor), grossMinor);
  const groups = [...bases.values()].map((group) => ({
    ...group,
    shareMinor:
      grossMinor > 0
        ? Number((BigInt(discount) * BigInt(group.amountMinor)) / BigInt(grossMinor))
        : 0,
  }));
  // When every line is taxed, the pennies lost to rounding go to the largest group.
  if (groups.length && groups.reduce((sum, group) => sum + group.amountMinor, 0) === grossMinor) {
    const largest = groups.reduce((a, b) => (b.amountMinor > a.amountMinor ? b : a));
    largest.shareMinor += discount - groups.reduce((sum, group) => sum + group.shareMinor, 0);
  }
  const totals = { reportedMinor: 0, addedMinor: 0 };
  for (const group of groups) {
    const amount = ruleAmountMinor(group.amountMinor - group.shareMinor, group.rule);
    totals.reportedMinor += amount;
    if (group.rule.calculation_mode === "EXCLUSIVE") totals.addedMinor += amount;
  }
  return totals;
}
