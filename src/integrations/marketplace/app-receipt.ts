import type { NormalizedExternalOrder } from "@/integrations/types";

/**
 * What the delivery app says about an order, kept as it arrived: the app's receipt is printed
 * from this, whatever staff change on the order afterwards.
 */
export type AppReceipt = {
  app: string;
  reference: string;
  delivery: "RESTAURANT" | "APP" | "PICKUP" | "DINE_IN";
  customer: string;
  newCustomer?: boolean;
  phone?: string;
  phoneCode?: string;
  address?: string;
  addressLines?: string[];
  addressIsComplete?: boolean;
  doorNumber?: string;
  /** Opens the address on a map, where the app sends a place instead of a written address. */
  mapUrl?: string;
  handover?: string;
  instructions?: string;
  orderNote?: string;
  disposableItems?: boolean;
  /** Opens this delivery in the app on the rider's phone. */
  trackingUrl?: string;
  items: {
    name: string;
    quantity: number;
    /** Without its choices, which carry their own amounts. */
    amount: number;
    note?: string;
    choices: { group?: string; name: string; quantity: number; amount: number }[];
  }[];
  subtotal: number;
  discount: number;
  /** Each fee the customer was charged, by the app's own name for it. */
  fees: { label: string; amount: number }[];
  taxes: number;
  tip: number;
  total: number;
  /** Everything the customer paid, which can be more than the restaurant's total. */
  customerPaid: number;
  /** What the rider collects. Zero when the customer paid in the app. */
  cashDue: number;
  placedAt: string;
  /** The time slot the customer chose, for an order placed for later. */
  scheduledFor?: string;
  scheduledUntil?: string;
  readyBy?: string;
  deliverBy?: string;
};

export const APP_RECEIPT_KEY = "appReceipt";

export const appReceiptOf = (order: {
  externalSource?: { metadata: Record<string, unknown> } | undefined;
}) => order.externalSource?.metadata[APP_RECEIPT_KEY] as AppReceipt | undefined;

/** The print job of an order's receipt: one job prints at most once. */
export const appReceiptJobId = (orderId: string, copyIndex = 0) =>
  `APP_ORDER:${orderId}:${copyIndex}`;

const cents = (amount: number) => Math.round(amount * 100) / 100;

export function buildAppReceipt(order: NormalizedExternalOrder, app: string): AppReceipt {
  const { customer, delivery, pricing, payment } = order;
  const known = <T extends Record<string, unknown>>(values: T) =>
    Object.fromEntries(
      Object.entries(values).filter(([, value]) => value !== undefined && value !== ""),
    ) as { [K in keyof T]?: NonNullable<T[K]> };
  const choicesTotal = order.items.map((item) =>
    item.modifiers.reduce(
      (sum, choice) => sum + choice.unitPrice * choice.quantity * item.quantity,
      0,
    ),
  );
  // Some apps price a dish with its choices, others without: whichever adds up to the subtotal.
  const dishes = order.items.reduce((sum, item) => sum + item.total, 0);
  const extras = choicesTotal.reduce((sum, amount) => sum + amount, 0);
  const choicesIncluded =
    Math.abs(dishes - pricing.subtotal) <= Math.abs(dishes + extras - pricing.subtotal);
  return {
    app,
    reference: order.rawExternalReference ?? order.providerOrderId,
    delivery:
      order.orderType === "PICKUP"
        ? "PICKUP"
        : order.orderType === "DINE_IN"
          ? "DINE_IN"
          : delivery.providerManaged
            ? "APP"
            : "RESTAURANT",
    customer: customer.name ?? "Customer",
    ...known({
      newCustomer: customer.isNew,
      phone: customer.phone,
      phoneCode: customer.phoneCode,
      address: delivery.address,
      addressLines: delivery.addressLines,
      addressIsComplete: delivery.addressIsComplete,
      doorNumber: delivery.doorNumber,
      mapUrl: delivery.mapUrl,
      handover: delivery.handover,
      instructions: delivery.instructions,
      orderNote: order.specialInstructions,
      disposableItems: order.disposableItems,
      trackingUrl: delivery.trackingUrl,
      readyBy: order.scheduledReadyAt ?? order.estimatedReadyAt,
      deliverBy: order.deliverBy ?? order.scheduledFor,
      scheduledFor: order.scheduledFor ?? order.scheduledReadyAt,
      scheduledUntil: order.scheduledUntil,
    }),
    items: order.items.map((item, index) => {
      const choices = item.modifiers.map((choice) => ({
        ...(choice.groupName ? { group: choice.groupName } : {}),
        name: choice.name,
        quantity: choice.quantity,
        amount: cents(choice.unitPrice * choice.quantity * item.quantity),
      }));
      const withoutChoices = cents(item.total - choicesTotal[index]!);
      return {
        name: item.name,
        quantity: item.quantity,
        amount: choicesIncluded && withoutChoices >= 0 ? withoutChoices : item.total,
        ...(item.notes ? { note: item.notes } : {}),
        choices,
      };
    }),
    subtotal: pricing.subtotal,
    discount: pricing.discounts,
    fees:
      pricing.fees ??
      [
        { label: "Delivery fee", amount: pricing.deliveryFee ?? 0 },
        { label: "Service fee", amount: pricing.serviceFee ?? 0 },
      ].filter((fee) => fee.amount > 0),
    taxes: pricing.taxes,
    tip: pricing.tip ?? 0,
    total: pricing.total,
    customerPaid: pricing.customerPaid ?? pricing.total,
    cashDue: Math.max(0, payment.cashAmountDue ?? 0),
    placedAt: order.createdAt,
  };
}

/** Minutes until the app expects the food, or undefined once that time has passed. */
export function minutesUntilReady(readyBy: string | undefined, now = Date.now()) {
  const minutes = Math.ceil((Date.parse(readyBy ?? "") - now) / 60_000);
  return minutes >= 1 ? minutes : undefined;
}
