import type { MarketplaceAdapterRuntime } from "@/integrations/delivery/adapter-runtime";
import { createMarketplaceAdapterRuntime } from "@/integrations/delivery/adapter-runtime";
import type { MarketplaceVat, NormalizedMarketplaceMenu } from "@/integrations/marketplace/types";
import {
  AuthenticationError,
  normalizeIntegrationError,
} from "@/integrations/runtime/integration-errors";
import { signInKey } from "@/integrations/runtime/token-service";
import type {
  NormalizedExternalOrder,
  ProviderAdapter,
  ProviderExecutionContext,
  ProviderOperationResult,
  ProviderStoreAvailability,
  ProviderWebhookRequest,
  StorePrepDelay,
} from "@/integrations/types";
import type { IntegrationConnection, ProviderDefinition } from "@/platform/types";
import { minorDigits } from "@/payments/money";

const uberApiBaseUrls = {
  SANDBOX: "https://test-api.uber.com",
  PRODUCTION: "https://api.uber.com",
} as const;
const uberLoginBaseUrls = {
  SANDBOX: "https://sandbox-login.uber.com",
  PRODUCTION: "https://auth.uber.com",
} as const;
const requiredScopes = [
  "eats.store",
  "eats.store.status.write",
  "eats.order",
  "eats.store.orders.read",
] as const;

export const uberEatsDefinition: ProviderDefinition = {
  id: "provider-delivery-uber-eats",
  code: "UBER_EATS",
  displayName: "Uber Eats",
  category: "DELIVERY",
  version: "eats-api-v2",
  capabilities: [
    "RECEIVE_ORDERS",
    "GET_ORDER",
    "RECOVER_ACTIVE_ORDERS",
    "ACCEPT_ORDER",
    "REJECT_ORDER",
    "CANCEL_ORDER",
    "MARK_ORDER_READY",
    "UPDATE_READY_TIME",
    "READ_STORE_STATUS",
    "UPDATE_STORE_STATUS",
    "FETCH_MENU",
    "SYNC_MENU",
    "SYNC_ITEMS",
    "SYNC_CATEGORIES",
    "SYNC_MODIFIERS",
    "SYNC_PRICES",
    "SYNC_AVAILABILITY",
    "WEBHOOK_CONFIRMATION",
    "ORDER_READY_NOTIFICATION",
    // Uber sends order.fulfillment_issues.resolved after a customer accepts a changed cart; the
    // updated order is fetched and applied through the shared order-modification path.
    "ORDER_MODIFICATIONS",
  ],
  configurationSchema: {
    uberOrderApi: { type: "string" },
    externalStoreId: { type: "string" },
    orderChannelId: { type: "string" },
    acceptancePolicy: { type: "string" },
    unmappedItemPolicy: { type: "string" },
    menuSyncMode: { type: "string" },
    availabilitySyncEnabled: { type: "boolean" },
    priceSyncEnabled: { type: "boolean" },
    storeStatusSyncEnabled: { type: "boolean" },
  },
  secretFields: ["clientId", "clientSecret", "webhookSigningSecret"],
  adapterMetadata: {
    baseUrls: uberApiBaseUrls,
    webhookBodyLimitBytes: 1_048_576,
    documentationUrl: "https://developer.uber.com/docs/eats/references/api/order_suite",
  },
  enabled: true,
};

type UberWebhook = {
  event_id?: string;
  event_type?: string;
  event_time?: number;
  meta?: { resource_id?: string; user_id?: string; status?: string };
};

