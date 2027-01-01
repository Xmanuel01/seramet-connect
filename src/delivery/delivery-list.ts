import type { TransactionOrder } from "@/lib/transaction-engine";
import { inactiveOrderStatuses } from "@/lib/financial-lifecycle";
import { orderBusinessDate } from "@/lib/orders-interface";
import { parseMajorAmount, sumMinor } from "@/payments/money";
import type { OrderChannelDefinition } from "@/platform/types";
import { readyForPickup } from "@/kitchen/ready-without-screen";
import { resolveDeliveryFulfilment } from "./delivery-model";

/** Who carries the food: the restaurant's own rider, or the delivery app's. */
export type DeliveryCarrier = "OWN_DELIVERY" | "PROVIDER_DELIVERY";

export type DeliveryRow = {
  order: TransactionOrder;
  channel: OrderChannelDefinition | undefined;
  /** The channel as the restaurant named it, such as "Uber Eats". */
  source: string;
  carrier: DeliveryCarrier;
  rider: string;
  status: string;
  /** What the customer's order came to, delivery fee included. */
  totalMinor: number;
  feeMinor: number;
  /** Held, cancelled and refunded deliveries are listed but never added to a total. */
  counted: boolean;
};

export type DeliveryTotals = {
  count: number;
  totalMinor: number;
  feeMinor: number;
  /** Held, cancelled or refunded: listed, not totalled. */
  leftOut: number;
  sources: { source: string; count: number; totalMinor: number; feeMinor: number }[];
};

/** Sold at the counter unless the order itself says it goes out. */
const counterChannels = ["DINE_IN", "TAKEAWAY", "KIOSK"];

export function deliveryChannelFor(
  channels: readonly OrderChannelDefinition[],
  value: string,
): OrderChannelDefinition | undefined {
  return channels.find((channel) =>
    [channel.id, channel.code, channel.displayName].includes(value),
  );
}

/** The order carries something only a delivery has: a fee, a destination or a rider. */
function hasDeliveryDetails({ delivery }: TransactionOrder) {
  return Boolean(
    delivery &&
    ((delivery.charge?.amountMinor ?? 0) > 0 ||
      delivery.address?.trim() ||
      delivery.doorNumber?.trim() ||
      delivery.rider?.trim() ||
      (delivery.status && delivery.status !== "UNASSIGNED")),
  );
}

/**
 * Whether an order is a delivery, and whose rider takes it. A takeaway sent out with a rider
 * is a delivery; a takeaway the customer collects is not, even when a name or phone was taken.
 */
export function deliveryCarrier(
  order: TransactionOrder,
  channel: OrderChannelDefinition | undefined,
): DeliveryCarrier | undefined {
  const fulfilment = resolveDeliveryFulfilment(order, channel);
  if (fulfilment === "PICKUP") return undefined;
  if (channel && !order.externalSource && counterChannels.includes(channel.channelType))
    return order.guestContext?.serviceMode === "DIRECT_DELIVERY" || hasDeliveryDetails(order)
      ? "OWN_DELIVERY"
      : undefined;
  if (fulfilment !== "NOT_DELIVERY") return fulfilment;
  return hasDeliveryDetails(order) ? "OWN_DELIVERY" : undefined;
}

export function deliveryStatus(order: TransactionOrder, ownDispatch: boolean) {
  if (order.status === "CANCELLED") return "Cancelled";
  if (order.status === "REFUNDED") return "Refunded";
  if (ownDispatch) {
    const status = order.delivery?.status ?? "UNASSIGNED";
    if (status === "DELIVERED") return "Delivered";
    if (status === "OUT_FOR_DELIVERY") return "Out for delivery";
    if (status === "PICKED_UP") return "Picked up";
    // A billed or paid order keeps its payment status, so its kitchen lines say whether it is ready.
    if (
      order.delivery &&
      ["BILL_REQUESTED", "AWAITING_PAYMENT", "PARTIALLY_PAID", "PAID"].includes(order.status)
    )
      return readyForPickup(order) ? "Ready for pickup" : "Preparing";
  }
  if (!ownDispatch && order.externalSource) {
    if (order.externalSource.completedAt) return "Delivered";
    if (order.externalSource.pickedUpAt) return "Out for delivery";
    if (order.status === "PAID") return "Awaiting delivery confirmation";
  }
  // An app's order is marked served when its rider takes the food.
  if (!ownDispatch && order.status === "SERVED") return "Handed to rider";
  if (order.status === "PAID") return "Awaiting delivery confirmation";
  if (order.status === "READY" || order.status === "SERVED") return "Ready for pickup";
  if (order.status === "IN_PROGRESS" || order.status === "SENT_TO_KITCHEN") return "Preparing";
  if (order.status === "HELD") return "Pending";
  return "Received";
}

/** Nothing is left for the restaurant to do. */
export const finishedDeliveryStatuses = ["Delivered", "Handed to rider", "Cancelled", "Refunded"];

/** Every delivery among these orders, newest first. The caller scopes branch and dates. */
export function deliveryRows(
  orders: readonly TransactionOrder[],
  channels: readonly OrderChannelDefinition[],
  currency: string,
): DeliveryRow[] {
  return orders
    .flatMap((order): DeliveryRow[] => {
      const channel = deliveryChannelFor(channels, order.channel);
      const carrier = deliveryCarrier(order, channel);
      if (!carrier) return [];
      const own = carrier === "OWN_DELIVERY";
      const source = channel?.displayName ?? order.channel;
      return [
        {
          order,
          channel,
          source,
          carrier,
          rider: order.delivery?.rider?.trim() || (own ? "Unassigned" : `${source} rider`),
          status: deliveryStatus(order, own),
          totalMinor: parseMajorAmount(order.total, currency),
          feeMinor: order.delivery?.charge?.amountMinor ?? 0,
          counted: !inactiveOrderStatuses.has(order.status),
        },
      ];
    })
    .sort((a, b) => b.order.createdAt.localeCompare(a.order.createdAt));
}

/** One total for the Deliveries page, end of day and Reports, so they always agree. */
export function deliveryTotals(
  rows: readonly Pick<DeliveryRow, "source" | "totalMinor" | "feeMinor" | "counted">[],
): DeliveryTotals {
  const counted = rows.filter((row) => row.counted);
  const sum = (list: typeof counted) => ({
    count: list.length,
    totalMinor: sumMinor(list.map((row) => row.totalMinor)),
    feeMinor: sumMinor(list.map((row) => row.feeMinor)),
  });
  return {
    ...sum(counted),
    leftOut: rows.length - counted.length,
    sources: [...new Set(counted.map((row) => row.source))]
      .sort((a, b) => a.localeCompare(b))
      .map((source) => ({ source, ...sum(counted.filter((row) => row.source === source)) })),
  };
}

/** One branch's deliveries for one business day, by order date like the Orders page. */
export function deliveriesOfDay(
  orders: readonly TransactionOrder[],
  scope: {
    tenantId: string;
    branchId: string;
    businessDate: string;
    timeZone: string;
    cutoffMinutes: number;
    currency: string;
    channels: readonly OrderChannelDefinition[];
  },
) {
  return deliveryRows(
    orders.filter(
      (order) =>
        order.branchId === scope.branchId &&
        (!order.tenantId || order.tenantId === scope.tenantId) &&
        orderBusinessDate(order, scope.timeZone, scope.cutoffMinutes) === scope.businessDate,
    ),
    scope.channels,
    scope.currency,
  );
}
