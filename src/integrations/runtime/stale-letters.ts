import type {
  ExternalResourceMapping,
  IntegrationDeadLetter,
  IntegrationOutbox,
} from "@/integrations/runtime/models";

/**
 * Messages that answer or follow up an app order. Once the app has cancelled the order itself
 * there is nothing left to tell it: Uber refuses them as bad requests (HTTP 400), and staff
 * would see a warning for an order that is already gone.
 */
const ORDER_FOLLOW_UPS = ["ORDER_REJECTED", "ORDER_READY", "ORDER_READY_TIME", "ORDER_CANCELLED"];

export const isOrderFollowUp = (record: Pick<IntegrationOutbox, "eventType" | "resourceType">) =>
  record.resourceType === "ORDER" && ORDER_FOLLOW_UPS.includes(record.eventType);

/** The app's own cancellation of this order has arrived (Uber spells it CANCELED). */
export function cancelledByApp(mapping: ExternalResourceMapping | null | undefined) {
  const status = String(mapping?.metadata["providerStatus"] ?? "").toUpperCase();
  return status === "CANCELLED" || status === "CANCELED";
}

export type DishChange = "availability" | "price";
export const dishChangeOf = (eventType: string): DishChange =>
  eventType === "ITEM_PRICE" ? "price" : "availability";

/** The dish and the kind of change a failed send carried, read from the message it kept. */
export function failedDishChange(
  letter: IntegrationDeadLetter,
): { externalItemId: string; change: DishChange } | undefined {
  if (letter.sourceType !== "OUTBOX" || letter.status !== "OPEN") return undefined;
  const payload = letter.originalPayload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const fields = payload as Record<string, unknown>;
  const externalItemId = fields["externalItemId"];
  if (typeof externalItemId !== "string" || !externalItemId) return undefined;
  if (typeof fields["available"] === "boolean") return { externalItemId, change: "availability" };
  if (typeof fields["price"] === "number" && "priceVersion" in fields)
    return { externalItemId, change: "price" };
  return undefined;
}

/**
 * Open dish warnings that a later confirmed send has answered: the app now holds the dish's
 * current stock or price, so the earlier failure no longer needs anyone.
 */
export function answeredDishLetters(
  letters: IntegrationDeadLetter[],
  confirmed: ReadonlyMap<string, ReadonlySet<DishChange>>,
) {
  return letters.filter((letter) => {
    const failed = failedDishChange(letter);
    return Boolean(failed && confirmed.get(failed.externalItemId)?.has(failed.change));
  });
}