export function createUberEatsAdapter(
  runtime: MarketplaceAdapterRuntime = createMarketplaceAdapterRuntime(),
): ProviderAdapter {
  const execute = <T>(
    context: ProviderExecutionContext,
    request: (accessToken: string) => Promise<T>,
  ) =>
    providerOperation(async () => {
      const key = await uberSignInKey(context);
      const token = await uberToken(runtime, context, key);
      try {
        return await request(token.accessToken);
      } catch (error) {
        // Uber drops old sign-ins early. It refused this request, so it is safe to repeat once.
        if (!(error instanceof AuthenticationError)) throw error;
        runtime.tokens.invalidate(key);
        return request((await uberToken(runtime, context, key)).accessToken);
      }
    });

  return {
    definition: uberEatsDefinition,
    healthCheck: async (connection, context) => {
      if (!context?.credentials["clientId"] || !context.credentials["clientSecret"])
        return {
          status: "CONFIG_REQUIRED",
          checkedAt: new Date().toISOString(),
          message: "Uber client credentials and approved Eats scopes are required",
        };
      const storeId = stringConfig(connection, "externalStoreId");
      if (!storeId)
        return {
          status: "CONFIG_REQUIRED",
          checkedAt: new Date().toISOString(),
          message: "A mapped Uber store is required before activation",
        };
      const result = await execute(context, (accessToken) =>
        requestUber<unknown>(
          runtime,
          context,
          "store-status",
          `/v1/delivery/store/${encodeURIComponent(storeId)}/status`,
          accessToken,
        ),
      );
      return {
        status: result.ok ? "HEALTHY" : healthStatus(result),
        checkedAt: new Date().toISOString(),
        message: result.ok ? "Uber authentication and store access verified" : result.message,
        metadata: result.ok ? { approvedScopes: [...requiredScopes] } : {},
      };
    },
    verifyWebhook: verifyUberWebhook,
    parseWebhook: async (request) => {
      const parsed = parseJson<UberWebhook>(request);
      // Store events can name only the store (meta.user_id); order events also name the order.
      const resourceId = parsed.meta?.resource_id ?? parsed.meta?.user_id;
      if (!parsed.event_id || !parsed.event_type || !resourceId)
        return failure(
          "VALIDATION",
          "Uber webhook is missing its immutable event or resource identifier",
        );
      const eventType = uberEventType(parsed.event_type);
      const store = stringConfig(request.connection, "externalStoreId");
      if (store && parsed.meta?.user_id && store !== parsed.meta.user_id)
        return failure("VALIDATION", "Uber event belongs to another store");
      return {
        ok: true,
        value: {
          providerEventId: parsed.event_id,
          eventType,
          externalResourceId: resourceId,
          ...(parsed.meta?.user_id ? { externalStoreId: parsed.meta.user_id } : {}),
          ...(parsed.event_time
            ? {
                occurredAt: new Date(
                  parsed.event_time > 10_000_000_000 ? parsed.event_time : parsed.event_time * 1000,
                ).toISOString(),
              }
            : {}),
          payload: parsed,
          requiresOrderFetch: ["ORDER_CREATED", "ORDER_UPDATED"].includes(eventType),
        },
      };
    },
    getOrder: (externalOrderId, context) =>
      execute(context, async (accessToken) => {
        const id = encodeURIComponent(externalOrderId);
        const [order, details] = await Promise.all([
          requestUber<unknown>(runtime, context, "get-order", `/v2/eats/order/${id}`, accessToken),
          // Uber's newer order adds when to deliver by, who is new and each fee by name. An order is never held
          // up or lost for want of them.
          requestUber<unknown>(
            runtime,
            context,
            "get-order-details",
            `/v1/delivery/order/${id}?expand=deliveries,payment`,
            accessToken,
            "GET",
            undefined,
            orderDetailsTimeoutMs,
          ).catch(() => undefined),
        ]);
        return details ? { ...recordValue(order), [ORDER_DETAILS]: details } : order;
      }),
    recoverActiveOrders: (externalStoreId, context) =>
      execute(context, async (accessToken) => {
        const response = await requestUber<{
          orders?: Array<{ id?: string; placed_at?: string; current_state?: string }>;
        }>(
          runtime,
          context,
          "recover-active-orders",
          `/v1/eats/stores/${encodeURIComponent(externalStoreId)}/created-orders`,
          accessToken,
        );
        return (response.orders ?? []).flatMap((order) =>
          order.id
            ? [
                {
                  externalOrderId: order.id,
                  providerEventId: `uber-recovery:${order.id}:${order.placed_at ?? "created"}`,
                  ...(order.placed_at ? { placedAt: order.placed_at } : {}),
                  payload: order,
                },
              ]
            : [],
        );
      }),
    normalizeIncomingOrder: async (payload, connection) => normalizeUberOrder(payload, connection),
    // Uber's order guide: a scheduled order is accepted on orders.scheduled.notification and
    // again on the orders.notification that follows when it is due to be cooked.
    isScheduledOrderDueNotice: (webhookPayload) =>
      Boolean(webhookPayload) &&
      typeof webhookPayload === "object" &&
      (webhookPayload as { event_type?: unknown }).event_type === "orders.notification",
    acceptOrder: (externalOrderId, _connection, context, input) =>
      context
        ? execute(context, (accessToken) =>
            requestUber(
              runtime,
              context,
              "accept-order",
              uberDecisionPath(context, externalOrderId, "accept"),
              accessToken,
              "POST",
              usesPosOrders(context)
                ? {
                    reason: input?.acceptedBy
                      ? `Accepted by ${input.acceptedBy}`
                      : "Accepted by restaurant",
                    ...(input?.estimatedReadyAt
                      ? { pickup_time: Math.floor(Date.parse(input.estimatedReadyAt) / 1000) }
                      : {}),
                  }
                : {
                    ...(input?.estimatedReadyAt
                      ? { ready_for_pickup_time: input.estimatedReadyAt }
                      : {}),
                    ...(input?.acceptedBy ? { accepted_by: input.acceptedBy } : {}),
                  },
            ),
          )
        : Promise.resolve(failure("NOT_CONFIGURED", "Uber execution context is required")),
    rejectOrder: (externalOrderId, reason, _connection, context) =>
      context
        ? execute(context, (accessToken) =>
            requestUber(
              runtime,
              context,
              "deny-order",
              uberDecisionPath(context, externalOrderId, "deny"),
              accessToken,
              "POST",
              usesPosOrders(context)
                ? {
                    reason: {
                      code: posDenyCodes[reason],
                      explanation: uberRejectionReason(reason).info,
                    },
                  }
                : { deny_reason: uberRejectionReason(reason) },
            ),
          )
        : Promise.resolve(failure("NOT_CONFIGURED", "Uber execution context is required")),
    cancelOrder: (externalOrderId, reason, context) =>
      execute(context, (accessToken) =>
        requestUber(
          runtime,
          context,
          "cancel-order",
          uberDecisionPath(context, externalOrderId, "cancel"),
          accessToken,
          "POST",
          usesPosOrders(context)
            ? { reason: "OTHER", details: reason }
            : {
                cancellation_reason: {
                  type: "OTHER",
                  info: reason,
                  client_error_code: "SERAMET_RESTAURANT_CANCELLED",
                },
              },
        ),
      ),
    markOrderReady: (externalOrderId, context) =>
      execute(context, (accessToken) =>
        requestUber(
          runtime,
          context,
          "mark-ready",
          `/v1/delivery/order/${encodeURIComponent(externalOrderId)}/ready`,
          accessToken,
          "POST",
          {},
        ),
      ),
    updateReadyTime: (externalOrderId, readyAt, context) =>
      execute(context, (accessToken) =>
        requestUber(
          runtime,
          context,
          "update-ready-time",
          `/v1/delivery/order/${encodeURIComponent(externalOrderId)}/update-ready-time`,
          accessToken,
          "POST",
          { ready_for_pickup_time: readyAt },
        ),
      ),
    getStoreStatus: (externalStoreId, context) =>
      execute(context, (accessToken) =>
        requestUber(
          runtime,
          context,
          "store-status",
          `/v1/delivery/store/${encodeURIComponent(externalStoreId)}/status`,
          accessToken,
        ),
      ),
    // Uber's store guide: update-store-prep-time with `delay_config` keeps the store online and
    // adds preparation time for a bounded window. The field names inside `delay_config` and their
    // units come from that guide's wording only; Uber's reference page could not be read
    // (KI-503-BUSY-MODE-BODY). A refusal shows Uber's own reason.
    setStorePrepDelay: (externalStoreId, delay, context) =>
      execute(context, (accessToken) =>
        requestUber(
          runtime,
          context,
          "update-store-prep-time",
          `/v1/delivery/store/${encodeURIComponent(externalStoreId)}/update-store-prep-time`,
          accessToken,
          "POST",
          uberPrepDelayBody(delay),
        ),
      ),
    getStoreAvailability: (externalStoreId, context) =>
      execute(context, async (accessToken) =>
        uberStoreAvailability(
          await requestUber<unknown>(
            runtime,
            context,
            "store-status",
            `/v1/delivery/store/${encodeURIComponent(externalStoreId)}/status`,
            accessToken,
          ),
        ),
      ),
    setStoreStatus: (externalStoreId, status, context, options) =>
      execute(context, (accessToken) =>
        requestUber(
          runtime,
          context,
          "update-store-status",
          `/v1/delivery/store/${encodeURIComponent(externalStoreId)}/update-store-status`,
          accessToken,
          "POST",
          status === "OPEN"
            ? { status: "ONLINE" }
            : {
                status: "OFFLINE",
                // Uber reopens the store at this time. With none chosen it stays closed until
                // someone opens it, so the date is far off.
                is_offline_until: new Date(
                  options?.resumeAt ?? Date.now() + 365 * 24 * 60 * 60 * 1000,
                ).toISOString(),
                reason:
                  status === "PAUSED" ? "Store temporarily paused" : "Store temporarily closed",
              },
        ),
      ),
    getMenu: (context) => {
      const storeId = stringConfig(context.connection, "externalStoreId");
      if (!storeId) return Promise.resolve(failure("VALIDATION", "Uber store ID is required"));
      return execute(context, (accessToken) =>
        requestUber(
          runtime,
          context,
          "get-menu",
          `/v2/eats/stores/${encodeURIComponent(storeId)}/menus`,
          accessToken,
        ),
      );
    },
    menuProblem: uberMenuProblem,
    syncMenu: (menu, _connection, context) =>
      context
        ? execute(context, (accessToken) =>
            requestUber(
              runtime,
              context,
              "upload-menu",
              `/v2/eats/stores/${encodeURIComponent(menu.storeId)}/menus`,
              accessToken,
              "PUT",
              serializeUberMenu(menu),
            ),
          )
        : Promise.resolve(failure("NOT_CONFIGURED", "Uber execution context is required")),
    syncAvailability: (availability, _connection, context) =>
      context
        ? execute(context, (accessToken) =>
            requestUber(
              runtime,
              context,
              "item-availability",
              `/v2/eats/stores/${encodeURIComponent(requiredStoreId(context.connection))}/menus/items/${encodeURIComponent(availability.externalItemId)}`,
              accessToken,
              "POST",
              {
                suspension_info: availability.available
                  ? { suspension: null, overrides: [] }
                  : {
                      suspension: { suspend_until: 4_102_444_799 },
                      overrides: [],
                    },
              },
            ),
          )
        : Promise.resolve(failure("NOT_CONFIGURED", "Uber execution context is required")),
    updateItemPrice: (item, context) =>
      execute(context, (accessToken) =>
        requestUber(
          runtime,
          context,
          "item-price",
          `/v2/eats/stores/${encodeURIComponent(requiredStoreId(context.connection))}/menus/items/${encodeURIComponent(item.externalItemId)}`,
          accessToken,
          "POST",
          {
            price_info: { price: Math.round(item.price * currencyMinorUnitFactor(item.currency)) },
          },
        ),
      ),
  };
}

