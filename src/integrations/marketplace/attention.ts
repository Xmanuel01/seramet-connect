import { BOOKING_KEY } from "@/integrations/marketplace/accepted-order-booking";
import { appReceiptOf, minutesUntilReady } from "@/integrations/marketplace/app-receipt";
import { parseMarketplaceConnectionConfig } from "@/integrations/marketplace/types";
import type { TransactionState } from "@/lib/transaction-engine";
import type { ConfigurationRepository } from "@/platform/repositories/configuration-repository";
import type { D1Database } from "@/server/database/d1";

/** An app order that needs someone at the till: to answer it, or to send it to the kitchen. */
export type WaitingAppOrder = {
  id: string;
  reference: string;
  app: string;
  step: "ANSWER" | "SEND";
  /** The answer already given: still on its way, or not confirmed by the app. */
  answer?: { decision: "ACCEPT" | "REJECT"; state: "SENDING" | "FAILED" };
  customer: string;
  note?: string;
  items: { name: string; quantity: number; note?: string }[];
  total: number;
  receivedAt: string;
  scheduledFor?: string;
  scheduledUntil?: string;
  /** When a scheduled order goes to the till's cart for the kitchen, and must be ready. */
  scheduledReleaseAt?: string;
  scheduledReadyAt?: string;
  /** When the app expects the food, which sets the preparation time. */
  readyBy?: string;
  /** Where the restaurant's rider takes it, and until when. */
  deliverTo?: string;
  deliverBy?: string;
  prepMinutes: number;
  maximumPrepMinutes: number;
  canAccept: boolean;
  canReject: boolean;
};

type Order = TransactionState["orders"][number];

/** Imported from an app that is still waiting to hear whether the restaurant takes it. */
export const awaitsAppAnswer = (order: Pick<Order, "status" | "externalSource">) =>
  order.status === "HELD" &&
  Boolean(order.externalSource) &&
  !order.externalSource!.metadata["acceptanceConfirmedAt"];
/** Databases limit the values in one query; far more orders than this never wait at once. */
const MAX_LOOKUPS = 90;
const awaitsKitchen = (order: Order) =>
  order.status === "OPEN" && Boolean(order.externalSource!.metadata[BOOKING_KEY]);

export async function waitingAppOrders(
  db: D1Database | undefined,
  configuration: ConfigurationRepository,
  state: TransactionState,
  tenantId: string,
  branchId: string,
): Promise<WaitingAppOrder[]> {
  const orders = state.orders.filter(
    (order) =>
      order.branchId === branchId &&
      order.externalSource &&
      (awaitsAppAnswer(order) || awaitsKitchen(order)),
  );
  if (!orders.length) return [];
  const ids = orders
    .filter(awaitsAppAnswer)
    .map((order) => order.externalSource!.externalOrderId)
    .slice(0, MAX_LOOKUPS);
  const answers =
    db && ids.length
      ? ((
          await db
            .prepare(
              `SELECT connection_id,resource_id,event_type,status FROM integration_outbox
               WHERE tenant_id=? AND event_type IN ('ORDER_ACCEPTED','ORDER_REJECTED')
                 AND resource_id IN (${ids.map(() => "?").join(",")})
               ORDER BY created_at DESC`,
            )
            .bind(tenantId, ...ids)
            .all<{
              connection_id: string;
              resource_id: string;
              event_type: string;
              status: string;
            }>()
        ).results ?? [])
      : [];
  const connections = configuration.listConnections(tenantId);
  const providers = configuration.listProviders();
  return orders
    .map((order): WaitingAppOrder => {
      const source = order.externalSource!;
      const provider = providers.find((row) => row.id === source.providerId);
      const config = parseMarketplaceConnectionConfig(
        connections.find((row) => row.id === source.connectionId)?.configuration ?? {},
      );
      const answer = answers.find(
        (row) =>
          row.connection_id === source.connectionId && row.resource_id === source.externalOrderId,
      );
      const receipt = appReceiptOf(order);
      const fromApp = source.isScheduled ? undefined : minutesUntilReady(receipt?.readyBy);
      const deliverTo =
        source.fulfilmentType === "OWN_DELIVERY"
          ? [
              receipt?.doorNumber,
              receipt?.address,
              receipt?.handover && `(${receipt.handover})`,
              receipt?.instructions,
            ]
              .filter(Boolean)
              .join(" · ")
          : "";
      const can = (capability: "ACCEPT_ORDER" | "REJECT_ORDER") =>
        Boolean(provider?.capabilities.includes(capability));
      return {
        id: order.id,
        reference: source.providerDisplayReference ?? source.externalOrderId,
        app: provider?.displayName ?? order.channel,
        step: awaitsAppAnswer(order) ? "ANSWER" : "SEND",
        ...(answer && awaitsAppAnswer(order)
          ? {
              answer: {
                decision: answer.event_type === "ORDER_ACCEPTED" ? "ACCEPT" : "REJECT",
                state: ["DEAD_LETTER", "FAILED"].includes(answer.status) ? "FAILED" : "SENDING",
              },
            }
          : {}),
        customer: order.customer,
        ...(order.kitchenNote ? { note: order.kitchenNote } : {}),
        items: order.lines
          .filter((line) => line.productionStatus !== "CANCELLED")
          .map((line) => ({
            name: line.name,
            quantity: line.quantity,
            ...(line.itemNote ? { note: line.itemNote } : {}),
          })),
        total: order.total,
        receivedAt: source.receivedAt ?? order.createdAt,
        ...(source.isScheduled
          ? {
              scheduledFor: source.scheduledFor ?? source.scheduledReadyAt ?? "",
              ...(receipt?.scheduledUntil ? { scheduledUntil: receipt.scheduledUntil } : {}),
              ...(source.scheduledReadyAt ? { scheduledReadyAt: source.scheduledReadyAt } : {}),
              ...(source.scheduledReleaseAt
                ? { scheduledReleaseAt: source.scheduledReleaseAt }
                : {}),
            }
          : {}),
        ...(receipt?.readyBy && !source.isScheduled ? { readyBy: receipt.readyBy } : {}),
        ...(deliverTo ? { deliverTo } : {}),
        ...(receipt?.deliverBy ? { deliverBy: receipt.deliverBy } : {}),
        prepMinutes:
          fromApp ??
          Math.min(
            (receipt?.readyBy ? 0 : Number(source.metadata["estimatedPrepMinutes"])) ||
              config.defaultPrepMinutes,
            config.maximumPrepMinutes,
          ),
        maximumPrepMinutes: Math.max(config.maximumPrepMinutes, fromApp ?? 0),
        canAccept: can("ACCEPT_ORDER"),
        canReject: can("REJECT_ORDER"),
      };
    })
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
}
