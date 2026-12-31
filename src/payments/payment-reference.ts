import { normalizedCode } from "@/payments/mpesa-matching";
import type { PaymentMethodDefinition } from "@/platform/types";

/** A payment code the cashier has to correct; its message is shown to them as it is. */
export class PaymentReferenceError extends Error {}

/**
 * The least a cashier types for an M-Pesa payment: the last three characters of the code (owner
 * decision, 2026-12-31). A busy till has no time for all ten, and longer codes are accepted too.
 */
export const SHORTEST_MPESA_CODE = 3;

/** Shorter than this, a code is only the end of one, and another payment can end the same way. */
const WHOLE_CODE_LENGTH = 6;
const SHORT_CODE_MS = 24 * 60 * 60 * 1_000;

/**
 * Whether a code used by an earlier payment is still refused. Always for a whole code, and for
 * any other method's reference. The last few characters of an M-Pesa code come round again by
 * chance, so they are only refused within a day.
 */
export function codeStillTaken(
  method: Pick<PaymentMethodDefinition, "code" | "displayName" | "category">,
  code: string,
  usedAt: string,
  paidAt: string,
) {
  if (!isMpesaMethod(method) || normalizedCode(code).length >= WHOLE_CODE_LENGTH) return true;
  return Math.abs(Date.parse(paidAt) - Date.parse(usedAt)) < SHORT_CODE_MS;
}

export function isMpesaMethod(
  method: Pick<PaymentMethodDefinition, "code" | "displayName" | "category">,
) {
  return (
    method.category === "DIGITAL_WALLET" &&
    [method.code, method.displayName].some((name) => normalizedCode(name).includes("MPESA"))
  );
}

/** What is wrong with a code typed for an M-Pesa payment, or null. */
export function mpesaReferenceProblem(
  method: Pick<PaymentMethodDefinition, "code" | "displayName" | "category">,
  reference: string | undefined,
) {
  if (!isMpesaMethod(method) || !reference?.trim()) return null;
  return normalizedCode(reference).length >= SHORTEST_MPESA_CODE
    ? null
    : `Type at least the last ${SHORTEST_MPESA_CODE} characters of the M-Pesa code.`;
}