// Never replay a decision against another API family on timeout.
function usesPosOrders(context: ProviderExecutionContext) {
  return context.connection.configuration["uberOrderApi"] === "EATS_POS";
}

function uberDecisionPath(
  context: ProviderExecutionContext,
  orderId: string,
  action: "accept" | "deny" | "cancel",
) {
  const id = encodeURIComponent(orderId);
  return usesPosOrders(context)
    ? `/v1/eats/orders/${id}/${action === "cancel" ? action : action + "_pos_order"}`
    : `/v1/delivery/order/${id}/${action}`;
}

const posDenyCodes: Record<Parameters<typeof uberRejectionReason>[0], string> = {
  ITEM_UNAVAILABLE: "ITEM_AVAILABILITY",
  STORE_CLOSED: "STORE_CLOSED",
  ITEM_MAPPING_ERROR: "MISSING_ITEM",
  PRICE_MISMATCH: "PRICING",
  INVALID_ORDER: "MISSING_INFO",
  CAPACITY: "CAPACITY",
  TECHNICAL_FAILURE: "POS_NOT_READY",
  OTHER: "OTHER",
};

const uberSignInKey = (context: ProviderExecutionContext) =>
  signInKey([
    context.connection.providerId,
    context.connection.environment,
    context.credentials["clientId"] ?? "",
    context.credentials["clientSecret"] ?? "",
    ...requiredScopes,
  ]);

async function uberToken(
  runtime: MarketplaceAdapterRuntime,
  context: ProviderExecutionContext,
  key: string,
) {
  return runtime.tokens.getValidToken(key, async () => {
    const clientId = context.credentials["clientId"];
    const clientSecret = context.credentials["clientSecret"];
    if (!clientId || !clientSecret) throw new Error("Uber client credentials are missing");
    // Official operation: OAuth 2.0 client-credentials token, Uber Eats authentication guide.
    const response = await runtime.http.request<{
      access_token: string;
      expires_in: number;
      token_type?: string;
      scope?: string;
    }>({
      tenantId: context.connection.tenantId,
      ...(context.connection.branchId ? { branchId: context.connection.branchId } : {}),
      connectionId: context.connection.id,
      providerId: context.connection.providerId,
      environment: context.connection.environment,
      operation: "oauth-token",
      correlationId: context.correlationId,
      baseUrls: uberLoginBaseUrls,
      path: "/oauth/v2/token",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "client_credentials",
        scope: requiredScopes.join(" "),
      }).toString(),
      allowSharedEnvironmentUrl: true,
    });
    if (!response.data.access_token) throw new Error("Uber token response has no access token");
    return {
      connectionId: key,
      accessToken: response.data.access_token,
      expiresAt: new Date(Date.now() + Math.max(60, response.data.expires_in) * 1000).toISOString(),
      ...(response.data.token_type ? { tokenType: response.data.token_type } : {}),
      scopes: response.data.scope?.split(/\s+/).filter(Boolean) ?? [...requiredScopes],
    };
  });
}

async function requestUber<T>(
  runtime: MarketplaceAdapterRuntime,
  context: ProviderExecutionContext,
  operation: string,
  path: string,
  accessToken: string,
  method = "GET",
  body?: unknown,
  timeoutMs?: number,
) {
  // Official paths map to Uber Eats Order, Store and Menu API suites.
  const response = await runtime.http.request<T>({
    tenantId: context.connection.tenantId,
    ...(context.connection.branchId ? { branchId: context.connection.branchId } : {}),
    connectionId: context.connection.id,
    providerId: context.connection.providerId,
    environment: context.connection.environment,
    operation,
    correlationId: context.correlationId,
    baseUrls: uberApiBaseUrls,
    path,
    method,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
  });
  return response.data;
}

/** A ready time this far after placement means Uber is holding the order for later. */
const scheduledReadyLeadMs = 60 * 60_000;
/** Where `getOrder` puts Uber's newer form of the order, beside the one everything is read from. */
const ORDER_DETAILS = "seramet_order_details";
const orderDetailsTimeoutMs = 4_000;
/** Longer than any link Uber sends, and short enough for a code a phone can still scan. */
const longestTrackingUrl = 600;

const handoverLabels: Record<string, string> = {
  DELIVER_TO_DOOR: "Deliver to door",
  LEAVE_AT_DOOR: "Leave at door",
  CURBSIDE: "Meet outside",
};

