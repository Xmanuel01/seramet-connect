import { parseMajorAmount, sumMinor } from "@/payments/money";
import { QUANTITY_SCALE, quantityCostMinor } from "@/inventory/quantity";

/**
 * The rows `invoice_lines` holds for one invoice (a POS bill). Menu profitability, theoretical
 * stock usage and complaint-to-order links read them, so every bill must have them.
 *
 * Amounts follow the invoice's components: tax is added on top of the line prices and any
 * discount comes off them. Each line carries its share of both, so that `amount - tax` is the
 * line's net sales and the lines add up to the invoice exactly.
 */
export type InvoiceLineRow = {
  id: string;
  orderId: string | null;
  description: string;
  quantityMinor: number;
  unitPriceMinor: number;
  taxMinor: number;
  amountMinor: number;
  payload: { lineId: string; productId?: string; category?: string };
};

type Record_ = Record<string, unknown>;
const isRecord = (value: unknown): value is Record_ =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const finite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Splits `total` across `weights` in proportion; the rounding remainder goes to the largest. */
export function allocateMinor(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((acc, weight) => acc + weight, 0);
  if (total === 0 || sum <= 0) return weights.map(() => 0);
  const shares = weights.map((weight) => Math.floor((total * weight) / sum));
  const remainder = total - shares.reduce((acc, share) => acc + share, 0);
  if (remainder !== 0) {
    let largest = 0;
    weights.forEach((weight, index) => {
      if (weight > weights[largest]!) largest = index;
    });
    shares[largest]! += remainder;
  }
  return shares;
}

export function invoiceLineRows(
  invoiceId: string,
  payload: Record_,
  currency: string,
): InvoiceLineRow[] {
  const lines = Array.isArray(payload["lines"]) ? payload["lines"].filter(isRecord) : [];
  const orderIds = Array.isArray(payload["orderIds"])
    ? payload["orderIds"].map(text).filter((id): id is string => Boolean(id))
    : [];
  const components = isRecord(payload["financialComponents"]) ? payload["financialComponents"] : {};
  const taxMinor =
    finite(components["taxMinor"]) ?? parseMajorAmount(finite(payload["tax"]) ?? 0, currency);
  const discountsMinor = finite(components["discountsMinor"]) ?? 0;

  const priced = lines.flatMap((line, index) => {
    const quantity = finite(line["quantity"]);
    const unitPrice = finite(line["unitPrice"]);
    if (quantity === undefined || quantity <= 0 || unitPrice === undefined || unitPrice < 0)
      return [];
    const quantityMinor = Math.round(quantity * QUANTITY_SCALE);
    const unitPriceMinor = parseMajorAmount(unitPrice, currency);
    return [
      {
        line,
        index,
        quantityMinor,
        unitPriceMinor,
        grossMinor: quantityCostMinor(quantityMinor, unitPriceMinor),
      },
    ];
  });
  const gross = priced.map((row) => row.grossMinor);
  const discounts = allocateMinor(Math.min(discountsMinor, sumMinor(gross)), gross);
  const nets = gross.map((value, index) => value - discounts[index]!);
  const taxes = allocateMinor(taxMinor, nets);

  return priced.map((row, index) => {
    const lineId = text(row.line["id"]) ?? String(row.index + 1);
    const productId = text(row.line["productId"]);
    const category = text(row.line["category"]);
    return {
      id: `${invoiceId}:${lineId}`,
      orderId: text(row.line["sourceOrderId"]) ?? (orderIds.length === 1 ? orderIds[0]! : null),
      description: text(row.line["name"]) ?? "Item",
      quantityMinor: row.quantityMinor,
      unitPriceMinor: row.unitPriceMinor,
      taxMinor: taxes[index]!,
      amountMinor: nets[index]! + taxes[index]!,
      payload: {
        lineId,
        ...(productId ? { productId } : {}),
        ...(category ? { category } : {}),
      },
    };
  });
}
