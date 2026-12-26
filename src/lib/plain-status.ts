/**
 * Plain words for the status codes stored on orders, invoices and payments, so staff never
 * see raw codes such as SENT_TO_KITCHEN or PROVIDER_RECEIVABLE.
 */
const words: Record<string, string> = {
  OPEN: "Open",
  HELD: "On hold",
  SENT_TO_KITCHEN: "Sent to kitchen",
  IN_PROGRESS: "Being prepared",
  PREPARING: "Being prepared",
  READY: "Ready",
  SERVED: "Served",
  BILL_REQUESTED: "Bill requested",
  AWAITING_PAYMENT: "Waiting for payment",
  PARTIALLY_PAID: "Part paid",
  PARTIAL: "Part paid",
  PAID: "Paid",
  UNPAID: "Not paid",
  PENDING: "Waiting to confirm",
  PROVIDER_RECEIVABLE: "App to pay",
  CANCELLED: "Cancelled",
  REFUNDED: "Refunded",
  VOID: "Voided",
  SPLIT: "Split",
  MERGED: "Merged",
  UNASSIGNED: "No rider yet",
  ASSIGNED: "Rider assigned",
  PICKED_UP: "Picked up",
  OUT_FOR_DELIVERY: "Out for delivery",
  DELIVERED: "Delivered",
  NEW: "New",
};

const CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

/** Plain words for a status code; anything that isn't a code comes back unchanged. */
export function plainStatus(value: string): string {
  const trimmed = value.trim();
  if (!CODE.test(trimmed)) return value;
  const known = words[trimmed];
  if (known) return known;
  const spaced = trimmed.replaceAll("_", " ").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
