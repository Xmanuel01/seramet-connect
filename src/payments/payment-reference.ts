import { normalizedCode } from "@/payments/mpesa-matching";
import type { PaymentMethodDefinition } from "@/platform/types";

/** A payment code the cashier has to correct; its message is shown to them as it is. */
export class PaymentReferenceError extends Error {}

/** Every Safaricom M-Pesa receipt is ten letters and digits, such as TLU4K2X9QP. */
const MPESA_RECEIPT = /^(?=.*[A-Z])[A-Z0-9]{10}$/;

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
  return MPESA_RECEIPT.test(normalizedCode(reference))
    ? null
    : "Type the full M-Pesa code from the message. It has 10 letters and numbers.";
}
