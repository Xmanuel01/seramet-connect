import type {
  NormalizedExternalOrder,
  ProviderAdapter,
  StorePrepDelay,
  ProviderStoreAvailability,
} from "@/integrations/types";
import type { ProviderDefinition } from "@/platform/types";

export const testDeliveryDefinition: ProviderDefinition = {
  id: "provider-test-delivery",
  code: "TEST_DELIVERY",
  displayName: "Test Delivery Provider",
  category: "DELIVERY",
  version: "test-v1",
  capabilities: [
    "RECEIVE_ORDERS",
    "GET_ORDER",
    "RECOVER_ACTIVE_ORDERS",
    "ACCEPT_ORDER",
    "REJECT_ORDER",
    "UPDATE_ORDER_STATUS",
    "ORDER_MODIFICATIONS",
    "WEBHOOK_CONFIRMATION",
    "MARK_ORDER_READY",
    "UPDATE_READY_TIME",
    "CANCEL_ORDER",
    "SYNC_MENU",
    "SYNC_PRICES",
    "SYNC_AVAILABILITY",
    "READ_STORE_STATUS",
    "UPDATE_STORE_STATUS",
  ],
  configurationSchema: {},
  secretFields: ["webhookSecret"],
  adapterMetadata: {
    baseUrls: {
      SANDBOX: "https://sandbox.test.invalid",
      PRODUCTION: "https://production.test.invalid",
    },
    webhookBodyLimitBytes: 64_000,
  },
  enabled: true,
};

export type TestDeliveryControls = {
  failuresRemaining?: number;
  failureCode?:
    "PROVIDER_UNAVAILABLE" | "AUTHENTICATION" | "AUTHORIZATION" | "VALIDATION" | "RATE_LIMITED";
  retryAfterMs?: number;
  /** Dish updates are refused as too many, as a real provider does; orders are not. */
  dishesRateLimited?: boolean;
  acceptedOrders?: string[];
  rejectedOrders?: string[];
  readyOrders?: string[];
  cancelledOrders?: string[];
  menuSyncs?: unknown[];
  availabilitySyncs?: unknown[];
  dishCalls?: string[];
  priceSyncs?: unknown[];
  storeStatuses?: string[];
  readyTimes?: string[];
  recoverableOrders?: Array<{
    externalOrderId: string;
    providerEventId?: string;
    placedAt?: string;
    payload?: unknown;
  }>;
  ordersById?: Record<string, NormalizedExternalOrder>;
  /** Busy-mode requests the app received; `null` ended one. */
  prepDelays?: Array<StorePrepDelay | null>;
  /** Makes the app's list of held orders fail for a passing reason. */
  recoverableOrdersUnavailable?: boolean;
  /** What the app says about the store; unset means online. */
  storeAvailability?: ProviderStoreAvailability;
  storeAvailabilityReads?: string[];
};