/** Where and how the customer wants an order that the restaurant's own rider takes. */
function uberDropOff(order: unknown, details: unknown) {
  const text = (...paths: string[][]) =>
    paths
      .flatMap((path) => [stringAt(order, ...path), stringAt(details, ...path)])
      .find((value) => value?.trim())
      ?.trim();
  // `eater.delivery` is the documented place; the others were sent by older orders.
  const places = [
    ["eater", "delivery", "location"],
    ["deliveries", "0", "location"],
    ["delivery", "location"],
  ];
  const at = (...fields: string[]) =>
    text(...fields.flatMap((field) => places.map((place) => [...place, field])));
  // Keep the provider's building and street as separate receipt lines. Never use an
  // inferred address or a different customer's delivery as a fallback.
  const street = at("street_address", "formatted_address", "street_address_line_one");
  const addressLines = [
    at("business_name"),
    at("title"),
    street,
    at("street_address_line_two"),
    at("city", "locality"),
    at("postal_code"),
    at("country"),
  ]
    .filter((part): part is string => Boolean(part))
    .filter((part) => part === street || !street?.toLowerCase().startsWith(part.toLowerCase()))
    .filter(
      (part) =>
        part === street ||
        !street
          ?.toLowerCase()
          .split(",")
          .some((component) => component.trim() === part.toLowerCase()),
    )
    // Remove aliases of the street before deduplicating case-insensitively, so the
    // provider's actual street wins over an earlier title with different casing.
    .filter(
      (part, index, parts) =>
        parts.findIndex((other) => other.toLowerCase() === part.toLowerCase()) === index,
    );
  const address = addressLines.join(", ");
  const type = text(
    ["eater", "delivery", "type"],
    ["deliveries", "0", "interaction_type"],
    ["delivery", "interaction_type"],
  );
  const label = type?.toLowerCase().replaceAll("_", " ");
  const handover =
    type &&
    (handoverLabels[type.toUpperCase()] ?? label!.charAt(0).toUpperCase() + label!.slice(1));
  const doorNumber = at("unit_number", "door_number", "apartment_number");
  // A place ID is not a street address. Keep the map as an independent, actionable fallback.
  const placeId =
    at("google_place_id") ??
    (at("type") === "GOOGLE_PLACE" ? at("location_type_value") : undefined);
  const mapUrl =
    placeId &&
    `https://www.google.com/maps/search/?${new URLSearchParams({ api: "1", query: address || "Delivery address", query_place_id: placeId })}`;
  const instructions = text(
    ["eater", "delivery", "notes"],
    ["eater", "delivery", "instructions"],
    ["deliveries", "0", "instructions"],
    ["deliveries", "0", "notes"],
    ["delivery", "instructions"],
    ["delivery", "notes"],
  );
  const trackingUrl =
    uberTrackingUrl(recordValue(order)["order_tracking_metadata"]) ??
    uberTrackingUrl(recordValue(details)["order_tracking_metadata"]);
  return {
    ...(address ? { address, addressLines } : {}),
    ...(address || placeId ? { addressIsComplete: Boolean(street) } : {}),
    ...(doorNumber ? { doorNumber } : {}),
    ...(mapUrl ? { mapUrl } : {}),
    ...(handover ? { handover } : {}),
    ...(instructions ? { instructions } : {}),
    ...(trackingUrl ? { trackingUrl } : {}),
  };
}

/**
 * The link that starts the delivery on the rider's phone. Uber documents where it is, not what
 * the field is called.
 */
function uberTrackingUrl(metadata: unknown): string | undefined {
  const links: { field: string; url: string }[] = [];
  const collect = (value: unknown, field: string) => {
    if (typeof value === "string") {
      if (/^https:\/\/\S+$/.test(value) && value.length <= longestTrackingUrl)
        links.push({ field, url: value });
    } else if (value && typeof value === "object")
      for (const [key, child] of Object.entries(value)) collect(child, key);
  };
  collect(metadata, "");
  // Without such a name, only a link that is the only one can't be some other page.
  return (
    links.find(({ field }) => /driver|courier|pickup|tracking/i.test(field)) ??
    (links.length === 1 ? links[0] : undefined)
  )?.url;
}

/**
 * The fees in Uber's newer order, which names each one: on a real order of 1 Jan 2027 under
 * `payment.tax_reporting.breakdown.fees[]`, as `description` and `gross_amount`. The shape isn't
 * in Uber's public pages, so a list of named fees in the payment details is read the same way.
 */
function uberNamedFees(order: unknown, factor: number) {
  let rows: unknown[] = [];
  const collect = (value: unknown, inFees: boolean) => {
    if (Array.isArray(value)) {
      if (inFees) rows.push(...value);
    } else if (value && typeof value === "object")
      for (const [key, child] of Object.entries(value)) collect(child, inFees || key === "fees");
  };
  const payment = recordValue(recordValue(order)["payment"]);
  const named = (row: unknown) => uberFeeType(row) !== undefined;
  collect(payment["tax_reporting"], false);
  // The same fees can be listed twice; they are never added together.
  if (!rows.some(named)) {
    rows = [];
    collect(payment["payment_detail"], false);
  }
  // Uber lists the service fee once per dish (order of 1 Jan 2027: 100, 10 and 40 of 150).
  const fees = new Map<string, number>();
  for (const row of rows) {
    const type = uberFeeType(row);
    const amount = uberAmount(row, factor);
    if (!type || !amount) continue;
    const words = type.toLowerCase().replaceAll("_", " ").trim();
    const label = words.charAt(0).toUpperCase() + words.slice(1);
    fees.set(label, Math.round(((fees.get(label) ?? 0) + amount) * 100) / 100);
  }
  return [...fees].map(([label, amount]) => ({
    label,
    amount,
    delivery: label.startsWith("Delivery"),
  }));
}

const uberFeeType = (row: unknown) =>
  ["description", "id", "type", "fee_type", "name"]
    .map((field) => stringAt(row, field))
    .find((value) => value && /fee/i.test(value));

/** What was charged, tax included: newer amounts come in hundred-thousandths of a unit. */
function uberAmount(value: unknown, factor: number): number | undefined {
  const money = recordValue(value);
  const e5 = Number(money["amount_e5"] ?? NaN);
  if (Number.isFinite(e5)) return e5 / 100_000;
  if (typeof money["amount"] === "number") return money["amount"] / factor;
  for (const key of ["gross_amount", "amount", "gross", "total", "net"]) {
    const amount = money[key] === undefined ? undefined : uberAmount(money[key], factor);
    if (amount !== undefined) return amount;
  }
  return undefined;
}

/** The names of the fields Uber sent for a test store's order, never what was in them. */
function uberFieldNames(value: unknown, path = ""): string[] {
  if (Array.isArray(value))
    return value.length ? value.flatMap((row) => uberFieldNames(row, `${path}[]`)) : [path];
  // A fee's name is needed to read it, and says nothing about the customer.
  if (typeof value === "string" && /fees/.test(path) && /^[A-Z_]+$/.test(value))
    return [`${path}=${value}`];
  if (!value || typeof value !== "object") return [path];
  return Object.entries(value).flatMap(([key, child]) =>
    uberFieldNames(child, path ? `${path}.${key}` : key),
  );
}

