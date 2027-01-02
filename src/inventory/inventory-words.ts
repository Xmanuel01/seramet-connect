import { plainStatus } from "@/lib/plain-status";
import { QUANTITY_SCALE } from "@/inventory/quantity";

export type StockLevel = "OUT" | "LOW" | "OK";

/** Out with nothing left; low at or under the order level, when one is set. */
export function stockLevel(quantityMicro: number, orderAtMicro: number | null): StockLevel {
  if (quantityMicro <= 0) return "OUT";
  return Number(orderAtMicro ?? 0) > 0 && quantityMicro <= Number(orderAtMicro) ? "LOW" : "OK";
}

/** How much fills the store up again, once stock has reached its order level. */
export function amountToBuy({
  available,
  orderAt,
  fillTo,
}: {
  available: number;
  orderAt: number | null;
  fillTo: number | null;
}) {
  const level = Number(orderAt ?? 0);
  // With only a target set, anything under it is worth buying.
  const due = available <= 0 || level <= 0 || available <= level;
  return due ? Math.max(0, Number(fillTo ?? 0) - available) : 0;
}

export const amount = (micro: number | null | undefined, unit?: string | null) =>
  `${(Number(micro ?? 0) / QUANTITY_SCALE).toLocaleString(undefined, { maximumFractionDigits: 3 })} ${unit ?? ""}`.trim();

export const signedAmount = (micro: number, unit?: string | null) =>
  `${micro > 0 ? "+" : ""}${amount(micro, unit)}`;

/** Micro units from a typed amount, or null when it isn't a usable number. */
export function typedAmount(typed: string, { negative = false } = {}) {
  if (!typed.trim()) return null;
  const micro = Math.round(Number(typed) * QUANTITY_SCALE);
  return Number.isSafeInteger(micro) && (negative || micro >= 0) ? micro : null;
}

const movements: Record<string, string> = {
  OPENING: "Opening stock",
  PURCHASE_RECEIPT: "Delivered",
  SALE_CONSUMPTION: "Sold",
  PRODUCTION_INPUT: "Used in cooking",
  PRODUCTION_OUTPUT: "Made",
  TRANSFER_IN: "Moved in",
  TRANSFER_OUT: "Moved out",
  WASTAGE: "Wasted",
  BREAKAGE: "Broken",
  STOCK_COUNT_ADJUSTMENT: "Stock count",
  RETURN_TO_SUPPLIER: "Sent back to supplier",
  CUSTOMER_RETURN: "Customer return",
  MANUAL_ADJUSTMENT: "Corrected",
  EXPIRY: "Expired",
  STORE_ISSUE: "Given out",
  STORE_ISSUE_REVERSAL: "Put back",
};
export const movementWords = (type: string) => movements[type] ?? plainStatus(type);

export const storeTypes = [
  { value: "MAIN", label: "Main" },
  { value: "KITCHEN", label: "Kitchen" },
  { value: "BAR", label: "Bar" },
  { value: "COLD", label: "Cold room" },
  { value: "TRANSIT", label: "On the move" },
  { value: "OTHER", label: "Other" },
] as const;
export type StoreType = (typeof storeTypes)[number]["value"];
export const storeTypeWords = (type: string) =>
  storeTypes.find((row) => row.value === type)?.label ?? plainStatus(type);

type Reason = { value: string; label: string };
export const wastageReasons: readonly Reason[] = [
  { value: "SPOILAGE", label: "Spoiled" },
  { value: "EXPIRED", label: "Expired" },
  { value: "BURNT", label: "Burnt" },
  { value: "SPILLED", label: "Spilled" },
  { value: "OTHER", label: "Other" },
];
export const breakageReasons: readonly Reason[] = [
  { value: "DAMAGED", label: "Broken" },
  { value: "WORN_OUT", label: "Worn out" },
  { value: "LOST", label: "Lost" },
  { value: "OTHER", label: "Other" },
];
export const correctionReasons: readonly Reason[] = [
  { value: "COUNT_CORRECTION", label: "Counted again" },
  { value: "ENTRY_MISTAKE", label: "Typed wrong" },
  { value: "FOUND", label: "Found" },
  { value: "MISSING", label: "Missing" },
  { value: "OTHER", label: "Other" },
];
export const countReasons: readonly Reason[] = [
  { value: "COUNT_CORRECTION", label: "Count correction" },
  { value: "WASTAGE_NOT_LOGGED", label: "Wastage not recorded" },
  { value: "RECEIVING_ERROR", label: "Delivery entered wrong" },
  { value: "PORTION_VARIANCE", label: "Portions too big or small" },
  { value: "DAMAGE_OR_BREAKAGE", label: "Damaged or broken" },
  { value: "OTHER_VERIFIED", label: "Other reason" },
];
/** Codes typed before these choices existed still read as words. */
export const reasonWords = (reasons: readonly Reason[], code: string | null | undefined) =>
  code ? (reasons.find((row) => row.value === code)?.label ?? plainStatus(code)) : "";

/** A short code from a name, for records that need one. */
export const codeFrom = (name: string) =>
  name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

/** The same words at the start of a line. */
export const dayWords = (value: string | null | undefined) => {
  const words = whenWords(value);
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** "today 10:20", "yesterday", then the date. */
export function whenWords(value: string | null | undefined, now = new Date()) {
  if (!value) return "";
  const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = new Date(dayOnly ? `${value}T12:00:00` : value);
  if (Number.isNaN(date.getTime())) return value;
  const start = (day: Date) => new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const days = Math.round((start(now) - start(date)) / 86_400_000);
  if (days === 0)
    return dayOnly
      ? "today"
      : `today ${date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
  if (days === 1) return "yesterday";
  return date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}