export function createTestDeliveryAdapter(controls: TestDeliveryControls = {}): ProviderAdapter {
  const maybeFail = () => {
    if ((controls.failuresRemaining ?? 0) <= 0) return null;
    controls.failuresRemaining = (controls.failuresRemaining ?? 0) - 1;
    const code = controls.failureCode ?? "PROVIDER_UNAVAILABLE";
    return {
      ok: false as const,
      code,
      message: `Injected ${code}`,
      retryable: code === "PROVIDER_UNAVAILABLE" || code === "RATE_LIMITED",
      ...(controls.retryAfterMs ? { retryAfterMs: controls.retryAfterMs } : {}),
    };
  };
  return {
    definition: testDeliveryDefinition,
    healthCheck: async () => ({
      status: (controls.failuresRemaining ?? 0) > 0 ? "DEGRADED" : "HEALTHY",
      checkedAt: new Date().toISOString(),
      message: "Test provider health",
    }),
    verifyWebhook: (request) =>
      request.headers["x-test-signature"] === request.credentials["webhookSecret"],
    parseWebhook: async (request) => {
      const failure = maybeFail();
      if (failure) return failure;
      try {
        const payload = JSON.parse(new TextDecoder().decode(request.rawBody)) as {
          eventId?: string;
          eventType?: string;
          order?: NormalizedExternalOrder;
          storeId?: string;
          resourceId?: string;
        };
        if (!payload.eventId || !payload.eventType)
          return {
            ok: false,
            code: "VALIDATION",
            message: "Malformed test payload",
            retryable: false,
          };
        return {
          ok: true,
          value: {
            providerEventId: payload.eventId,
            eventType: payload.eventType as "ORDER_CREATED",
            ...((payload.resourceId ?? payload.order?.providerOrderId)
              ? { externalResourceId: payload.resourceId ?? payload.order?.providerOrderId }
              : {}),
            ...((payload.storeId ?? payload.order?.externalStoreId)
              ? { externalStoreId: payload.storeId ?? payload.order?.externalStoreId }
              : {}),
            payload: payload.order ?? payload,
            // Like Uber, a notification that only names the order is fetched before processing.
            ...(!payload.order && ["ORDER_CREATED", "ORDER_UPDATED"].includes(payload.eventType)
              ? { requiresOrderFetch: true }
              : {}),
          },
        };
      } catch {
        return { ok: false, code: "VALIDATION", message: "Malformed test JSON", retryable: false };
      }
    },
    normalizeIncomingOrder: async (payload) => ({
      ok: true,
      value: payload as NormalizedExternalOrder,
    }),
    getOrder: async (id) => {
      const value = controls.ordersById?.[id];
      return value
        ? { ok: true, value }
        : { ok: false, code: "VALIDATION", message: `No test order ${id}`, retryable: false };
    },
    // A test order marked `dueNotice` stands for Uber's orders.notification of a scheduled order.
    isScheduledOrderDueNotice: (payload) =>
      (payload as { dueNotice?: unknown } | undefined)?.dueNotice === true,
    recoverActiveOrders: async () =>
      controls.recoverableOrdersUnavailable
        ? {
            ok: false,
            code: "PROVIDER_UNAVAILABLE",
            message: "Order list unavailable",
            retryable: true,
          }
        : { ok: true, value: controls.recoverableOrders ?? [] },
    acceptOrder: async (id) => {
      const failure = maybeFail();
      if (failure) return failure;
      (controls.acceptedOrders ??= []).push(id);
      return { ok: true, value: { accepted: true } };
    },
    rejectOrder: async (id) => {
      (controls.rejectedOrders ??= []).push(id);
      return { ok: true, value: { rejected: true } };
    },
    markOrderReady: async (id) => {
      (controls.readyOrders ??= []).push(id);
      return { ok: true, value: { ready: true } };
    },
    updateReadyTime: async (_id, readyAt) => {
      (controls.readyTimes ??= []).push(readyAt);
      return { ok: true, value: { readyAt } };
    },
    cancelOrder: async (id) => {
      (controls.cancelledOrders ??= []).push(id);
      return { ok: true, value: { cancelled: true } };
    },
    syncMenu: async (menu) => {
      const failure = maybeFail();
      if (failure) return failure;
      (controls.menuSyncs ??= []).push(menu);
      return { ok: true, value: { synced: true } };
    },
    syncAvailability: async (availability) => {
      (controls.dishCalls ??= []).push(availability.externalItemId);
      if (controls.dishesRateLimited)
        return { ok: false, code: "RATE_LIMITED", message: "Too many requests", retryable: true };
      const failure = maybeFail();
      if (failure) return failure;
      (controls.availabilitySyncs ??= []).push(availability);
      return { ok: true, value: { synced: true } };
    },
    updateItemPrice: async (item) => {
      const failure = maybeFail();
      if (failure) return failure;
      (controls.priceSyncs ??= []).push(item);
      return { ok: true, value: { synced: true } };
    },
    getStoreStatus: async () => ({ ok: true, value: { status: "OPEN" } }),
    setStorePrepDelay: async (_id, delay) => {
      const failure = maybeFail();
      if (failure) return failure;
      (controls.prepDelays ??= []).push(delay);
      return { ok: true, value: { delayed: Boolean(delay) } };
    },
    getStoreAvailability: async (storeId) => {
      controls.storeAvailabilityReads?.push(storeId);
      return { ok: true, value: controls.storeAvailability ?? { online: true } };
    },
    setStoreStatus: async (_id, status) => {
      (controls.storeStatuses ??= []).push(status);
      return { ok: true, value: { status } };
    },
  };
}
