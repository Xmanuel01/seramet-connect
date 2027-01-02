import { describe, expect, it } from "vitest";
import type { MarketplaceAdapterRuntime } from "@/integrations/delivery/adapter-runtime";
import { createBoltFoodAdapter } from "@/integrations/delivery/spec-gated-adapters";
import { createGlovoAdapter } from "@/integrations/delivery/glovo/adapter";
import {
  createUberEatsAdapter,
  serializeUberMenu,
} from "@/integrations/delivery/uber-eats/adapter";
import type { NormalizedMarketplaceMenu } from "@/integrations/marketplace/types";
import { validateOrderTotals } from "@/integrations/runtime/integration-runtime";
import { ProviderHttpClient } from "@/integrations/runtime/provider-http-client";
import { StructuredIntegrationLogger } from "@/integrations/runtime/redaction";
import { ProviderTokenService } from "@/integrations/runtime/token-service";
import type { ProviderExecutionContext, ProviderWebhookRequest } from "@/integrations/types";
import type { IntegrationConnection } from "@/platform/types";
import { DEMO_TENANT_ID, DEMO_WESTLANDS_BRANCH_ID } from "@/platform/demo/default-demo-data";

type CapturedCall = { url: string; method: string; headers: Headers; body: string };

function connection(
  providerId: string,
  configuration: Record<string, unknown>,
): IntegrationConnection {
  const now = new Date().toISOString();
  return {
    id: `connection-${providerId}`,
    tenantId: DEMO_TENANT_ID,
    branchId: DEMO_WESTLANDS_BRANCH_ID,
    providerId,
    environment: "SANDBOX",
    status: "CONFIGURED",
    displayName: providerId,
    configuration: { currencyMinorUnitFactor: 100, ...configuration },
    secretReference: `secret://${providerId}`,
    metadata: {},
    consecutiveFailures: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function adapterRuntime(responder: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: CapturedCall[] = [];
  const fetcher = (async (input: URL | RequestInfo, init: RequestInit = {}) => {
    const url = input instanceof URL ? input : new URL(String(input));
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? init.body : "";
    calls.push({ url: url.toString(), method: init.method ?? "GET", headers, body });
    return responder(url, init);
  }) as typeof fetch;
  const runtime: MarketplaceAdapterRuntime = {
    http: new ProviderHttpClient(new StructuredIntegrationLogger(), fetcher),
    tokens: new ProviderTokenService(),
  };
  return { runtime, calls };
}

function context(
  value: IntegrationConnection,
  credentials: Record<string, string>,
): ProviderExecutionContext {
  return { connection: value, credentials, correlationId: "pass-3-contract" };
}

function json(value: unknown, status = 200) {
  return new Response(status === 204 ? null : JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const uberOrderFixture = {
  id: "uber-order-1",
  display_id: "UB001",
  placed_at: "2026-08-29T12:00:00+03:00",
  type: "DELIVERY_BY_UBER",
  current_state: "CREATED",
  store: { id: "uber-store-1" },
  eater: { id: "eater-1", first_name: "Amina", last_name: "Wanjiku" },
  cart: {
    items: [
      {
        id: "dish-1",
        title: "Chicken Biryani",
        quantity: 1,
        price: {
          unit_price: { amount: 300000, currency_code: "KES" },
          total_price: { amount: 300000, currency_code: "KES" },
        },
        selected_modifier_groups: [
          {
            selected_items: [
              {
                id: "modifier-1",
                title: "Extra gravy",
                quantity: 1,
                price: { unit_price: { amount: 0, currency_code: "KES" } },
              },
            ],
          },
        ],
        special_instructions: "No chilli",
      },
    ],
  },
  payment: {
    payment_method: "UBER",
    charges: {
      sub_total: { amount: 300000, currency_code: "KES" },
      tax: { amount: 0, currency_code: "KES" },
      total_fee: { amount: 0, currency_code: "KES" },
      total: { amount: 300000, currency_code: "KES" },
    },
  },
};

const glovoOrderFixture = {
  accepted_for: "2026-08-29T12:30:00Z",
  order_id: "glovo-order-1",
  order_code: "GL001",
  status: "RECEIVED",
  client: { store_id: "glovo-vendor-1" },
  customer: {
    _id: "customer-1",
    first_name: "Amina",
    last_name: "Wanjiku",
    phone_number: "+254700000000",
    delivery_address: {
      street: "Kipro Centre",
      number: "8",
      city: "Nairobi",
      formattedAddress: "Kipro Centre, Sports Road, Nairobi",
    },
  },
  order_type: "DELIVERY",
  transport_type: "LOGISTICS_DELIVERY",
  currency: "KES",
  items: [
    {
      _id: "glovo-line-1",
      sku: "dish-1",
      name: "Chicken Biryani",
      instructions: "No chilli",
      original_pricing: {
        pricing_type: "UNIT",
        quantity: 1,
        unit_price: 3000,
        total_price: 3000,
      },
      pricing: {
        pricing_type: "UNIT",
        quantity: 1,
        unit_price: 2700,
        total_price: 2700,
      },
      promotion: [{ name: "Launch offer", discount_amount: 300 }],
      status: "IN_CART",
    },
  ],
  payment: {
    additional_fees: { holiday_fee: 50 },
    delivery_fee: 100,
    discount: -300,
    discounts: [{ name: "Launch offer", value: -300 }],
    order_total: 2850,
    service_fee: 0,
    sub_total: 2700,
    total_taxes: 0,
    type: "PAID",
  },
  sys: { created_at: "2026-08-29T12:00:00Z" },
};

async function uberSignature(body: Uint8Array, secret: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, body.slice().buffer as ArrayBuffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("Pass 3 Uber Eats official contract", () => {
  it("verifies signed webhooks and normalizes the documented v2 order shape", async () => {
    const adapter = createUberEatsAdapter();
    const connectionValue = connection("provider-delivery-uber-eats", {
      externalStoreId: "uber-store-1",
    });
    const rawBody = new TextEncoder().encode(
      JSON.stringify({
        event_type: "orders.notification",
        event_id: "event-1",
        event_time: 1_787_990_400,
        meta: { resource_id: "uber-order-1", user_id: "uber-store-1", status: "pos" },
      }),
    );
    const request: ProviderWebhookRequest = {
      rawBody,
      headers: {
        "x-uber-signature": await uberSignature(rawBody, "client-secret"),
        "x-environment": "sandbox",
      },
      connection: connectionValue,
      credentials: { clientSecret: "client-secret" },
    };
    expect(await adapter.verifyWebhook!(request)).toBe(true);
    expect(await adapter.parseWebhook!(request)).toMatchObject({
      ok: true,
      value: { eventType: "ORDER_CREATED", externalResourceId: "uber-order-1" },
    });
    const normalized = await adapter.normalizeIncomingOrder!(uberOrderFixture, connectionValue);
    expect(normalized).toMatchObject({
      ok: true,
      value: {
        providerOrderId: "uber-order-1",
        externalStoreId: "uber-store-1",
        pricing: { subtotal: 3000, total: 3000 },
        payment: { externallyPaid: true, amountPaid: 3000 },
      },
    });
    // Item and modifier prices arrive as { amount, currency_code } objects, like the order totals.
    // Reading them as bare numbers priced every item at 0 and failed the subtotal check.
    expect(normalized.ok && normalized.value.items).toMatchObject([
      {
        externalItemId: "dish-1",
        quantity: 1,
        unitPrice: 3000,
        total: 3000,
        modifiers: [{ externalModifierId: "modifier-1", unitPrice: 0 }],
      },
    ]);
    const pricedModifier = structuredClone(uberOrderFixture);
    pricedModifier.cart.items[0]!.selected_modifier_groups[0]!.selected_items[0]!.price.unit_price.amount = 25000;
    const withModifier = await adapter.normalizeIncomingOrder!(pricedModifier, connectionValue);
    expect(withModifier.ok && withModifier.value.items[0]?.modifiers).toMatchObject([
      { externalModifierId: "modifier-1", unitPrice: 250 },
    ]);
    // Items Seramet published come back with our product id in `external_data`.
    expect(normalized.ok && normalized.value.items[0]).not.toHaveProperty("publishedInternalId");
    const published = structuredClone(uberOrderFixture) as typeof uberOrderFixture & {
      cart: { items: Array<Record<string, unknown>> };
    };
    published.cart.items[0]!["external_data"] = "product-1";
    const echoed = await adapter.normalizeIncomingOrder!(published, connectionValue);
    expect(echoed.ok && echoed.value.items[0]).toMatchObject({
      externalItemId: "dish-1",
      publishedInternalId: "product-1",
    });
  });

  it("reconciles Uber's total with fee taxes, tips and merchant-funded promotions", async () => {
    const adapter = createUberEatsAdapter();
    const connectionValue = connection("provider-delivery-uber-eats", {
      externalStoreId: "uber-store-1",
    });
    const money = (amount: number) => ({ amount, currency_code: "KES" });
    const normalize = async (charges: Record<string, unknown>) => {
      const order = structuredClone(uberOrderFixture) as Record<string, unknown>;
      order["payment"] = { payment_method: "UBER", charges };
      const result = await adapter.normalizeIncomingOrder!(order, connectionValue);
      if (!result.ok) throw new Error(result.message);
      return result.value;
    };

    // Uber's documented example: total = sub_total + tax + total_fee, plus the tax on that fee.
    const withFeeTax = await normalize({
      sub_total: money(300000),
      tax: money(48000),
      total_fee: money(20000),
      total_fee_tax: money(3200),
      tip: money(10000),
      total: money(381200),
    });
    expect(withFeeTax.pricing).toMatchObject({
      taxes: 512,
      serviceFee: 200,
      tip: 100,
      total: 3812,
    });
    expect(() => validateOrderTotals(withFeeTax)).not.toThrow();
    expect(withFeeTax.fulfilmentMetadata?.["providerCharges"]).toMatchObject({
      sub_total: 3000,
      total_fee_tax: 32,
      total: 3812,
    });

    // `total_fee` already contains `delivery_fee` (a production Uber order from 29 Nov 2026 was
    // rejected because the delivery fee was counted twice: expected 4094, provider total 3924).
    const withDeliveryFee = await normalize({
      sub_total: money(300000),
      total_fee: money(17000),
      delivery_fee: money(17000),
      total: money(317000),
    });
    expect(withDeliveryFee.pricing).toMatchObject({
      subtotal: 3000,
      deliveryFee: 170,
      total: 3170,
    });
    expect(withDeliveryFee.pricing.serviceFee ?? 0).toBe(0);
    expect(() => validateOrderTotals(withDeliveryFee)).not.toThrow();

    // A delivery fee alongside another fee: only the remainder of `total_fee` is a service fee,
    // and `total_fee_tax` already holds the tax on the delivery fee.
    const mixedFees = await normalize({
      sub_total: money(300000),
      tax: money(48000),
      total_fee: money(25000),
      delivery_fee: money(15000),
      small_order_fee: money(10000),
      total_fee_tax: money(4000),
      delivery_fee_tax: money(2400),
      total: money(377000),
    });
    expect(mixedFees.pricing).toMatchObject({
      taxes: 520,
      deliveryFee: 150,
      serviceFee: 100,
      total: 3770,
    });
    expect(() => validateOrderTotals(mixedFees)).not.toThrow();

    // A merchant-funded promotion: `total` is before the discount, `total_promo_applied` after it.
    const promoted = await normalize({
      sub_total: money(300000),
      sub_total_promo_applied: money(250000),
      tax: money(48000),
      tax_promo_applied: money(40000),
      total: money(348000),
      total_promo_applied: money(290000),
    });
    expect(promoted.pricing).toMatchObject({
      subtotal: 3000,
      discounts: 500,
      taxes: 400,
      total: 2900,
    });
    expect(() => validateOrderTotals(promoted)).not.toThrow();

    // A total Seramet cannot account for still stops the order, and says why.
    const unexplained = await normalize({ sub_total: money(300000), total: money(350000) });
    expect(() => validateOrderTotals(unexplained)).toThrow(
      /expected 3000 .* provider total 3500; provider charges \{"sub_total":3000,"total":3500\}/,
    );
  });

  it("prefers a dedicated webhook key, rejects altered payloads, and enforces environment", async () => {
    const adapter = createUberEatsAdapter();
    const connectionValue = connection("provider-delivery-uber-eats", {
      externalStoreId: "uber-store-1",
    });
    const rawBody = new TextEncoder().encode(
      JSON.stringify({
        event_type: "orders.notification",
        event_id: "event-signing-boundary",
        meta: { resource_id: "uber-order-1", user_id: "uber-store-1" },
      }),
    );
    const dedicatedSecret = "dedicated-webhook-secret";
    const credentials = {
      clientSecret: "oauth-client-secret",
      webhookSigningSecret: dedicatedSecret,
    };
    const validRequest: ProviderWebhookRequest = {
      rawBody,
      headers: {
        "x-uber-signature": await uberSignature(rawBody, dedicatedSecret),
        "x-environment": "sandbox",
      },
      connection: connectionValue,
      credentials,
    };

    expect(await adapter.verifyWebhook!(validRequest)).toBe(true);
    expect(
      await adapter.verifyWebhook!({
        ...validRequest,
        rawBody: new TextEncoder().encode(`${new TextDecoder().decode(rawBody)} `),
      }),
    ).toBe(false);
    expect(
      await adapter.verifyWebhook!({
        ...validRequest,
        headers: { ...validRequest.headers, "x-environment": "production" },
      }),
    ).toBe(false);
    expect(
      await adapter.verifyWebhook!({
        ...validRequest,
        headers: {
          ...validRequest.headers,
          "x-uber-signature": await uberSignature(rawBody, credentials.clientSecret),
        },
      }),
    ).toBe(false);
  });

  it("normalizes restaurant-delivered cash-due orders without inventing a platform payment", async () => {
    const adapter = createUberEatsAdapter();
    const connectionValue = connection("provider-delivery-uber-eats", {
      externalStoreId: "uber-store-1",
    });
    const cashDueOrder = structuredClone(uberOrderFixture);
    cashDueOrder.type = "DELIVERY_BY_RESTAURANT";
    const cashDueCharges = cashDueOrder.payment.charges as Record<string, unknown>;
    cashDueCharges["cash_amount_due"] = { amount: 315000, currency_code: "KES" };
    cashDueCharges["marketplace_fee_due_to_uber"] = { amount: 15000, currency_code: "KES" };

    expect(await adapter.normalizeIncomingOrder!(cashDueOrder, connectionValue)).toMatchObject({
      ok: true,
      value: {
        delivery: { type: "RESTAURANT", providerManaged: false },
        payment: {
          externallyPaid: false,
          collectionMode: "CASH_DUE",
          collector: "RIDER",
          cashAmountDue: 3150,
          marketplaceFeeDueToProvider: 150,
        },
      },
    });
  });

  it("reads the whole delivery from Uber, and takes the order even when the extra details fail", async () => {
    const order = {
      ...structuredClone(uberOrderFixture),
      type: "DELIVERY_BY_RESTAURANT",
      estimated_ready_for_pickup_at: "2026-08-29T12:25:00+03:00",
      eater: {
        first_name: "Amina",
        phone: "+254700000000",
        phone_code: "123 45 678",
        delivery: {
          type: "DELIVER_TO_DOOR",
          notes: "Call at the gate",
          location: {
            type: "STREET_ADDRESS",
            business_name: "Sample Court",
            title: "Test Road 4",
            street_address: "Test Road 4, Nairobi",
            unit_number: "B12",
          },
        },
      },
      packaging: { disposable_items: { should_include: false } },
      order_tracking_metadata: {
        help_url: "https://example.com/help",
        driver_pickup_url: "https://example.com/start",
      },
    } as Record<string, unknown>;
    (order["cart"] as Record<string, unknown>)["special_instructions"] = "Pack it hot";
    const store = connection("provider-delivery-uber-eats", { externalStoreId: "uber-store-1" });
    const read = async (details: Response) => {
      const mock = adapterRuntime((url) =>
        url.hostname === "sandbox-login.uber.com"
          ? json({ access_token: "token", expires_in: 7200 })
          : url.pathname.startsWith("/v2/eats/order/")
            ? json(order)
            : url.pathname === "/v1/delivery/order/uber-order-1"
              ? details
              : json({ unexpected: url.pathname }, 500),
      );
      const adapter = createUberEatsAdapter(mock.runtime);
      const fetched = await adapter.getOrder!(
        "uber-order-1",
        context(store, { clientId: "client", clientSecret: "secret" }),
      );
      if (!fetched.ok) throw new Error(fetched.message);
      const normalized = await adapter.normalizeIncomingOrder!(fetched.value, store);
      if (!normalized.ok) throw new Error(normalized.message);
      return normalized.value;
    };
    const known = {
      estimatedReadyAt: "2026-08-29T12:25:00+03:00",
      disposableItems: false,
      specialInstructions: "Pack it hot",
      customer: { name: "Amina", phone: "+254700000000", phoneCode: "123 45 678" },
      delivery: {
        type: "RESTAURANT",
        address: "Sample Court, Test Road 4, Nairobi",
        addressLines: ["Sample Court", "Test Road 4, Nairobi"],
        doorNumber: "B12",
        handover: "Deliver to door",
        instructions: "Call at the gate",
        trackingUrl: "https://example.com/start",
      },
    };
    const full = await read(
      json({
        order: {
          customers: [{ order_history: { past_order_count: 0 } }],
          deliveries: [{ estimated_drop_off_time: "2026-08-29T13:00:00+03:00" }],
        },
      }),
    );
    expect(full).toMatchObject({
      ...known,
      deliverBy: "2026-08-29T13:00:00+03:00",
      customer: { ...known.customer, isNew: true },
    });
    // A test store's order shows which fields Uber sends, never what is in them.
    const fields = full.fulfilmentMetadata!["providerFields"];
    expect(fields).toContain("eater.delivery.location.unit_number");
    expect(JSON.stringify(fields)).not.toMatch(/Sample Court|254700/);

    const without = await read(new Response("No such order", { status: 404 }));
    expect(without).toMatchObject(known);
    expect(without.deliverBy).toBeUndefined();
    expect(without.customer.isNew).toBeUndefined();

    store.environment = "PRODUCTION";
    const live = await createUberEatsAdapter().normalizeIncomingOrder!(order, store);
    expect(live.ok && live.value.fulfilmentMetadata).not.toHaveProperty("providerFields");
  });

  it("keeps the actual street when a provider title or business name differs only by case", async () => {
    for (const alias of [{ title: "TEST ROAD 4" }, { business_name: "test road 4" }]) {
      const result = await createUberEatsAdapter().normalizeIncomingOrder!(
        {
          ...structuredClone(uberOrderFixture),
          type: "DELIVERY_BY_RESTAURANT",
          eater: {
            first_name: "Test",
            delivery: {
              type: "DELIVER_TO_DOOR",
              location: {
                ...alias,
                type: "STREET_ADDRESS",
                street_address: "Test Road 4",
                city: "Nairobi",
              },
            },
          },
        },
        connection("provider-delivery-uber-eats", { externalStoreId: "uber-store-1" }),
      );
      if (!result.ok) throw new Error(result.message);
      expect(result.value.delivery).toMatchObject({
        address: "Test Road 4, Nairobi",
        addressLines: ["Test Road 4", "Nairobi"],
        addressIsComplete: true,
      });
    }
  });

  it("gives the map for a building Uber sends without a written address", async () => {
    const result = await createUberEatsAdapter().normalizeIncomingOrder!(
      {
        ...structuredClone(uberOrderFixture),
        type: "DELIVERY_BY_RESTAURANT",
        eater: {
          first_name: "Amina",
          delivery: {
            type: "DELIVER_TO_DOOR",
            location: { type: "GOOGLE_PLACE", google_place_id: "place-1", business_name: "" },
          },
        },
      },
      connection("provider-delivery-uber-eats", { externalStoreId: "uber-store-1" }),
    );
    if (!result.ok) throw new Error(result.message);
    expect(result.value.delivery.address).toBeUndefined();
    expect(result.value.delivery.addressIsComplete).toBe(false);
    expect(result.value.delivery.mapUrl).toBe(
      "https://www.google.com/maps/search/?api=1&query=Delivery+address&query_place_id=place-1",
    );
  });

  it("preserves a partial building, door and instructions for an ID-only delivery", async () => {
    const result = await createUberEatsAdapter().normalizeIncomingOrder!(
      {
        ...structuredClone(uberOrderFixture),
        type: "DELIVERY_BY_RESTAURANT",
        eater: {
          first_name: "Test",
          last_name: "R.",
          delivery: {
            type: "CURBSIDE",
            instructions: "Call at the gate",
            location: {
              type: "GOOGLE_PLACE",
              google_place_id: "sample-place",
              business_name: "Sample Court",
              unit_number: "B12",
            },
          },
        },
      },
      connection("provider-delivery-uber-eats", { externalStoreId: "uber-store-1" }),
    );
    if (!result.ok) throw new Error(result.message);
    expect(result.value.delivery).toMatchObject({
      address: "Sample Court",
      addressLines: ["Sample Court"],
      addressIsComplete: false,
      doorNumber: "B12",
      handover: "Meet outside",
      instructions: "Call at the gate",
    });
    expect(result.value.customer.name).toBe("Test R.");
  });

  it("knows an order the customer scheduled, as Uber sends one", async () => {
    const result = await createUberEatsAdapter().normalizeIncomingOrder!(
      {
        ...structuredClone(uberOrderFixture),
        placed_at: "2027-01-01T17:31:00+03:00",
        estimated_ready_for_pickup_at: "2027-01-01T17:54:00+03:00",
        seramet_order_details: {
          order: {
            scheduled_order_target_delivery_time_range: {
              start_time: "2027-01-01T18:00:00+03:00",
              end_time: "2027-01-01T18:30:00+03:00",
            },
          },
        },
      },
      connection("provider-delivery-uber-eats", { externalStoreId: "uber-store-1" }),
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        scheduledFor: "2027-01-01T18:00:00+03:00",
        scheduledUntil: "2027-01-01T18:30:00+03:00",
        scheduledReadyAt: "2027-01-01T17:54:00+03:00",
      },
    });
  });

  it("keeps each fee by its own name, and what the customer paid on top of the restaurant's total", async () => {
    const store = connection("provider-delivery-uber-eats", { externalStoreId: "uber-store-1" });
    const money = (amount: number) => ({ amount: amount * 100, currency_code: "KES" });
    const read = async (charges: Record<string, unknown>, extra: object = {}) => {
      const result = await createUberEatsAdapter().normalizeIncomingOrder!(
        {
          ...structuredClone(uberOrderFixture),
          type: "DELIVERY_BY_RESTAURANT",
          payment: { payment_method: "UBER", charges },
          cart: {
            items: [
              {
                id: "dish-1",
                title: "Dish",
                quantity: 1,
                price: { total_price: charges["sub_total"] },
              },
            ],
          },
          ...extra,
        },
        store,
      );
      if (!result.ok) throw new Error(result.message);
      validateOrderTotals(result.value);
      return result.value.pricing;
    };
    // Amounts from a real cash receipt: Uber's own 5% fee is outside the restaurant's total.
    expect(
      await read({
        sub_total: money(900),
        total_fee: money(300),
        delivery_fee: money(300),
        marketplace_fee_due_to_uber: money(45),
        cash_amount_due: money(1245),
        total: money(1200),
      }),
    ).toMatchObject({
      deliveryFee: 300,
      total: 1200,
      customerPaid: 1245,
      fees: [
        { label: "Delivery fee", amount: 300 },
        { label: "Service fee", amount: 45 },
      ],
    });
    expect(
      await read({
        sub_total: money(900),
        total_fee: money(360),
        delivery_fee: money(300),
        small_order_fee: money(40),
        bag_fee: money(10),
        total: money(1260),
      }),
    ).toMatchObject({
      serviceFee: 60,
      customerPaid: 1260,
      fees: [
        { label: "Delivery fee", amount: 300 },
        { label: "Small order fee", amount: 40 },
        { label: "Bag fee", amount: 10 },
        { label: "Other fees", amount: 10 },
      ],
    });
    // The owner's test order: the only fee was for service, sent under `delivery_fee`.
    const mislabelled = await read(
      { sub_total: money(750), total_fee: money(38), delivery_fee: money(38), total: money(788) },
      {
        seramet_order_details: {
          order: {
            // As Uber sent it on a real order of 1 Jan 2027.
            payment: {
              payment_detail: { fees: { total: { gross: { amount_e5: 3800000 } } } },
              tax_reporting: {
                breakdown: {
                  fees: [
                    // Once per dish.
                    { description: "SERVICE_FEE", gross_amount: { amount_e5: 2000000 } },
                    { description: "SERVICE_FEE", gross_amount: { amount_e5: 1800000 } },
                  ],
                },
              },
            },
          },
        },
      },
    );
    expect(mislabelled).toMatchObject({
      serviceFee: 38,
      total: 788,
      customerPaid: 788,
      fees: [{ label: "Service fee", amount: 38 }],
    });
    expect(mislabelled.deliveryFee).toBeUndefined();
    // A real delivery fee beside it stays the rider's, even when Uber names only the service fee.
    const both = await read(
      {
        sub_total: money(900),
        total_fee: money(300),
        delivery_fee: money(300),
        total: money(1200),
      },
      {
        seramet_order_details: {
          payment: {
            tax_reporting: {
              breakdown: {
                fees: [{ description: "SERVICE_FEE", gross_amount: { amount_e5: 4500000 } }],
              },
            },
          },
        },
      },
    );
    expect(both).toMatchObject({
      deliveryFee: 300,
      total: 1200,
      customerPaid: 1245,
      fees: [
        { label: "Delivery fee", amount: 300 },
        { label: "Service fee", amount: 45 },
      ],
    });
  });

  it("sends Eats POS decisions with the selected store contract, without retrying on delivery endpoints", async () => {
    const mock = adapterRuntime((url) =>
      url.hostname === "sandbox-login.uber.com"
        ? json({ access_token: "token", expires_in: 7200 })
        : new Response(null, { status: 204 }),
    );
    const adapter = createUberEatsAdapter(mock.runtime);
    const store = connection("provider-delivery-uber-eats", {
      externalStoreId: "uber-store-1",
      uberOrderApi: "EATS_POS",
    });
    const execution = context(store, { clientId: "client", clientSecret: "secret" });
    const ready = "2026-12-20T12:30:00Z";
    expect(
      await adapter.acceptOrder!("one", store, execution, { estimatedReadyAt: ready }),
    ).toMatchObject({ ok: true });
    expect(await adapter.rejectOrder!("two", "ITEM_UNAVAILABLE", store, execution)).toMatchObject({
      ok: true,
    });
    expect(await adapter.cancelOrder!("one", "Kitchen closed", execution)).toMatchObject({
      ok: true,
    });
    expect(
      mock.calls.slice(1).map((call) => [new URL(call.url).pathname, JSON.parse(call.body)]),
    ).toEqual([
      [
        "/v1/eats/orders/one/accept_pos_order",
        expect.objectContaining({ pickup_time: Date.parse(ready) / 1000 }),
      ],
      [
        "/v1/eats/orders/two/deny_pos_order",
        { reason: expect.objectContaining({ code: "ITEM_AVAILABILITY" }) },
      ],
      ["/v1/eats/orders/one/cancel", { reason: "OTHER", details: "Kitchen closed" }],
    ]);
    expect(
      await adapter.normalizeIncomingOrder!(
        uberOrderFixture,
        connection("provider-delivery-uber-eats", { externalStoreId: "another-store" }),
      ),
    ).toMatchObject({ ok: false });
  });

  it("uses documented OAuth scopes, order lifecycle, recovery, and store paths", async () => {
    const mock = adapterRuntime((url) => {
      if (url.hostname === "sandbox-login.uber.com")
        return json({ access_token: "uber-token", expires_in: 7200, token_type: "Bearer" });
      if (url.pathname.endsWith("/created-orders"))
        return json({
          orders: [
            { id: "uber-order-1", current_state: "CREATED", placed_at: "2026-08-29T12:00:00Z" },
          ],
        });
      return json({}, url.pathname.endsWith("/ready") ? 200 : 200);
    });
    const adapter = createUberEatsAdapter(mock.runtime);
    const connectionValue = connection("provider-delivery-uber-eats", {
      externalStoreId: "uber-store-1",
    });
    const execution = context(connectionValue, {
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    expect(
      await adapter.acceptOrder!("uber-order-1", connectionValue, execution, {
        estimatedReadyAt: "2026-08-29T12:30:00Z",
        acceptedBy: "Seramet",
      }),
    ).toMatchObject({ ok: true });
    expect(
      await adapter.rejectOrder!("uber-order-2", "ITEM_UNAVAILABLE", connectionValue, execution),
    ).toMatchObject({ ok: true });
    expect(await adapter.markOrderReady!("uber-order-1", execution)).toMatchObject({ ok: true });
    const resumeAt = "2026-08-29T15:00:00.000Z";
    expect(
      await adapter.setStoreStatus!("uber-store-1", "PAUSED", execution, { resumeAt }),
    ).toMatchObject({ ok: true });
    const paused = mock.calls.find((call) => call.url.endsWith("/update-store-status"))!;
    expect(JSON.parse(paused.body!)).toMatchObject({
      status: "OFFLINE",
      is_offline_until: resumeAt,
    });
    expect(await adapter.recoverActiveOrders!("uber-store-1", execution)).toMatchObject({
      ok: true,
      value: [expect.objectContaining({ externalOrderId: "uber-order-1" })],
    });

    const tokenCall = mock.calls.find((call) => call.url.includes("/oauth/v2/token"))!;
    expect(new URL(tokenCall.url).origin).toBe("https://sandbox-login.uber.com");
    expect(tokenCall.body).toContain("grant_type=client_credentials");
    expect(tokenCall.body).toContain("eats.store.orders.read");
    expect(mock.calls.map((call) => new URL(call.url).pathname)).toEqual(
      expect.arrayContaining([
        "/v1/delivery/order/uber-order-1/accept",
        "/v1/delivery/order/uber-order-2/deny",
        "/v1/delivery/order/uber-order-1/ready",
        "/v1/delivery/store/uber-store-1/update-store-status",
        "/v1/eats/stores/uber-store-1/created-orders",
      ]),
    );
  });

  it("serializes mapped menu IDs, lowest-denomination prices, and Unix suspension time", () => {
    const menu: NormalizedMarketplaceMenu = {
      storeId: "uber-store-1",
      currency: "KES",
      locale: "en-KE",
      menus: [{ internalId: "menu-1", name: "Main", categoryIds: ["category-1"] }],
      categories: [
        {
          internalId: "category-1",
          externalId: "uber-category-1",
          name: "Main Meals",
          itemIds: ["item-1"],
          metadata: {},
        },
      ],
      items: [
        {
          internalId: "item-1",
          externalId: "uber-item-1",
          name: "Chicken Biryani",
          price: 3000,
          available: false,
          categoryIds: ["category-1"],
          modifierGroupIds: ["group-1"],
          metadata: {},
        },
      ],
      modifierGroups: [
        {
          internalId: "group-1",
          externalId: "uber-group-1",
          name: "Extras",
          minSelections: 0,
          maxSelections: 2,
          modifiers: [
            {
              internalId: "modifier-1",
              externalId: "uber-modifier-1",
              name: "Extra gravy",
              price: 100,
              available: true,
              metadata: {},
            },
          ],
          metadata: {},
        },
      ],
      metadata: {},
    };
    expect(serializeUberMenu(menu)).toMatchObject({
      menus: [{ category_ids: ["uber-category-1"] }],
      categories: [{ entities: [{ id: "uber-item-1", type: "ITEM" }] }],
      items: [
        {
          id: "uber-item-1",
          price_info: { price: 300000 },
          suspension_info: {
            suspension: { suspend_until: 4_102_444_799 },
            overrides: [],
          },
          modifier_group_ids: { ids: ["uber-group-1"] },
        },
        {
          id: "uber-modifier-1",
          price_info: { price: 10000 },
          suspension_info: { suspension: null, overrides: [] },
        },
      ],
      modifier_groups: [{ id: "uber-group-1" }],
    });
  });
});

describe("Pass 3 Glovo Partner API contract", () => {
  it("uses tenant currency, distinguishes restaurant cash delivery and refuses unknown payment or store", async () => {
    const adapter = createGlovoAdapter();
    const store = connection("provider-delivery-glovo", { externalStoreId: "glovo-vendor-1" });
    const order = {
      ...glovoOrderFixture,
      currency: undefined,
      transport_type: "VENDOR_DELIVERY",
      payment: { ...glovoOrderFixture.payment, type: "CASH" },
    };
    const execution = { ...context(store, {}), tenantCurrency: "UGX" };
    expect(await adapter.normalizeIncomingOrder!(order, store, execution)).toMatchObject({
      ok: true,
      value: {
        currency: "UGX",
        delivery: { type: "RESTAURANT", providerManaged: false },
        payment: { externallyPaid: false, cashAmountDue: 2850, collector: "RIDER" },
      },
    });
    expect(
      await adapter.normalizeIncomingOrder!({ ...order, payment: {} }, store, execution),
    ).toMatchObject({ ok: false });
    expect(
      await adapter.normalizeIncomingOrder!(
        { ...order, client: { store_id: "wrong" } },
        store,
        execution,
      ),
    ).toMatchObject({ ok: false });
    expect(await adapter.normalizeIncomingOrder!(order, store)).toMatchObject({ ok: false });
  });
  it("requires the configured static webhook header and normalizes documented order fields", async () => {
    const adapter = createGlovoAdapter();
    const connectionValue = connection("provider-delivery-glovo", {
      chainId: "chain-1",
      externalStoreId: "glovo-vendor-1",
      webhookHeaderName: "x-glovo-token",
    });
    const rawBody = new TextEncoder().encode(JSON.stringify(glovoOrderFixture));
    const request: ProviderWebhookRequest = {
      rawBody,
      headers: { "x-glovo-token": "webhook-token" },
      connection: connectionValue,
      credentials: { webhookToken: "webhook-token" },
    };
    expect(await adapter.verifyWebhook!(request)).toBe(true);
    expect(await adapter.parseWebhook!(request)).toMatchObject({
      ok: true,
      value: { eventType: "ORDER_CREATED", externalResourceId: "glovo-order-1" },
    });
    expect(await adapter.normalizeIncomingOrder!(glovoOrderFixture, connectionValue)).toMatchObject(
      {
        ok: true,
        value: {
          providerOrderId: "glovo-order-1",
          externalStoreId: "glovo-vendor-1",
          customer: { externalCustomerId: "customer-1", name: "Amina Wanjiku" },
          pricing: {
            subtotal: 3000,
            discounts: 300,
            deliveryFee: 100,
            serviceFee: 50,
            total: 2850,
          },
          charges: [{ type: "PROMOTION", amount: 300 }],
        },
      },
    );
  });

  it("uses official token, order, catalog, and vendor status operations", async () => {
    const mock = adapterRuntime((url, init) => {
      if (url.pathname === "/v2/oauth/token")
        return json({ access_token: "glovo-token", expires_in: 7200, token_type: "Bearer" });
      if (url.pathname.endsWith("/orders/glovo-order-1") && (init.method ?? "GET") === "GET")
        return json(glovoOrderFixture);
      return json({}, (init.method ?? "GET") === "PUT" ? 202 : 200);
    });
    const adapter = createGlovoAdapter(mock.runtime);
    const connectionValue = connection("provider-delivery-glovo", {
      chainId: "chain-1",
      externalStoreId: "glovo-vendor-1",
      webhookHeaderName: "x-glovo-token",
    });
    const execution = context(connectionValue, {
      clientId: "client-id",
      clientSecret: "client-secret",
      webhookToken: "webhook-token",
    });
    expect(
      await adapter.acceptOrder!("glovo-order-1", connectionValue, execution, {
        estimatedReadyAt: "2026-08-29T12:30:00Z",
      }),
    ).toMatchObject({ ok: true });
    expect(
      await adapter.syncAvailability!(
        {
          externalItemId: "dish-1",
          internalItemId: "item-1",
          available: false,
          quantityAvailable: 0,
        },
        connectionValue,
        execution,
      ),
    ).toMatchObject({ ok: true });
    expect(
      await adapter.updateItemPrice!(
        { externalItemId: "dish-1", internalItemId: "item-1", price: 3200, currency: "KES" },
        execution,
      ),
    ).toMatchObject({ ok: true });
    expect(await adapter.setStoreStatus!("glovo-vendor-1", "PAUSED", execution)).toMatchObject({
      ok: true,
    });

    const paths = mock.calls.map((call) => new URL(call.url).pathname);
    expect(paths).toEqual(
      expect.arrayContaining([
        "/v2/oauth/token",
        "/v2/chains/chain-1/orders/glovo-order-1",
        "/v2/chains/chain-1/vendors/glovo-vendor-1/catalog",
        "/v2/chains/chain-1/vendors/glovo-vendor-1/status",
      ]),
    );
    const accepted = mock.calls.find(
      (call) => call.method === "PUT" && call.url.endsWith("/orders/glovo-order-1"),
    )!;
    expect(JSON.parse(accepted.body)).toMatchObject({
      order_id: "glovo-order-1",
      status: "ACCEPTED",
      accepted_for: "2026-08-29T12:30:00.000Z",
    });
    const priceUpdate = mock.calls.find(
      (call) => call.method === "PUT" && call.body.includes('"price":3200'),
    );
    expect(priceUpdate).toBeDefined();
  });

  it("enforces transport-specific ready and dispatched states", async () => {
    const mock = adapterRuntime((url, init) => {
      if (url.pathname === "/v2/oauth/token")
        return json({ access_token: "glovo-token", expires_in: 7200 });
      if ((init.method ?? "GET") === "GET") return json(glovoOrderFixture);
      return json({}, 200);
    });
    const adapter = createGlovoAdapter(mock.runtime);
    const connectionValue = connection("provider-delivery-glovo", {
      chainId: "chain-1",
      externalStoreId: "glovo-vendor-1",
    });
    const execution = context(connectionValue, {
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    expect(await adapter.markOrderReady!("glovo-order-1", execution)).toMatchObject({ ok: true });
    expect(
      await adapter.updateStatus!("glovo-order-1", "DISPATCHED", connectionValue, execution),
    ).toMatchObject({ ok: false, code: "UNSUPPORTED" });
  });
});

describe("Pass 3 Bolt Food boundary", () => {
  it("returns SPEC_REQUIRED instead of simulated provider success", async () => {
    const adapter = createBoltFoodAdapter();
    const connectionValue = connection("provider-delivery-bolt-food", {});
    const execution = context(connectionValue, {});
    expect(adapter.definition.capabilities).toEqual([]);
    expect(await adapter.getOrder!("bolt-order", execution)).toMatchObject({
      ok: false,
      code: "SPEC_REQUIRED",
    });
    expect(await adapter.healthCheck(connectionValue, execution)).toMatchObject({
      status: "CONFIG_REQUIRED",
    });
  });
});

describe("scheduled orders from the apps", () => {
  const uber = createUberEatsAdapter();
  const uberConnection = connection("provider-delivery-uber-eats", {
    externalStoreId: "uber-store-1",
  });
  const uberOrder = (fields: Record<string, unknown>) => ({
    ...structuredClone(uberOrderFixture),
    ...fields,
  });

  it("does not mark an ordinary Uber order as scheduled because of its ready estimate", async () => {
    const normalized = await uber.normalizeIncomingOrder!(
      uberOrder({ estimated_ready_for_pickup_at: "2026-08-29T12:20:00+03:00" }),
      uberConnection,
    );
    expect(normalized.ok && normalized.value.scheduledFor).toBeUndefined();
    expect(normalized.ok && normalized.value.scheduledReadyAt).toBeUndefined();
  });

  it("reads Uber's scheduled delivery time and pickup time", async () => {
    const normalized = await uber.normalizeIncomingOrder!(
      uberOrder({
        scheduled_order_info: { deliver_at: "2026-08-29T19:00:00+03:00" },
        estimated_ready_for_pickup_at: "2026-08-29T18:45:00+03:00",
      }),
      uberConnection,
    );
    expect(normalized).toMatchObject({
      ok: true,
      value: {
        scheduledFor: "2026-08-29T19:00:00+03:00",
        scheduledReadyAt: "2026-08-29T18:45:00+03:00",
      },
    });
  });

  it("treats an Uber ready time an hour or more after placement as scheduled", async () => {
    const normalized = await uber.normalizeIncomingOrder!(
      uberOrder({ estimated_ready_for_pickup_at: "2026-08-29T14:30:00+03:00" }),
      uberConnection,
    );
    expect(normalized.ok && normalized.value.scheduledReadyAt).toBe("2026-08-29T14:30:00+03:00");
  });

  it("refuses an Uber order whose total has no currency instead of assuming one", async () => {
    const order = structuredClone(uberOrderFixture);
    const total: { amount: number; currency_code?: string } = order.payment.charges.total;
    delete total.currency_code;
    expect(await uber.normalizeIncomingOrder!(order, uberConnection)).toMatchObject({
      ok: false,
      code: "VALIDATION",
      retryable: false,
    });
  });

  it("reads Uber amounts in the smallest unit of the order's own currency", async () => {
    // UGX has no minor unit, so 3000 is UGX 3,000; a fixed factor of 100 would make it UGX 30.
    const toUgx = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(toUgx);
      if (!value || typeof value !== "object") return value;
      const row = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, toUgx(entry)]),
      );
      if (row["currency_code"] === "KES") {
        row["currency_code"] = "UGX";
        row["amount"] = Number(row["amount"]) / 100;
      }
      return row;
    };
    const normalized = await uber.normalizeIncomingOrder!(toUgx(uberOrderFixture), uberConnection);
    expect(normalized).toMatchObject({
      ok: true,
      value: { currency: "UGX", pricing: { subtotal: 3000, total: 3000 } },
    });
  });

  it("applies Uber's fulfilment-issue resolution as an order update fetched from Uber", async () => {
    const rawBody = new TextEncoder().encode(
      JSON.stringify({
        event_type: "order.fulfillment_issues.resolved",
        event_id: "event-fulfilment-1",
        meta: { resource_id: "uber-order-1", user_id: "uber-store-1" },
      }),
    );
    expect(uber.definition.capabilities).toContain("ORDER_MODIFICATIONS");
    expect(
      await uber.parseWebhook!({
        rawBody,
        headers: {},
        connection: uberConnection,
        credentials: {},
      }),
    ).toMatchObject({
      ok: true,
      value: {
        eventType: "ORDER_UPDATED",
        externalResourceId: "uber-order-1",
        requiresOrderFetch: true,
      },
    });
  });

  it("prices an Uber menu in the minor unit of the menu currency", () => {
    const menu: NormalizedMarketplaceMenu = {
      storeId: "uber-store-1",
      currency: "UGX",
      locale: "en-UG",
      menus: [{ internalId: "menu-1", name: "Main", categoryIds: ["category-1"] }],
      categories: [{ internalId: "category-1", name: "Mains", itemIds: ["item-1"], metadata: {} }],
      items: [
        {
          internalId: "item-1",
          name: "Rolex",
          price: 5000,
          available: true,
          categoryIds: ["category-1"],
          modifierGroupIds: [],
          metadata: {},
        },
      ],
      modifierGroups: [],
      metadata: {},
    };
    expect(serializeUberMenu(menu).items).toMatchObject([{ price_info: { price: 5000 } }]);
  });

  it("reads a Glovo pre-order's promised delivery time", async () => {
    const glovo = createGlovoAdapter();
    const glovoConnection = connection("provider-delivery-glovo", {
      chainId: "chain-1",
      externalStoreId: "glovo-vendor-1",
      webhookHeaderName: "x-glovo-token",
    });
    const preorder = {
      ...structuredClone(glovoOrderFixture),
      isPreorder: true,
      promised_for: "2026-08-29T19:00:00Z",
    };
    const normalized = await glovo.normalizeIncomingOrder!(preorder, glovoConnection);
    expect(normalized.ok && normalized.value.scheduledFor).toBe("2026-08-29T19:00:00Z");
    const asap = await glovo.normalizeIncomingOrder!(
      { ...structuredClone(glovoOrderFixture), promised_for: "2026-08-29T12:40:00Z" },
      glovoConnection,
    );
    expect(asap.ok && asap.value.scheduledFor).toBeUndefined();
  });
});
