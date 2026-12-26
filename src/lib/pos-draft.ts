import { deliveryChargeSchema, type DeliveryCharge } from "@/delivery/delivery-charge";

export const draftPrefix = "seramet.pos.draft.v1:";
export type PosDraft = {
  lines: Record<string, number>;
  itemNotes: Record<string, string>;
  kitchenNote: string;
  activeOrderId: string | null;
  selectedTableNo: string | null;
  orderSource: string;
  customerId: string | null;
  savedAt: number;
  orderBaseline?: { revision: number; digest: string };
  /** Delivery-app details typed on the till; no customer contact details (see below). */
  appDetails?: PosAppDetails;
};
export type PosAppDetails = {
  appOrderNumber: string;
  dueOnDelivery: string;
  appReadyBy: string;
  deliveryCharge?: DeliveryCharge;
};
/** Customer name, phone and address typed on the till for an order not yet saved. */
export type PosDeliveryContact = {
  orderId: string | null;
  recipientName: string;
  address: string;
  phone: string;
  doorNumber: string;
};
export const posDraftKey = (tenant: string, branch: string, actor: string, device: string) =>
  draftPrefix + [tenant, branch, actor, device].map(encodeURIComponent).join(":");
export function readPosDraft(key: string): PosDraft | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? "null") as PosDraft | null;
    if (
      !value ||
      !Number.isFinite(value.savedAt) ||
      (value.orderBaseline &&
        (!Number.isSafeInteger(value.orderBaseline.revision) ||
          value.orderBaseline.revision < 0 ||
          !/^[a-f0-9]{64}$/.test(value.orderBaseline.digest))) ||
      Date.now() - value.savedAt > 12 * 60 * 60_000 ||
      value.savedAt > Date.now() ||
      !value.lines ||
      Object.keys(value.lines).length > 500 ||
      !Object.values(value.lines).every((n) => Number.isFinite(n) && n >= 0 && n <= 10000) ||
      !value.itemNotes ||
      Object.values(value.itemNotes).some((s) => typeof s !== "string" || s.length > 4000) ||
      typeof value.kitchenNote !== "string" ||
      value.kitchenNote.length > 4000 ||
      typeof value.orderSource !== "string" ||
      ![value.activeOrderId, value.selectedTableNo, value.customerId].every(
        (s) => s === null || typeof s === "string",
      )
    )
      return null;
    if (value.appDetails !== undefined) {
      const details = value.appDetails;
      const text = [details?.appOrderNumber, details?.dueOnDelivery, details?.appReadyBy];
      if (
        !details ||
        text.some((field) => typeof field !== "string" || field.length > 200) ||
        (details.deliveryCharge !== undefined &&
          !deliveryChargeSchema.safeParse(details.deliveryCharge).success)
      )
        delete value.appDetails;
    }
    return value;
  } catch {
    return null;
  }
}
export function writePosDraft(key: string, value: PosDraft) {
  try {
    // Allowlist, never serialize payments, credentials, customer contact details or whole component state.
    sessionStorage.setItem(
      key,
      JSON.stringify({
        lines: value.lines,
        itemNotes: value.itemNotes,
        kitchenNote: value.kitchenNote,
        activeOrderId: value.activeOrderId,
        selectedTableNo: value.selectedTableNo,
        orderSource: value.orderSource,
        customerId: value.customerId,
        savedAt: value.savedAt,
        ...(value.orderBaseline ? { orderBaseline: value.orderBaseline } : {}),
        // Left out when empty, so a cart with no app details keeps its usual fields.
        ...(value.appDetails &&
        (value.appDetails.appOrderNumber ||
          value.appDetails.dueOnDelivery ||
          value.appDetails.appReadyBy ||
          value.appDetails.deliveryCharge)
          ? {
              appDetails: {
                appOrderNumber: value.appDetails.appOrderNumber,
                dueOnDelivery: value.appDetails.dueOnDelivery,
                appReadyBy: value.appDetails.appReadyBy,
                ...(value.appDetails.deliveryCharge
                  ? { deliveryCharge: value.appDetails.deliveryCharge }
                  : {}),
              },
            }
          : {}),
      }),
    );
    return true;
  } catch {
    /* A storage-denied browser can keep the mounted in-memory draft. */
    return false;
  }
}
/**
 * Customer contact details stay in this tab's memory only, never in browser storage, so they
 * survive moving between pages but not a reload or sign-out.
 */
const deliveryContacts = new Map<string, PosDeliveryContact>();
export function readPosDeliveryContact(key: string) {
  return deliveryContacts.get(key) ?? null;
}
export function writePosDeliveryContact(key: string, contact: PosDeliveryContact) {
  if (
    contact.orderId === null &&
    !contact.recipientName &&
    !contact.address &&
    !contact.phone &&
    !contact.doorNumber
  )
    deliveryContacts.delete(key);
  else deliveryContacts.set(key, { ...contact });
}
export function clearPosDrafts() {
  deliveryContacts.clear();
  try {
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith(draftPrefix)) sessionStorage.removeItem(key);
  } catch {
    /* Storage is optional. */
  }
}