function normalizeUberOrder(
  payload: unknown,
  connection: IntegrationConnection,
): Promise<ProviderOperationResult<NormalizedExternalOrder>> {
  const order = recordValue(payload);
  const id = stringAt(order, "id") ?? stringAt(order, "order_id");
  const storeId = stringAt(order, "store", "id") ?? stringAt(order, "store_id");
  const cart = arrayAt(order, "cart", "items") ?? arrayAt(order, "items");
  if (!id || !storeId || !cart)
    return Promise.resolve(failure("VALIDATION", "Uber order details are incomplete"));
  const configured = stringConfig(connection, "externalStoreId");
  if (configured && configured !== storeId)
    return Promise.resolve(failure("VALIDATION", "Uber order belongs to another store"));
  // Uber sends every amount in the smallest unit of the order's ISO 4217 currency, so the currency
  // decides how amounts are read. An order without one is refused rather than guessed.
  const currency = stringAt(order, "payment", "charges", "total", "currency_code")?.toUpperCase();
  if (!currency || !/^[A-Z]{3}$/.test(currency))
    return Promise.resolve(failure("VALIDATION", "Uber order total has no currency"));

  const factor = currencyMinorUnitFactor(currency);
  const items = cart.map((entry, index) => normalizeUberItem(entry, index, factor));
  const itemsTotal = items.reduce((sum, item) => sum + item.total, 0);
  const subtotal =
    moneyAt(order, factor, "payment", "charges", "sub_total", "amount") ?? itemsTotal;
  const promotionalSubtotal = moneyAt(
    order,
    factor,
    "payment",
    "charges",
    "sub_total_promo_applied",
    "amount",
  );
  const discount =
    promotionalSubtotal === undefined ? 0 : Math.max(0, subtotal - promotionalSubtotal);
  const charge = (field: string) => moneyAt(order, factor, "payment", "charges", field);
  const promoted = discount > 0;
  // Uber's `total` is what the merchant is paid: the subtotal, its tax, merchant fees and the tax on
  // those fees. With a merchant-funded promotion, `total_promo_applied` and `tax_promo_applied`
  // are the amounts after the discount, which is what the discounted subtotal adds up to.
  // `total_fee` is the sum of every fee (delivery, small order, ...) and `total_fee_tax` the sum of
  // their taxes; the per-fee charges are a breakdown of those sums, so they are never added on top.
  const totalFee = charge("total_fee");
  const details = recordValue(order[ORDER_DETAILS]);
  const detailedOrder = "order" in details ? recordValue(details["order"]) : details;
  const marketplaceFeeDueToProvider = charge("marketplace_fee_due_to_uber") ?? 0;
  // A test store's service fee came under `delivery_fee` (1 Jan 2027: 38 on 750, 133 on 2,650),
  // which would pay it to the rider. It is taken back only where Uber's named fees account for
  // all of it; a delivery fee that Uber doesn't name again stays the rider's.
  const listed = uberNamedFees(detailedOrder, factor);
  const sumOf = (rows: { amount: number }[]) => rows.reduce((sum, row) => sum + row.amount, 0);
  const sentAsDelivery = charge("delivery_fee") ?? 0;
  const deliveryListed = listed.filter((fee) => fee.delivery);
  const misnamed = !deliveryListed.length && Math.abs(sumOf(listed) - sentAsDelivery) < 0.01;
  const deliveryFeeCharge = deliveryListed.length
    ? sumOf(deliveryListed)
    : misnamed
      ? 0
      : sentAsDelivery;
  const namedFees =
    listed.length && !deliveryListed.length && deliveryFeeCharge
      ? [{ label: "Delivery fee", amount: deliveryFeeCharge, delivery: true }, ...listed]
      : listed;
  const deliveryFee =
    totalFee === undefined ? deliveryFeeCharge : Math.min(deliveryFeeCharge, totalFee);
  const serviceFee =
    totalFee === undefined ? (charge("small_order_fee") ?? 0) : Math.max(0, totalFee - deliveryFee);
  const totalFeeTax = charge("total_fee_tax");
  const feeTaxes =
    totalFeeTax ?? (charge("delivery_fee_tax") ?? 0) + (charge("small_order_fee_tax") ?? 0);
  const taxes =
    ((promoted ? charge("tax_promo_applied") : undefined) ?? charge("tax") ?? 0) + feeTaxes;
  const tip = charge("tip") ?? 0;
  const total =
    (promoted ? charge("total_promo_applied") : undefined) ??
    charge("total") ??
    subtotal - discount + taxes + serviceFee + deliveryFee + tip;
  const cashAmountDue =
    moneyAt(order, factor, "payment", "charges", "cash_amount_due", "amount") ?? 0;
  // Uber's own fee on orders the restaurant delivers is not in `total`, yet the customer pays it.
  const knownFees = [
    { label: "Delivery fee", amount: deliveryFee },
    { label: "Small order fee", amount: charge("small_order_fee") ?? 0 },
    { label: "Bag fee", amount: charge("bag_fee") ?? 0 },
    { label: "Packing fee", amount: charge("pick_and_pack_fee") ?? 0 },
  ];
  const unnamed = deliveryFee + serviceFee - knownFees.reduce((sum, fee) => sum + fee.amount, 0);
  const fees = (
    namedFees.length
      ? namedFees.map(({ label, amount }) => ({ label, amount }))
      : [
          ...knownFees,
          { label: "Service fee", amount: marketplaceFeeDueToProvider },
          { label: "Other fees", amount: Math.round(Math.max(0, unnamed) * 100) / 100 },
        ]
  ).filter((fee) => fee.amount > 0);
  const paidFees = fees.reduce((sum, fee) => sum + fee.amount, 0);
  const customerPaid =
    Math.round(Math.max(total, subtotal - discount + taxes + tip + paidFees) * 100) / 100;

  const providerOrderType = stringAt(order, "type") ?? "DELIVERY_BY_UBER";
  const restaurantDelivery = providerOrderType === "DELIVERY_BY_RESTAURANT";
  const pickup = providerOrderType === "PICK_UP";
  const dineIn = providerOrderType === "DINE_IN";
  const hasCashDue = cashAmountDue > 0;
  const externallyPaid = !hasCashDue;

  const customerName = [
    stringAt(order, "eater", "first_name"),
    stringAt(order, "eater", "last_name"),
  ]
    .filter(Boolean)
    .join(" ");
  const instructions =
    stringAt(order, "cart", "special_instructions")?.trim() ||
    stringAt(order, "special_instructions")?.trim();
  const disposable = [
    recordValue(recordValue(order["packaging"])["disposable_items"])["should_include"],
    recordValue(recordValue(recordValue(order["cart"])["packaging"])["disposable_items"])[
      "should_include"
    ],
  ].find((value) => typeof value === "boolean");
  const pastOrders = numberAt(
    (arrayAt(detailedOrder, "customers") ?? [])[0],
    "order_history",
    "past_order_count",
  );
  const deliverBy =
    stringAt(detailedOrder, "deliveries", "0", "estimated_drop_off_time") ??
    stringAt(order, "deliveries", "0", "estimated_drop_off_time");
  const externalCustomerId = stringAt(order, "eater", "id");
  const customerPhone = stringAt(order, "eater", "phone");
  const providerPaymentReference = stringAt(order, "payment", "payment_method");
  // Uber's ready-for-pickup estimate is on every order, so it alone does not make one scheduled:
  // only Uber's scheduled delivery time does, or a ready time an hour or more after placement.
  const window = recordValue(detailedOrder)["scheduled_order_target_delivery_time_range"];
  const deliverAt =
    stringAt(order, "scheduled_order_info", "deliver_at") ?? stringAt(window, "start_time");
  const deliverUntil = stringAt(window, "end_time");
  const uberReadyAt =
    stringAt(order, "estimated_ready_for_pickup_at") ??
    stringAt(detailedOrder, "preparation_time", "ready_for_pickup_time");
  const placedAt = Date.parse(stringAt(order, "placed_at") ?? "");
  const scheduled =
    Boolean(deliverAt) ||
    (Boolean(uberReadyAt) &&
      Number.isFinite(placedAt) &&
      Date.parse(uberReadyAt!) - placedAt >= scheduledReadyLeadMs);

  return Promise.resolve({
    ok: true,
    value: {
      providerOrderId: id,
      connectionId: connection.id,
      externalStoreId: storeId,
      orderType: pickup ? "PICKUP" : dineIn ? "DINE_IN" : "DELIVERY",
      createdAt: stringAt(order, "placed_at") ?? new Date().toISOString(),
      ...(scheduled && deliverAt ? { scheduledFor: deliverAt } : {}),
      ...(scheduled && deliverUntil ? { scheduledUntil: deliverUntil } : {}),
      ...(uberReadyAt
        ? scheduled
          ? { scheduledReadyAt: uberReadyAt }
          : { estimatedReadyAt: uberReadyAt }
        : {}),
      ...(deliverBy ? { deliverBy } : {}),
      ...(typeof disposable === "boolean" ? { disposableItems: disposable } : {}),
      currency,
      customer: {
        ...(stringAt(order, "eater", "phone_code")
          ? { phoneCode: stringAt(order, "eater", "phone_code") }
          : {}),
        ...(externalCustomerId ? { externalCustomerId } : {}),
        ...(customerName ? { name: customerName } : {}),
        ...(customerPhone ? { phone: customerPhone } : {}),
        ...(pastOrders === undefined ? {} : { isNew: pastOrders === 0 }),
      },
      delivery: {
        type: pickup ? "PICKUP" : restaurantDelivery ? "RESTAURANT" : dineIn ? "NONE" : "PROVIDER",
        providerManaged: !pickup && !restaurantDelivery && !dineIn,
        ...uberDropOff(order, detailedOrder),
      },
      items,
      pricing: {
        subtotal,
        discounts: discount,
        taxes,
        ...(serviceFee ? { serviceFee } : {}),
        ...(deliveryFee ? { deliveryFee } : {}),
        ...(tip ? { tip } : {}),
        ...(fees.length ? { fees } : {}),
        customerPaid,
        total,
      },
      payment: {
        externallyPaid,
        ...(externallyPaid ? { amountPaid: total, platformCollectedAmount: total } : {}),
        collectionMode: hasCashDue ? "CASH_DUE" : "PLATFORM_PREPAID",
        collector: hasCashDue ? (restaurantDelivery ? "RIDER" : "RESTAURANT") : "MARKETPLACE",
        ...(cashAmountDue > 0 ? { cashAmountDue } : {}),
        ...(marketplaceFeeDueToProvider > 0 ? { marketplaceFeeDueToProvider } : {}),
        ...(providerPaymentReference ? { providerPaymentReference } : {}),
      },
      fulfilmentMetadata: {
        providerOrderType,
        // Uber doesn't document every field above, so a test store's orders show what it sends.
        ...(connection.environment === "SANDBOX"
          ? { providerFields: [...new Set(uberFieldNames(order))].slice(0, 300) }
          : {}),
        cashDueSource: hasCashDue ? "payment.charges.cash_amount_due" : null,
        marketplaceFeeSource:
          marketplaceFeeDueToProvider > 0 ? "payment.charges.marketplace_fee_due_to_uber" : null,
        // Uber's own charge amounts, so an order whose totals do not reconcile can be diagnosed.
        providerCharges: uberChargeAmounts(order, factor),
      },
      ...(discount
        ? {
            charges: [
              {
                type: "PROMOTION",
                description: "Marketplace promotion applied to order",
                amount: discount,
                currency,
                source: "PROVIDER_ORDER",
                externalReference: id,
                metadata: { providerField: "sub_total_promo_applied" },
              },
            ],
          }
        : {}),
      providerStatus: stringAt(order, "current_state") ?? "RECEIVED",
      ...(instructions ? { specialInstructions: instructions } : {}),
      rawExternalReference: stringAt(order, "display_id") ?? id,
    },
  });
}

