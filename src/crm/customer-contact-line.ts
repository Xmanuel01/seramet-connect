import type { CustomerSummary } from "@/crm/types";
import { formatMoney } from "@/lib/currency";
import { majorFromMinor } from "@/payments/money";

/** "Delivery KSh 250", or nothing when no amount is saved. */
export function savedDeliveryAmount(
  delivery: CustomerSummary["delivery"],
  currency: string,
): string | undefined {
  const amount = delivery?.deliveryAmountMinor;
  return amount === undefined
    ? undefined
    : `Delivery ${formatMoney(majorFromMinor(amount, currency), currency)}`;
}

/** Phone, location, door and delivery amount on one line, as customer searches show them. */
export function customerContactLine(
  customer: Pick<CustomerSummary, "phone" | "delivery">,
  currency: string,
) {
  return [
    customer.phone,
    customer.delivery?.address,
    customer.delivery?.doorNumber,
    savedDeliveryAmount(customer.delivery, currency),
  ]
    .filter(Boolean)
    .join(" · ");
}
