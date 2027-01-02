import { describe, expect, it } from "vitest";
import type { IntegrationDeadLetter } from "@/integrations/runtime/models";
import {
  answeredDishLetters,
  cancelledByApp,
  failedDishChange,
  isOrderFollowUp,
  type DishChange,
} from "@/integrations/runtime/stale-letters";

const letter = (
  originalPayload: unknown,
  overrides: Partial<IntegrationDeadLetter> = {},
): IntegrationDeadLetter => ({
  id: "letter",
  tenantId: "tenant",
  connectionId: "connection",
  providerId: "provider",
  sourceType: "OUTBOX",
  sourceId: "outbox",
  originalPayload,
  error: "Provider rate limit reached",
  attemptCount: 4,
  correlationId: "correlation",
  status: "OPEN",
  createdAt: "2027-01-01T09:00:00.000Z",
  ...overrides,
});

describe("warnings a later send has answered", () => {
  it("reads which dish and which change a failed send carried", () => {
    expect(failedDishChange(letter({ externalItemId: "00081", available: true }))).toEqual({
      externalItemId: "00081",
      change: "availability",
    });
    expect(
      failedDishChange(letter({ externalItemId: "00081", price: 650, priceVersion: "v1" })),
    ).toEqual({ externalItemId: "00081", change: "price" });
    // An order answer, an inbound event or a letter already closed is never a dish warning.
    expect(failedDishChange(letter({ reason: "ITEM_MAPPING_ERROR" }))).toBeUndefined();
    expect(
      failedDishChange(
        letter({ externalItemId: "00081", available: true }, { sourceType: "EVENT" }),
      ),
    ).toBeUndefined();
    expect(
      failedDishChange(
        letter({ externalItemId: "00081", available: true }, { status: "RESOLVED" }),
      ),
    ).toBeUndefined();
  });

  it("matches only the dish and the kind of change that was confirmed", () => {
    const stock = letter({ externalItemId: "a", available: false }, { id: "stock" });
    const price = letter({ externalItemId: "a", price: 1, priceVersion: "v" }, { id: "price" });
    const other = letter({ externalItemId: "b", available: true }, { id: "other" });
    const confirmed = new Map<string, Set<DishChange>>([["a", new Set(["availability"])]]);
    expect(answeredDishLetters([stock, price, other], confirmed).map((row) => row.id)).toEqual([
      "stock",
    ]);
  });

  it("knows an order the app has cancelled, in either spelling", () => {
    const mapping = (providerStatus?: string) =>
      ({ metadata: providerStatus ? { providerStatus } : {} }) as never;
    expect(cancelledByApp(mapping("CANCELLED"))).toBe(true);
    expect(cancelledByApp(mapping("canceled"))).toBe(true);
    expect(cancelledByApp(mapping("RECEIVED"))).toBe(false);
    expect(cancelledByApp(null)).toBe(false);
    expect(isOrderFollowUp({ eventType: "ORDER_READY", resourceType: "ORDER" })).toBe(true);
    expect(isOrderFollowUp({ eventType: "ORDER_ACCEPTED", resourceType: "ORDER" })).toBe(false);
  });
});