function normalizeUberItem(entry: unknown, index: number, factor: number) {
  const item = recordValue(entry);
  const notes = stringAt(item, "special_instructions");
  const quantity = numberAt(item, "quantity") ?? 1;
  const unitPrice =
    moneyAt(item, factor, "price", "unit_price") ?? moneyAt(item, factor, "unit_price") ?? 0;
  const total = moneyAt(item, factor, "price", "total_price") ?? quantity * unitPrice;
  const modifierGroups =
    arrayAt(item, "selected_modifier_groups") ?? arrayAt(item, "modifier_groups") ?? [];
  const modifiers = modifierGroups.flatMap((group) => {
    const groupRecord = recordValue(group);
    const groupName = stringAt(groupRecord, "title");
    return (arrayAt(groupRecord, "selected_items") ?? arrayAt(groupRecord, "items") ?? []).map(
      (modifier, modifierIndex) => {
        const row = recordValue(modifier);
        const published = stringAt(row, "external_data");
        return {
          externalModifierId:
            stringAt(row, "id") ?? published ?? `unmapped-modifier-${index}-${modifierIndex}`,
          ...(published ? { publishedInternalId: published } : {}),
          ...(groupName ? { groupName } : {}),
          name: stringAt(row, "title") ?? "External modifier",
          quantity: numberAt(row, "quantity") ?? 1,
          unitPrice: moneyAt(row, factor, "price", "unit_price") ?? 0,
        };
      },
    );
  });
  const publishedInternalId = stringAt(item, "external_data");
  return {
    externalItemId: stringAt(item, "id") ?? publishedInternalId ?? `unmapped-${index}`,
    ...(publishedInternalId ? { publishedInternalId } : {}),
    name: stringAt(item, "title") ?? stringAt(item, "name") ?? "External item",
    quantity,
    unitPrice,
    total,
    modifiers,
    ...(notes ? { notes } : {}),
  };
}

/** Uber refuses a menu period of an hour or less. */
const uberShortestPeriodMinutes = 60;
const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/**
 * One entry per weekday with all its periods. Yesterday's trading past midnight can run into
 * today's opening and is then one period with it; a period still too short is left out.
 */
function uberServiceHours(
  hours: NonNullable<NormalizedMarketplaceMenu["menus"][number]["serviceAvailability"]>,
) {
  const days = new Map<string, Array<{ start_time: string; end_time: string }>>();
  const inOrder = [...hours].sort((a, b) => a.startTime.localeCompare(b.startTime));
  for (const day of new Set(hours.map((period) => period.dayOfWeek)))
    days.set(day.toLowerCase(), []);
  for (const period of inOrder) {
    const periods = days.get(period.dayOfWeek.toLowerCase())!;
    const last = periods.at(-1);
    if (!last || period.startTime > last.end_time)
      periods.push({ start_time: period.startTime, end_time: period.endTime });
    else if (period.endTime > last.end_time) last.end_time = period.endTime;
  }
  return [...days].flatMap(([day_of_week, periods]) => {
    const time_periods = periods.filter(
      (period) =>
        minutesOf(period.end_time) - minutesOf(period.start_time) > uberShortestPeriodMinutes,
    );
    return time_periods.length ? [{ day_of_week, time_periods }] : [];
  });
}

