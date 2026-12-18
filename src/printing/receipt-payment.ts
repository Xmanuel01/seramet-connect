import { templateSchema, type Templates } from "./template-rows";
/**
 * How customers pay a branch by M-Pesa, printed below the grand total on
 * receipts, bills and invoices. Each branch keeps its own: one restaurant can have a different
 * till per location. Stored in the branch's metadata as `receiptPayment`.
 */
export type { PrintTypography } from "../../printing-core/rich-render.mjs";
import type { PrintTypography } from "../../printing-core/rich-render.mjs";

export const defaultTypography: PrintTypography = { family: "Roboto", size: "normal", spacing: 2 };

export type ReceiptContact = {
  templates?: Templates;
  typography?: PrintTypography;
  location: string;
  phone: string;
  socials: string[];
};

export function readReceiptContact(metadata: unknown): ReceiptContact {
  const value = (metadata as { receiptContact?: Partial<ReceiptContact> } | undefined)
    ?.receiptContact;
  const line = (raw: unknown) =>
    typeof raw === "string" ? raw.replace(/\p{Cc}/gu, " ").trim() : "";
  const templates = templateSchema.safeParse(value?.templates);
  return {
    ...(templates.success ? { templates: templates.data } : {}),
    typography: {
      family: value?.typography?.family === "Classic" ? "Classic" : "Roboto",
      size:
        value?.typography?.size === "small" || value?.typography?.size === "large"
          ? value.typography.size
          : "normal",
      spacing:
        value?.typography?.spacing === 1 || value?.typography?.spacing === 1.5
          ? value.typography.spacing
          : 2,
    },
    location: line(value?.location),
    phone: line(value?.phone),
    socials: Array.isArray(value?.socials)
      ? value.socials.map(line).filter(Boolean).slice(0, 3)
      : [],
  };
}

export const receiptPaymentMethods = ["TILL", "PAYBILL", "POCHI"] as const;
export type ReceiptPaymentMethod = (typeof receiptPaymentMethods)[number];

export type ReceiptPaymentDetails = {
  method: ReceiptPaymentMethod;
  /** Till or paybill number, or the Pochi la Biashara phone number. */
  number: string;
  /** Paybill account number customers enter. */
  accountNumber?: string;
};

export const receiptPaymentLabels: Record<ReceiptPaymentMethod, string> = {
  TILL: "Buy Goods till",
  PAYBILL: "Paybill",
  POCHI: "Pochi la Biashara",
};

const shortcode = /^\d{5,7}$/;
const account = /^[A-Za-z0-9][A-Za-z0-9 .\-/]{0,23}$/;

/** A Kenyan mobile number as 07xx xxx xxx, or undefined when it isn't one. */
export function kenyanMobile(value: string) {
  const digits = value.replace(/[\s-]/g, "");
  const match = /^(?:\+?254|0)([17]\d{8})$/.exec(digits);
  if (!match) return undefined;
  const local = `0${match[1]}`;
  return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`;
}

/**
 * Checks what a manager entered and returns the details to store, or a plain message saying
 * what to fix.
 */
export function normalizeReceiptPayment(input: {
  method: string;
  number?: string;
  accountNumber?: string;
}): { ok: true; details: ReceiptPaymentDetails } | { ok: false; message: string } {
  const number = (input.number ?? "").trim();
  if (input.method === "TILL" || input.method === "PAYBILL") {
    if (!shortcode.test(number)) {
      return {
        ok: false,
        message: `Enter the ${input.method === "TILL" ? "till" : "paybill"} number: 5 to 7 digits.`,
      };
    }
    if (input.method === "TILL") return { ok: true, details: { method: "TILL", number } };
    const accountNumber = (input.accountNumber ?? "").trim();
    if (!account.test(accountNumber)) {
      return { ok: false, message: "Enter the account number customers should use." };
    }
    return { ok: true, details: { method: "PAYBILL", number, accountNumber } };
  }
  if (input.method === "POCHI") {
    const phone = kenyanMobile(number);
    if (!phone) return { ok: false, message: "Enter the Pochi la Biashara phone number." };
    return { ok: true, details: { method: "POCHI", number: phone } };
  }
  return { ok: false, message: "Choose how customers pay you by M-Pesa." };
}

/** The stored details, or undefined when the branch has none or they are not valid. */
export function readReceiptPayment(metadata: unknown): ReceiptPaymentDetails | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const value = (metadata as Record<string, unknown>)["receiptPayment"];
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const result = normalizeReceiptPayment({
    method: String(record["method"] ?? ""),
    number: typeof record["number"] === "string" ? record["number"] : "",
    ...(typeof record["accountNumber"] === "string"
      ? { accountNumber: record["accountNumber"] }
      : {}),
  });
  return result.ok ? result.details : undefined;
}

/** The lines printed below the grand total. */
export function receiptPaymentLines(details: ReceiptPaymentDetails | undefined): string[] {
  if (!details) return [];
  if (details.method === "TILL") return [`Buy Goods Till: ${details.number}`];
  if (details.method === "PAYBILL")
    return [`M-Pesa Paybill: ${details.number}`, `Account: ${details.accountNumber ?? ""}`];
  return [`Pochi la Biashara: ${details.number}`];
}
