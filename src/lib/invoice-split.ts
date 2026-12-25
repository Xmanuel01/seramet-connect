import { majorFromMinor, parseMajorAmount, sumMinor } from "@/payments/money";
import { allocateInvoiceMinor } from "@/payments/invoice-components";

export function invoiceDisplayName(id: string) {
  return `INV-${id.replace(/^(?:BILL|INV)-/i, "")}`;
}

export function invoiceSplitAmounts(
  total: number,
  currency: string,
  rows: readonly { label: string; amount: string }[],
) {
  if (rows.length < 2) throw new Error("Enter at least two allocations.");
  const amounts = rows.map((row) => parseMajorAmount(row.amount, currency));
  if (amounts.some((amount) => amount <= 0))
    throw new Error("Every amount must be greater than zero.");
  const allocatedMinor = sumMinor(amounts);
  const totalMinor = parseMajorAmount(total, currency);
  return {
    allocatedMinor,
    remainingMinor: totalMinor - allocatedMinor,
    splits: rows.map((row, index) => ({
      label: row.label.trim() || `Person ${index + 1}`,
      amount: majorFromMinor(amounts[index]!, currency),
    })),
  };
}

/** The total shared as evenly as the currency allows; the first people take any odd cents. */
export function evenSplitMinor(totalMinor: number, people: number) {
  if (!Number.isInteger(people) || people < 2)
    throw new Error("Split between at least two people.");
  const base = Math.floor(totalMinor / people);
  const extra = totalMinor - base * people;
  return Array.from({ length: people }, (_, index) => base + (index < extra ? 1 : 0));
}

/**
 * Each person's share when items are given to people. The server works out the final amounts
 * the same way; this is the preview the cashier sees. Unassigned items count for nobody.
 */
export function itemSplitPreviewMinor(
  totalMinor: number,
  lineValuesMinor: readonly number[],
  owners: readonly (number | null)[],
  people: number,
) {
  const shares = Array.from({ length: people }, () => 0);
  if (!lineValuesMinor.some((value) => value > 0)) return shares;
  allocateInvoiceMinor(totalMinor, [...lineValuesMinor]).forEach((share, index) => {
    const owner = owners[index];
    if (owner !== null && owner !== undefined && owner < people) shares[owner]! += share;
  });
  return shares;
}