/** Uber always wants VAT stated, so a business without a VAT rule states none. */
function uberTax(vat: MarketplaceVat | undefined) {
  if (!vat) return { vat_rate_percentage: 0 };
  return vat.included ? { vat_rate_percentage: vat.percent } : { tax_rate: vat.percent };
}

/** What Uber's menu upload would refuse, checked before the upload replaces the live menu. */
export function uberMenuProblem(menu: NormalizedMarketplaceMenu) {
  if (menu.menus.some((entry) => !uberServiceHours(entry.serviceAvailability ?? []).length))
    return "Uber needs this branch's opening hours, longer than an hour. Set them in Setup first.";
  const refused = [
    ...menu.items.map((item) => ({
      id: item.externalId ?? item.sku ?? item.internalId,
      name: item.name,
    })),
    ...menu.modifierGroups.flatMap((group) =>
      group.modifiers.map((option) => ({
        id: option.externalId ?? option.internalId,
        name: option.name,
      })),
    ),
  ].filter((entry) => /[/;]/.test(entry.id));
  if (refused.length)
    return `Uber doesn't allow / or ; in item codes. Change the code of: ${refused
      .slice(0, 5)
      .map((entry) => entry.name)
      .join(", ")}${refused.length > 5 ? ` and ${refused.length - 5} more` : ""}.`;
  return undefined;
}

export function serializeUberMenu(menu: NormalizedMarketplaceMenu) {
  const factor = currencyMinorUnitFactor(menu.currency);
  const locale = menu.locale.replace("-", "_").toLowerCase();
  const translated = (value: string) => ({ translations: { [locale]: value } });
  const categoryId = (internalId: string) =>
    menu.categories.find((category) => category.internalId === internalId)?.externalId ??
    internalId;
  // Must match the id menu sync stores in the ITEM mapping (externalId ?? sku ?? internalId),
  // otherwise orders for published items come back with ids nothing maps.
  const publishedItemId = (item: NormalizedMarketplaceMenu["items"][number]) =>
    item.externalId ?? item.sku ?? item.internalId;
  const itemId = (internalId: string) => {
    const item = menu.items.find((entry) => entry.internalId === internalId);
    return item ? publishedItemId(item) : internalId;
  };
  const modifierGroupId = (internalId: string) =>
    menu.modifierGroups.find((group) => group.internalId === internalId)?.externalId ?? internalId;
  const modifierItems = menu.modifierGroups.flatMap((group) =>
    group.modifiers.map((modifier) => ({
      id: modifier.externalId ?? modifier.internalId,
      external_data: modifier.internalId,
      title: translated(modifier.name),
      price_info: { price: Math.round(modifier.price * factor) },
      suspension_info: modifier.available
        ? { suspension: null, overrides: [] }
        : { suspension: { suspend_until: 4_102_444_799 }, overrides: [] },
      modifier_group_ids: { ids: [] as string[] },
      tax_info: uberTax(menu.vat),
    })),
  );
  return {
    menus: menu.menus.map((entry) => ({
      id: entry.internalId,
      title: translated(entry.name),
      category_ids: entry.categoryIds.map(categoryId),
      ...(entry.serviceAvailability
        ? {
            service_availability: uberServiceHours(entry.serviceAvailability),
          }
        : {}),
    })),
    categories: menu.categories.map((category) => ({
      id: category.externalId ?? category.internalId,
      title: translated(category.name),
      entities: category.itemIds.map((id) => ({ id: itemId(id), type: "ITEM" })),
    })),
    items: [
      ...menu.items.map((item) => ({
        id: publishedItemId(item),
        external_data: item.internalId,
        title: translated(item.name),
        ...(item.description ? { description: translated(item.description) } : {}),
        price_info: { price: Math.round(item.price * factor) },
        ...(item.imageUrl ? { image_url: item.imageUrl } : {}),
        suspension_info: item.available
          ? { suspension: null, overrides: [] }
          : { suspension: { suspend_until: 4_102_444_799 }, overrides: [] },
        modifier_group_ids: { ids: item.modifierGroupIds.map(modifierGroupId) },
        tax_info: uberTax(item.vat),
      })),
      ...modifierItems,
    ],
    modifier_groups: menu.modifierGroups.map((group) => ({
      id: group.externalId ?? group.internalId,
      title: translated(group.name),
      quantity_info: {
        quantity: { min_permitted: group.minSelections, max_permitted: group.maxSelections },
      },
      modifier_options: group.modifiers.map((modifier) => ({
        id: modifier.externalId ?? modifier.internalId,
        type: "ITEM",
      })),
    })),
  };
}

async function verifyUberWebhook(request: ProviderWebhookRequest) {
  const signature = request.headers["x-uber-signature"];
  const signingSecret =
    request.credentials["webhookSigningSecret"] ?? request.credentials["clientSecret"];
  if (!signature || !/^[a-f0-9]{64}$/i.test(signature) || !signingSecret) return false;
  const deliveryEnvironment = request.headers["x-environment"]?.trim().toUpperCase();
  if (deliveryEnvironment && deliveryEnvironment !== request.connection.environment.toUpperCase())
    return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    request.rawBody.slice().buffer as ArrayBuffer,
  );
  return constantTimeEqual(toHex(new Uint8Array(digest)), signature.toLowerCase());
}

// Deny types are the Order Fulfillment API's `deny_reason.type` enum (ITEM_ISSUE, STORE_CLOSED,
// ORDER_VALIDATION, PRICING, CAPACITY, TECHNICAL_FAILURE, OTHER, ...); Uber refuses any other value.
function uberRejectionReason(
  reason: import("@/integrations/marketplace/types").MarketplaceRejectionReason,
) {
  const mapping: Record<typeof reason, { type: string; info: string; client_error_code: string }> =
    {
      ITEM_UNAVAILABLE: {
        type: "ITEM_ISSUE",
        info: "One or more items are unavailable",
        client_error_code: "SERAMET_ITEM_UNAVAILABLE",
      },
      STORE_CLOSED: {
        type: "STORE_CLOSED",
        info: "The restaurant is closed",
        client_error_code: "SERAMET_STORE_CLOSED",
      },
      ITEM_MAPPING_ERROR: {
        type: "ORDER_VALIDATION",
        info: "Order item mapping requires attention",
        client_error_code: "SERAMET_ITEM_MAPPING_ERROR",
      },
      PRICE_MISMATCH: {
        type: "PRICING",
        info: "Order pricing could not be validated",
        client_error_code: "SERAMET_PRICE_MISMATCH",
      },
      INVALID_ORDER: {
        type: "ORDER_VALIDATION",
        info: "Order validation failed",
        client_error_code: "SERAMET_INVALID_ORDER",
      },
      CAPACITY: {
        type: "CAPACITY",
        info: "The restaurant cannot prepare the order in time",
        client_error_code: "SERAMET_CAPACITY",
      },
      TECHNICAL_FAILURE: {
        type: "TECHNICAL_FAILURE",
        info: "A technical failure prevented acceptance",
        client_error_code: "SERAMET_TECHNICAL_FAILURE",
      },
      OTHER: { type: "OTHER", info: "Order rejected", client_error_code: "SERAMET_OTHER" },
    };
  return mapping[reason];
}

