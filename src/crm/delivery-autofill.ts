import type { PosCustomerIdentity } from "@/crm/pos-customer-link";
import type { DeliveryCharge, DeliverySettings } from "@/delivery/delivery-charge";

export type DeliveryFields = {
  name: string;
  phone: string;
  address: string;
  doorNumber: string;
  charge: DeliveryCharge | undefined;
};

/** The saved delivery amount as this channel allows it: typed freely, or one of its rates. */
export function savedDeliveryCharge(
  settings: DeliverySettings | undefined,
  branchId: string,
  amountMinor: number | undefined,
): DeliveryCharge | undefined {
  if (amountMinor === undefined || settings?.fulfilment !== "RESTAURANT") return undefined;
  if (settings.allowOrderAmount)
    return { source: "ORDER", amountMinor, beneficiary: settings.beneficiary };
  const matching = settings.rates.filter(
    (rate) =>
      rate.amountMinor === amountMinor &&
      (!rate.branchIds.length || rate.branchIds.includes(branchId)),
  );
  // Two areas can share a price; the cashier then chooses.
  const rate = matching.length === 1 ? matching[0] : undefined;
  return rate
    ? { source: "RATE", rateId: rate.id, amountMinor, beneficiary: settings.beneficiary }
    : undefined;
}

/**
 * The delivery form after a saved customer is picked. Their name and phone replace what was
 * typed to find them. An address the cashier typed for this order is kept, and then the saved
 * door number and amount, which belong to the saved address, are not mixed into it. Anything
 * filled in from a previously picked customer is replaced, never left behind.
 */
export function fillFromCustomer(
  current: DeliveryFields,
  previous: DeliveryFields | null,
  customer: PosCustomerIdentity,
  settings: DeliverySettings | undefined,
  branchId: string,
): DeliveryFields {
  const typed = (field: "phone" | "address" | "doorNumber") => {
    const value = current[field].trim();
    return value && value !== previous?.[field] ? value : "";
  };
  const saved = customer.delivery;
  const typedAddress = typed("address");
  const useSaved = !typedAddress || same(typedAddress, saved?.address);
  const typedCharge =
    current.charge && current.charge.amountMinor !== previous?.charge?.amountMinor
      ? current.charge
      : undefined;
  return {
    name: customer.displayName,
    phone: customer.phone ?? typed("phone"),
    address: typedAddress || saved?.address || "",
    doorNumber: typed("doorNumber") || (useSaved ? (saved?.doorNumber ?? "") : ""),
    charge:
      typedCharge ??
      (useSaved ? savedDeliveryCharge(settings, branchId, saved?.deliveryAmountMinor) : undefined),
  };
}

/** Whether the form still describes the picked customer, not somebody typed over them. */
export function describesCustomer(
  customer: Pick<PosCustomerIdentity, "displayName" | "phone">,
  form: { name: string; phone: string },
) {
  return (
    !form.name.trim() ||
    same(form.name, customer.displayName) ||
    Boolean(form.phone.trim() && digits(form.phone) === digits(customer.phone ?? ""))
  );
}

const same = (left: string, right: string | undefined) =>
  left.trim().toLowerCase() === (right ?? "").trim().toLowerCase();
const digits = (value: string) => value.replace(/\D/g, "");
