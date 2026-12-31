import { parseMajorAmount } from "@/payments/money";
import type { CustomerCreateInput } from "./types";

export function customerSearchPath(input: {
  query: string;
  cursor?: string | null;
  branchId: string;
  isAllBranches: boolean;
  limit?: number;
}) {
  const params = new URLSearchParams({ limit: String(input.limit ?? 30) });
  if (input.query.trim()) params.set("query", input.query.trim());
  if (input.cursor) params.set("cursor", input.cursor);
  if (!input.isAllBranches) {
    if (!input.branchId) throw new Error("Select a branch before searching customers");
    params.set("branchId", input.branchId);
  }
  return `/api/seramet/crm/customers?${params.toString()}`;
}

export function customerCreatePayload(input: {
  displayName: string;
  phone: string;
  email: string;
  accountType: "INDIVIDUAL" | "CORPORATE";
  companyName: string;
  branchId: string;
  isAllBranches: boolean;
  /** KRA PIN (or another tax number); optional. */
  taxPin?: string;
  location?: string;
  /** As typed, in the restaurant's currency. */
  deliveryAmount?: string;
  currency?: string;
}): CustomerCreateInput {
  const displayName = input.displayName.trim();
  const companyName = input.companyName.trim();
  if (!displayName || displayName.length > 160) {
    throw new Error("Enter a customer name of at most 160 characters");
  }
  if (input.accountType === "CORPORATE" && !companyName) {
    throw new Error("Enter the company's name");
  }
  if (!input.isAllBranches && !input.branchId) {
    throw new Error("Select a branch before creating the customer");
  }
  const deliveryAmountMinor = deliveryAmountOf(input.deliveryAmount, input.currency);
  return {
    displayName,
    accountType: input.accountType,
    ...(input.phone.trim() ? { phone: input.phone.trim() } : {}),
    ...(input.email.trim() ? { email: input.email.trim() } : {}),
    ...(input.taxPin?.trim() ? { taxIdentifier: input.taxPin.trim().toUpperCase() } : {}),
    ...(input.location?.trim() ? { location: input.location.trim() } : {}),
    ...(deliveryAmountMinor !== undefined ? { deliveryAmountMinor } : {}),
    ...(input.accountType === "CORPORATE" ? { companyName } : {}),
    ...(!input.isAllBranches ? { preferredBranchId: input.branchId } : {}),
    createdSource: "SERAMET_CRM_UI",
  };
}

function deliveryAmountOf(typed: string | undefined, currency: string | undefined) {
  if (!typed?.trim()) return undefined;
  if (!currency) throw new Error("Delivery amount needs a currency");
  try {
    const minor = parseMajorAmount(typed.trim(), currency);
    if (minor >= 0) return minor;
  } catch {
    // Reported below in the cashier's words.
  }
  throw new Error("Enter the delivery amount as a number, such as 250");
}