export function uberPrepDelayBody(delay: StorePrepDelay | null) {
  return {
    delay_config: {
      delay_duration: (delay?.durationMinutes ?? 0) * 60,
      additional_prep_time: (delay?.extraMinutes ?? 0) * 60,
    },
  };
}

/** Uber's offline reasons in staff's words; Uber asks integrators not to show the codes. */
const uberOfflineReasons: Record<string, string> = {
  INVISIBLE: "Hidden on Uber Eats",
  PAUSED_BY_UBER: "Paused by Uber",
  PAUSED_BY_RESTAURANT: "Paused on the Uber Eats tablet or Manager",
  PAUSED_BY_API_INTEGRATION: "Paused from Seramet",
  OUT_OF_MENU_HOURS: "Outside the menu's opening hours",
};

/**
 * Reads Uber's Get Store Status answer (`status` ONLINE or OFFLINE, `offline_reason`,
 * `is_offline_until`), as Uber's store integration guide describes it.
 */
export function uberStoreAvailability(data: unknown): ProviderStoreAvailability {
  const record = recordValue(data);
  const status = typeof record["status"] === "string" ? record["status"].toUpperCase() : "";
  if (status === "ONLINE") return { online: true };
  if (status !== "OFFLINE") throw new Error("Uber's store status answer has no status");
  const code = typeof record["offline_reason"] === "string" ? record["offline_reason"] : undefined;
  const until = record["is_offline_until"];
  const untilMs =
    typeof until === "number"
      ? until > 10_000_000_000
        ? until
        : until * 1000
      : typeof until === "string"
        ? Date.parse(until)
        : Number.NaN;
  return {
    online: false,
    ...(code ? { reasonCode: code } : {}),
    reason: (code && uberOfflineReasons[code]) || "Offline on Uber Eats",
    ...(Number.isFinite(untilMs) ? { offlineUntil: new Date(untilMs).toISOString() } : {}),
  };
}

function uberEventType(value: string) {
  if (value === "orders.notification" || value === "orders.scheduled.notification")
    return "ORDER_CREATED" as const;
  if (value === "orders.cancel" || value === "orders.failure") return "ORDER_CANCELLED" as const;
  if (value === "orders.release") return "ORDER_RELEASED" as const;
  if (value === "order.fulfillment_issues.resolved") return "ORDER_UPDATED" as const;
  if (value === "store.provisioned") return "STORE_CONNECTED" as const;
  if (value === "store.deprovisioned") return "STORE_DISCONNECTED" as const;
  if (value === "store.status.changed") return "STORE_STATUS_CHANGED" as const;
  return "UNKNOWN" as const;
}

async function providerOperation<T>(work: () => Promise<T>): Promise<ProviderOperationResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    const normalized = normalizeIntegrationError(error);
    const supported = [
      "AUTHENTICATION",
      "AUTHORIZATION",
      "VALIDATION",
      "MAPPING",
      "RATE_LIMITED",
      "TIMEOUT",
      "PROVIDER_UNAVAILABLE",
    ];
    return {
      ok: false,
      code: (supported.includes(normalized.code) ? normalized.code : "PROVIDER_ERROR") as Extract<
        ProviderOperationResult,
        { ok: false }
      >["code"],
      message: normalized.message,
      retryable: normalized.retryable,
      ...(normalized.retryAfterMs ? { retryAfterMs: normalized.retryAfterMs } : {}),
    };
  }
}

function healthStatus(result: Exclude<ProviderOperationResult, { ok: true }>) {
  if (result.code === "AUTHENTICATION" || result.code === "AUTHORIZATION")
    return "AUTH_ERROR" as const;
  if (result.code === "NOT_CONFIGURED") return "CONFIG_REQUIRED" as const;
  if (result.retryable) return "OFFLINE" as const;
  return "DEGRADED" as const;
}
function failure(
  code: Extract<ProviderOperationResult, { ok: false }>["code"],
  message: string,
): Extract<ProviderOperationResult, { ok: false }> {
  return { ok: false, code, message, retryable: false };
}
function parseJson<T>(request: ProviderWebhookRequest) {
  try {
    return JSON.parse(new TextDecoder().decode(request.rawBody)) as T;
  } catch {
    return {} as T;
  }
}
function stringConfig(connection: IntegrationConnection, key: string) {
  const value = connection.configuration[key];
  return typeof value === "string" ? value.trim() : "";
}
function requiredStoreId(connection: IntegrationConnection) {
  const value = stringConfig(connection, "externalStoreId");
  if (!value) throw new Error("Uber externalStoreId is required");
  return value;
}
/** Uber amounts are in the smallest unit of the ISO 4217 currency: 100 for KES or USD, 1 for UGX. */
function currencyMinorUnitFactor(currency: string) {
  return 10 ** minorDigits(currency);
}
function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function stringAt(value: unknown, ...path: string[]): string | undefined {
  let current = value;
  for (const part of path) {
    if (Array.isArray(current) && /^\d+$/.test(part)) current = current[Number(part)];
    else if (current && typeof current === "object")
      current = (current as Record<string, unknown>)[part];
    else return undefined;
  }
  return typeof current === "string" ? current : undefined;
}
function numberAt(value: unknown, ...path: string[]): number | undefined {
  let current = value;
  for (const part of path) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "number" ? current : undefined;
}
/** Every amount under `payment.charges`, in major units (amounts only, nothing personal). */
function uberChargeAmounts(order: unknown, factor: number) {
  const charges = recordValue(recordValue(recordValue(order)["payment"])["charges"]);
  const amounts: Record<string, number> = {};
  for (const field of Object.keys(charges)) {
    const amount = moneyAt(charges, factor, field);
    if (amount !== undefined) amounts[field] = amount;
  }
  return amounts;
}
/** Uber sends money as `{ amount, currency_code }`; a bare number is accepted as well. */
function moneyAt(value: unknown, factor: number, ...path: string[]) {
  const amount = numberAt(value, ...path) ?? numberAt(value, ...path, "amount");
  return amount === undefined ? undefined : amount / factor;
}
function arrayAt(value: unknown, ...path: string[]): unknown[] | undefined {
  let current = value;
  for (const part of path) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return Array.isArray(current) ? current : undefined;
}
function constantTimeEqual(left: string, right: string) {
  if (left.length !== right.length) return false;
  let result = 0;
  for (let index = 0; index < left.length; index += 1)
    result |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return result === 0;
}
function toHex(value: Uint8Array) {
  return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
