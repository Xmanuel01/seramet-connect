import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { products } from "@/platform/demo/legacy-ui-fixtures";
import {
  createTestDeliveryAdapter,
  testDeliveryDefinition,
  type TestDeliveryControls,
} from "@/integrations/delivery/test-delivery-provider";
import { createDefaultProviderRegistry, ProviderRegistry } from "@/integrations/provider-registry";
import { StaticCredentialResolver } from "@/integrations/runtime/credential-resolver";
import { createIntegrationRuntime } from "@/integrations/runtime/create-runtime";
import {
  AuthenticationError,
  ProviderUnavailableError,
  RateLimitError,
} from "@/integrations/runtime/integration-errors";
import {
  createIntegrationRepository,
  resetIntegrationMemoryForTests,
} from "@/integrations/runtime/integration-repository";
import type { ExternalResourceMapping, IntegrationDeadLetter } from "@/integrations/runtime/models";
import { ProviderHttpClient } from "@/integrations/runtime/provider-http-client";
import {
  redactSensitive,
  StructuredIntegrationLogger,
  type IntegrationLogEntry,
} from "@/integrations/runtime/redaction";
import { RetryService } from "@/integrations/runtime/retry-service";
import type { NormalizedExternalOrder } from "@/integrations/types";
import type { ServerActor } from "@/lib/seramet-auth";
import { TransactionConflictError, type TransactionRepository } from "@/lib/seramet-repository";
import { appReceiptOf } from "@/integrations/marketplace/app-receipt";
import { kitchenObligationToPrintOrder } from "@/lib/print-order-adapter";
import { waitingAppOrders } from "@/integrations/marketplace/attention";
import { bookMarketplaceOrderSentFromCart } from "@/integrations/marketplace/accepted-order-booking";
import {
  createEmptyTransactionState,
  TransactionEngine,
  type TransactionState,
} from "@/lib/transaction-engine";
import { createInitialTransactionState } from "@/testing/transaction-state-fixture";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";

const connectionId = "connection-test-delivery";
const externalStoreId = "external-store-001";
const externalItemId = "external-item-001";
const internalItemId = "product-internal-001";
const externalModifierId = "external-modifier-001";
const internalModifierId = "modifier-internal-001";

class TestTransactionRepository implements TransactionRepository {
  readonly authoritative = false;
  state = createEmptyTransactionState(DEMO_TENANT_ID);
  idempotency = new Map<string, import("@/lib/seramet-repository").IdempotencyRecord>();
  providerEvents: import("@/lib/seramet-repository").ProviderWebhookEvent[] = [];
  async migrate() {}
  currentRevision = 0;
  async revision() {
    return this.currentRevision;
  }
  async loadStateWithRevision(tenantId: string) {
    return { revision: this.currentRevision, state: await this.loadState(tenantId) };
  }
  async commitMutation(): Promise<never> {
    throw new Error("Typed transaction commands are not used by this integration fixture");
  }
  async loadState(tenantId: string) {
    return tenantId === this.state.tenantId
      ? structuredClone(this.state)
      : createEmptyTransactionState(tenantId);
  }
  async saveState(
    state: TransactionState,
    actor: ServerActor,
    _reason?: string,
    options?: { expectedRevision?: number },
  ) {
    if (state.tenantId !== actor.tenantId) throw new Error("Cross tenant");
    if (
      options?.expectedRevision !== undefined &&
      options.expectedRevision !== this.currentRevision
    )
      throw new TransactionConflictError("State changed since it was loaded");
    this.state = structuredClone(state);
    this.currentRevision += 1;
  }
  async getIdempotency(tenantId: string, key: string) {
    return this.idempotency.get(`${tenantId}:${key}`) ?? null;
  }
  async saveIdempotency(record: import("@/lib/seramet-repository").IdempotencyRecord) {
    this.idempotency.set(`${record.tenantId}:${record.key}`, record);
  }
  async appendProviderEvent(event: import("@/lib/seramet-repository").ProviderWebhookEvent) {
    this.providerEvents.push(event);
  }
}

type Fixture = ReturnType<typeof fixture>;

function fixture(
  controls: TestDeliveryControls = {},
  options: {
    storeMapping?: boolean;
    itemMapping?: boolean;
    unmappedItemPolicy?: string;
    acceptancePolicy?: string;
    retry?: RetryService;
    catalog?: () => Promise<typeof products>;
  } = {},
) {
  const state = createDefaultDemoPlatformState();
  state.providers.push(testDeliveryDefinition);
  state.connections.push({
    id: connectionId,
    tenantId: DEMO_TENANT_ID,
    branchId: DEMO_WESTLANDS_BRANCH_ID,
    providerId: testDeliveryDefinition.id,
    environment: "SANDBOX",
    status: "CONFIGURED",
    displayName: "Test delivery sandbox",
    configuration: {
      orderChannelId: "channel-test-delivery",
      unmappedItemPolicy: options.unmappedItemPolicy ?? "AUTO_REJECT",
      acceptancePolicy: options.acceptancePolicy ?? "AUTO_ACCEPT_VALID",
      availabilitySyncEnabled: true,
      priceSyncEnabled: true,
      storeStatusSyncEnabled: true,
      settlementAccountId: "Marketplace Receivables - Test",
    },
    secretReference: "secret://test/delivery",
    metadata: {},
    consecutiveFailures: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  state.orderChannels.push({
    id: "channel-test-delivery",
    tenantId: DEMO_TENANT_ID,
    code: "TEST_DELIVERY",
    displayName: "Test Delivery",
    channelType: "MARKETPLACE",
    enabled: true,
    deliveryProviderConnectionId: connectionId,
    requiresCustomer: false,
    requiresTable: false,
    requiresAddress: true,
    isExternallyPaid: true,
    sortOrder: 99,
    metadata: {},
  });
  const configuration = new ConfigurationRepository(state);
  setConfigurationRepositoryForTests(configuration);
  const registry = new ProviderRegistry().register(createTestDeliveryAdapter(controls));
  const repository = createIntegrationRepository();
  const transactions = new TestTransactionRepository();
  const retry =
    options.retry ??
    new RetryService(
      { maxAttempts: 3, initialDelayMs: 1, maxDelayMs: 4, jitterRatio: 0 },
      async () => undefined,
      () => 0.5,
    );
  const runtime = createIntegrationRuntime(
    {},
    {
      configuration,
      registry,
      repository,
      transactions,
      credentials: new StaticCredentialResolver({
        "secret://test/delivery": { webhookSecret: "test-signature" },
      }),
      retry,
      catalog: options.catalog ?? (async () => products),
    },
  );
  const now = new Date().toISOString();
  const mappings: ExternalResourceMapping[] = [];
  if (options.storeMapping !== false)
    mappings.push({
      id: "mapping-store",
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      connectionId,
      providerId: testDeliveryDefinition.id,
      resourceType: "STORE",
      internalId: DEMO_WESTLANDS_BRANCH_ID,
      externalId: externalStoreId,
      status: "MAPPED",
      metadata: {},
      createdAt: now,
      updatedAt: now,
    });
  if (options.itemMapping !== false)
    mappings.push({
      id: "mapping-item",
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      connectionId,
      providerId: testDeliveryDefinition.id,
      resourceType: "ITEM",
      internalId: internalItemId,
      externalId: externalItemId,
      status: "MAPPED",
      metadata: {},
      createdAt: now,
      updatedAt: now,
    });
  mappings.push({
    id: "mapping-modifier",
    tenantId: DEMO_TENANT_ID,
    branchId: DEMO_WESTLANDS_BRANCH_ID,
    connectionId,
    providerId: testDeliveryDefinition.id,
    resourceType: "MODIFIER",
    internalId: internalModifierId,
    externalId: externalModifierId,
    status: "MAPPED",
    metadata: {},
    createdAt: now,
    updatedAt: now,
  });
  return {
    runtime,
    repository,
    transactions,
    configuration,
    controls,
    registry,
    ready: Promise.all(mappings.map((mapping) => repository.upsertMapping(mapping))),
  };
}

function order(overrides: Partial<NormalizedExternalOrder> = {}): NormalizedExternalOrder {
  return {
    providerOrderId: "external-order-001",
    connectionId,
    externalStoreId,
    orderType: "DELIVERY",
    createdAt: new Date().toISOString(),
    currency: "KES",
    customer: { name: "Test customer", phone: "254700000000" },
    delivery: { type: "PROVIDER", providerManaged: true, address: "Test address" },
    items: [
      {
        externalItemId,
        name: "Mapped dish",
        quantity: 2,
        unitPrice: 500,
        total: 1000,
        modifiers: [],
        notes: "No chilli",
      },
    ],
    pricing: { subtotal: 1000, discounts: 0, taxes: 0, total: 1000 },
    payment: {
      externallyPaid: true,
      providerPaymentReference: "provider-payment-001",
      amountPaid: 1000,
    },
    ...overrides,
  };
}

function webhook(externalOrder = order(), eventId = "event-001", eventType = "ORDER_CREATED") {
  const rawBody = new TextEncoder().encode(
    JSON.stringify({
      eventId,
      eventType,
      resourceId: externalOrder.providerOrderId,
      storeId: externalOrder.externalStoreId,
      order: externalOrder,
    }),
  );
  return {
    tenantId: DEMO_TENANT_ID,
    providerCode: testDeliveryDefinition.code,
    connectionId,
    rawBody,
    headers: { "x-test-signature": "test-signature", "x-correlation-id": `corr-${eventId}` },
  };
}

beforeEach(() => resetIntegrationMemoryForTests());
afterEach(() => {
  setConfigurationRepositoryForTests(undefined);
  vi.restoreAllMocks();
});

/** Staff send an accepted app order from the till's cart, as the till's send-to-kitchen does. */
function sendFromCart(f: { transactions: { state: TransactionState } }, index = 0) {
  const id = f.transactions.state.orders[index]!.id;
  f.transactions.state = bookMarketplaceOrderSentFromCart(
    TransactionEngine.sendToKitchen(f.transactions.state, id, "Cashier"),
    id,
  );
}

describe("Pass 2 acceptance A-V", () => {
  it("A. valid webhook creates exactly one immutable event", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    const events = await f.repository.listEvents(DEMO_TENANT_ID);
    expect(events).toHaveLength(1);
    expect(events[0]?.status).toBe("PROCESSED");
    expect(events[0]?.payload).toBeTruthy();
  });

  it("B. duplicate webhook does not create a duplicate order", async () => {
    const f = fixture();
    await f.ready;
    const first = await f.runtime.handleWebhook(webhook());
    const duplicate = await f.runtime.handleWebhook(webhook());
    expect(first.duplicate).toBe(false);
    expect(duplicate.duplicate).toBe(true);
    expect(f.transactions.state.orders).toHaveLength(1);
    expect(await f.repository.listEvents(DEMO_TENANT_ID)).toHaveLength(1);
  });

  it("C. invalid webhook signature is rejected before persistence", async () => {
    const f = fixture();
    await f.ready;
    const input = webhook();
    input.headers["x-test-signature"] = "wrong";
    await expect(f.runtime.handleWebhook(input)).rejects.toMatchObject({
      code: "WEBHOOK_VERIFICATION",
    });
    expect(await f.repository.listEvents(DEMO_TENANT_ID)).toHaveLength(0);
  });

  it("D. Tenant A cannot access Tenant B integration records", async () => {
    const f = fixture();
    await f.ready;
    await f.repository.upsertMapping({
      id: "tenant-b-map",
      tenantId: "tenant-b",
      connectionId: "connection-b",
      providerId: "provider-b",
      resourceType: "ITEM",
      internalId: "internal-b",
      externalId: "external-b",
      status: "MAPPED",
      metadata: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    expect(await f.repository.listMappings(DEMO_TENANT_ID)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "tenant-b-map" })]),
    );
    expect(
      await f.repository.getMapping(DEMO_TENANT_ID, "connection-b", "ITEM", "external-b"),
    ).toBeNull();
  });

  it("E. branch store mapping resolves to the configured branch", async () => {
    const f = fixture();
    await f.ready;
    const result = await f.runtime.handleWebhook(webhook());
    expect(result.result).toMatchObject({ branchId: DEMO_WESTLANDS_BRANCH_ID });
    expect(f.transactions.state.orders[0]?.branchId).toBe(DEMO_WESTLANDS_BRANCH_ID);
  });

  it("F. unknown store produces a durable mapping issue", async () => {
    const f = fixture({}, { storeMapping: false });
    await f.ready;
    await expect(f.runtime.handleWebhook(webhook())).rejects.toMatchObject({ code: "MAPPING" });
    const events = await f.repository.listEvents(DEMO_TENANT_ID);
    expect(events[0]?.status).toBe("DEAD_LETTER");
    expect((await f.repository.listDeadLetters(DEMO_TENANT_ID))[0]?.error).toContain("store");
  });

  it("G. external item mapping resolves to the internal product", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    expect(f.transactions.state.orders[0]?.lines[0]?.productId).toBe(internalItemId);
  });

  it("H. unmapped item follows AUTO_REJECT and USE_EXTERNAL_DESCRIPTION policies", async () => {
    const safe = fixture({}, { itemMapping: false });
    await safe.ready;
    await expect(safe.runtime.handleWebhook(webhook())).rejects.toMatchObject({ code: "MAPPING" });
    expect(safe.transactions.state.orders).toHaveLength(0);
    resetIntegrationMemoryForTests();
    const permissive = fixture(
      {},
      { itemMapping: false, unmappedItemPolicy: "USE_EXTERNAL_DESCRIPTION" },
    );
    await permissive.ready;
    await permissive.runtime.handleWebhook(
      webhook(order({ providerOrderId: "external-order-description" }), "event-description"),
    );
    expect(permissive.transactions.state.orders[0]?.lines[0]?.name).toBe("Mapped dish");
    expect(permissive.transactions.state.orders[0]?.lines[0]?.productId).toBeUndefined();
  });

  it("I. auto acceptance only occurs after mapping and channel validation", async () => {
    const controls: TestDeliveryControls = { acceptedOrders: [] };
    const f = fixture(controls);
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    const acceptance = (await f.repository.listOutbox(DEMO_TENANT_ID)).find(
      (record) => record.eventType === "ORDER_ACCEPTED",
    );
    expect(acceptance).toBeTruthy();
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, acceptance!.id);
    expect(controls.acceptedOrders).toEqual(["external-order-001"]);
    // Accepted orders wait in the till's cart until staff send them to the kitchen.
    expect(f.transactions.state.orders[0]?.status).toBe("OPEN");
    sendFromCart(f);
    expect(f.transactions.state.orders[0]?.status).toBe("SENT_TO_KITCHEN");
    resetIntegrationMemoryForTests();
    const invalid = fixture({ acceptedOrders: [] }, { itemMapping: false });
    await invalid.ready;
    await expect(invalid.runtime.handleWebhook(webhook())).rejects.toBeTruthy();
    expect(invalid.controls.acceptedOrders).toEqual([]);
  });

  it("J. outbox sends a provider event once for a repeated idempotency key", async () => {
    const controls: TestDeliveryControls = { acceptedOrders: [] };
    const f = fixture(controls);
    await f.ready;
    const input = {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      connectionId,
      eventType: "ORDER_ACCEPTED",
      resourceType: "ORDER",
      resourceId: "outbound-order",
      payload: {},
      idempotencyKey: "outbox-once",
    };
    const first = await f.runtime.enqueueOutbound(input);
    const second = await f.runtime.enqueueOutbound(input);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, first.record.id);
    expect(controls.acceptedOrders).toEqual(["outbound-order"]);
  });

  it("K. transient provider failures retry and eventually succeed", async () => {
    const controls: TestDeliveryControls = {
      failuresRemaining: 2,
      failureCode: "PROVIDER_UNAVAILABLE",
      acceptedOrders: [],
    };
    const f = fixture(controls);
    await f.ready;
    const queued = await f.runtime.enqueueOutbound({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      eventType: "ORDER_ACCEPTED",
      resourceType: "ORDER",
      resourceId: "retry-order",
      payload: {},
      idempotencyKey: "retry-transient",
    });
    const result = await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id);
    expect(result.status).toBe("PROCESSED");
    expect(result.attemptCount).toBe(3);
    expect(controls.acceptedOrders).toEqual(["retry-order"]);
  });

  it("L. permanent provider failure is not retried endlessly", async () => {
    const controls: TestDeliveryControls = { failuresRemaining: 5, failureCode: "AUTHENTICATION" };
    const f = fixture(controls);
    await f.ready;
    const queued = await f.runtime.enqueueOutbound({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      eventType: "ORDER_ACCEPTED",
      resourceType: "ORDER",
      resourceId: "auth-order",
      payload: {},
      idempotencyKey: "permanent",
    });
    const result = await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id);
    expect(result.status).toBe("DEAD_LETTER");
    expect(result.attemptCount).toBe(1);
  });

  it("M. Retry-After delay is respected", async () => {
    const delays: number[] = [];
    const retry = new RetryService(
      { maxAttempts: 2, initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 },
      async (ms) => {
        delays.push(ms);
      },
      () => 0.5,
    );
    const f = fixture(
      { failuresRemaining: 1, failureCode: "RATE_LIMITED", retryAfterMs: 2500, acceptedOrders: [] },
      { retry },
    );
    await f.ready;
    const queued = await f.runtime.enqueueOutbound({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      eventType: "ORDER_ACCEPTED",
      resourceType: "ORDER",
      resourceId: "rate-order",
      payload: {},
      idempotencyKey: "rate-limit",
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id);
    expect(delays).toEqual([2500]);
  });

  describe("menu updates and the provider's speed limit", () => {
    const dish = (id: string) => ({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      connectionId,
      eventType: "ITEM_AVAILABILITY",
      resourceType: "ITEM",
      resourceId: id,
      payload: { externalItemId: id, internalItemId: id, available: true },
      idempotencyKey: `dish:${id}`,
    });
    const order = (eventType: string) => ({
      ...dish("app-order"),
      eventType,
      resourceType: "ORDER",
      payload: eventType === "ORDER_REJECTED" ? { reason: "ITEM_MAPPING_ERROR" } : {},
      idempotencyKey: eventType,
    });

    it("waits without failing, and holds back the other dishes instead of asking for each", async () => {
      const controls: TestDeliveryControls = { dishesRateLimited: true };
      const f = fixture(controls);
      await f.ready;
      const first = await f.runtime.enqueueOutbound(dish("one"));
      const second = await f.runtime.enqueueOutbound(dish("two"));
      const waiting = await f.runtime.processOutboxRecord(DEMO_TENANT_ID, first.record.id);
      const held = await f.runtime.processOutboxRecord(DEMO_TENANT_ID, second.record.id);
      for (const record of [waiting, held]) {
        expect(record).toMatchObject({ status: "RETRY_PENDING", attemptCount: 0 });
        expect(Date.parse(record.nextAttemptAt!)).toBeGreaterThan(Date.now() + 50_000);
      }
      expect(controls.dishCalls).toEqual(["one"]);
      expect(await f.repository.listDeadLetters(DEMO_TENANT_ID)).toHaveLength(0);

      // The pause is for dishes only: the store can still open, and orders are still answered.
      const open = await f.runtime.queueStoreStatus(DEMO_TENANT_ID, connectionId, "OPEN");
      expect((await f.runtime.processOutboxRecord(DEMO_TENANT_ID, open.record.id)).status).toBe(
        "PROCESSED",
      );
      const refusal = await f.runtime.enqueueOutbound(order("ORDER_REJECTED"));
      await f.runtime.processOutboxRecord(DEMO_TENANT_ID, refusal.record.id);
      expect(controls.rejectedOrders).toEqual(["app-order"]);

      controls.dishesRateLimited = false;
      const real = Date.now;
      vi.spyOn(Date, "now").mockImplementation(() => real() + 61_000);
      await f.runtime.processDueOutbox(DEMO_TENANT_ID);
      expect(controls.availabilitySyncs).toHaveLength(2);
    });

    it("sends an acceptance again after the provider refused it as too many requests", async () => {
      const controls: TestDeliveryControls = { failuresRemaining: 1, failureCode: "RATE_LIMITED" };
      const f = fixture(controls);
      await f.ready;
      const accept = await f.runtime.enqueueOutbound({
        ...order("ORDER_ACCEPTED"),
        payload: { decisionKey: "decision-1" },
      });
      await f.runtime.processOutboxRecord(DEMO_TENANT_ID, accept.record.id);
      expect(controls.acceptedOrders).toEqual(["app-order"]);
    });

    it("sends availability only for changed dishes and leaves them following stock", async () => {
      const controls: TestDeliveryControls = {};
      const f = fixture(controls);
      await f.ready;
      for (const row of await f.repository.listMappings(DEMO_TENANT_ID, connectionId))
        if (row.resourceType.startsWith("MODIFIER"))
          await f.repository.deleteMapping(DEMO_TENANT_ID, row.id);
      const first = await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId);
      const { menu, preview } = first;
      expect(first.changes.length).toBeGreaterThan(0);
      await f.runtime.queueMenuSync(DEMO_TENANT_ID, connectionId, {
        confirmedMenuHash: preview.menuHash,
        allowDestructive: true,
      });
      const changes = async () =>
        (await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId)).changes;
      // On its way, then confirmed: nothing is left to send, also for dishes taken off.
      expect(await changes()).toEqual([]);
      await f.runtime.processDueOutbox(DEMO_TENANT_ID);
      expect(controls.menuSyncs).toHaveLength(1);
      expect(await changes()).toEqual([]);
      expect(await f.runtime.queueAvailabilityDifferences(DEMO_TENANT_ID, connectionId)).toEqual({
        queued: 0,
        total: menu.items.length,
      });
      expect(
        (await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId)).unconfirmedPrices,
      ).toEqual([]);

      const changed = (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
        (row) => row.resourceType === "ITEM" && row.internalId === menu.items[0]!.internalId,
      )!;
      await f.repository.replaceMapping(changed, {
        ...changed,
        metadata: {
          ...changed.metadata,
          lastAvailabilitySync: { available: !menu.items[0]!.available },
        },
      });
      expect(await changes()).toEqual([
        { internalId: menu.items[0]!.internalId, name: menu.items[0]!.name, kind: "STOCK" },
      ]);
      expect(
        (await f.runtime.queueAvailabilityDifferences(DEMO_TENANT_ID, connectionId)).queued,
      ).toBe(1);
      await f.runtime.processDueOutbox(DEMO_TENANT_ID);
      expect(controls.availabilitySyncs).toHaveLength(1);
      expect(
        (await f.runtime.queueAvailabilityDifferences(DEMO_TENANT_ID, connectionId)).queued,
      ).toBe(0);
      const after = (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
        (row) => row.id === changed.id,
      );
      expect(after?.metadata["availabilityOverride"]).toBeUndefined();
    });
  });

  it("lets staff answer again when the app never confirmed, and only while it still waits", async () => {
    const controls: TestDeliveryControls = { ordersById: {} };
    const f = fixture(controls, { acceptancePolicy: "MANUAL" });
    await f.ready;
    await f.runtime.handleWebhook({ ...webhook() });
    controls.failuresRemaining = 3;
    const held = f.transactions.state.orders[0]!;
    const accept = () =>
      f.runtime.decideMarketplaceOrder({
        tenantId: DEMO_TENANT_ID,
        branchId: DEMO_WESTLANDS_BRANCH_ID,
        orderId: held.id,
        actorId: "cashier",
        decision: "ACCEPT",
        prepMinutes: 20,
      });
    const first = await accept();
    const failed = await f.runtime.processOutboxRecord(DEMO_TENANT_ID, first!.record.id);
    expect(failed.status).toBe("DEAD_LETTER");
    controls.failuresRemaining = 0;

    controls.ordersById!["external-order-001"] = order({ providerStatus: "CANCELED" });
    await expect(accept()).rejects.toThrow("already cancelled");

    controls.ordersById!["external-order-001"] = order({ providerStatus: "CREATED" });
    const second = await accept();
    expect(second!.record.id).not.toBe(first!.record.id);
    // A double tap is still one answer.
    expect((await accept())!.record.id).toBe(second!.record.id);
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, second!.record.id);
    expect(controls.acceptedOrders).toEqual(["external-order-001"]);
    expect(f.transactions.state.orders[0]?.status).toBe("OPEN");
  });

  it("shows staff an order with an unknown dish unless the store refuses them", async () => {
    const controls: TestDeliveryControls = {};
    const f = fixture(controls, { itemMapping: false, unmappedItemPolicy: "NOT_SET" });
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    expect(f.transactions.state.orders).toMatchObject([{ status: "HELD" }]);
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(controls.rejectedOrders ?? []).toEqual([]);
  });

  it("recognises a choice Seramet published by the id the provider echoes back", async () => {
    const catalog = [
      {
        ...products[0]!,
        modifierGroups: [
          {
            id: "size",
            name: "Size",
            minimum: 1,
            maximum: 1,
            required: true,
            options: [{ id: "large", name: "Large", priceMinor: 0, available: true }],
          },
        ],
      },
    ] as unknown as typeof products;
    const f = fixture({}, { itemMapping: false, catalog: async () => catalog });
    await f.ready;
    const choice = { externalModifierId: "x", publishedInternalId: "large", name: "Large" };
    await f.runtime.handleWebhook(
      webhook(
        order({
          items: [
            {
              externalItemId: "provider-generated-id",
              publishedInternalId: products[0]!.id,
              name: products[0]!.name,
              quantity: 2,
              unitPrice: 500,
              total: 1000,
              modifiers: [{ ...choice, quantity: 1, unitPrice: 0 }],
            },
          ],
        }),
      ),
    );
    expect(f.transactions.state.orders[0]?.lines[0]?.itemNote).toBe("Large");
  });

  it("N. retry exhaustion creates a dead-letter record", async () => {
    const f = fixture({ failuresRemaining: 9, failureCode: "PROVIDER_UNAVAILABLE" });
    await f.ready;
    const queued = await f.runtime.enqueueOutbound({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      eventType: "ORDER_ACCEPTED",
      resourceType: "ORDER",
      resourceId: "dead-order",
      payload: { safe: true },
      idempotencyKey: "dead-letter",
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id);
    const letters = await f.repository.listDeadLetters(DEMO_TENANT_ID);
    expect(letters).toHaveLength(1);
    expect(letters[0]).toMatchObject({
      sourceType: "OUTBOX",
      providerId: testDeliveryDefinition.id,
      attemptCount: 3,
      status: "OPEN",
    });
  });

  it("O. manual replay creates a new attempt and keeps the original", async () => {
    const f = fixture();
    await f.ready;
    const handled = await f.runtime.handleWebhook(webhook());
    const replay = await f.runtime.replayEvent(DEMO_TENANT_ID, handled.eventId, "manager-1");
    const events = await f.repository.listEvents(DEMO_TENANT_ID);
    expect(events).toHaveLength(2);
    expect(replay.originalEventId).toBe(handled.eventId);
    expect(replay.replayEventId).not.toBe(handled.eventId);
    expect(events.find((item) => item.id === handled.eventId)?.status).toBe("PROCESSED");
  });

  it("P. connection health opens the circuit after repeated failures", async () => {
    const f = fixture({ failuresRemaining: 10 });
    await f.ready;
    await f.runtime.testConnection(DEMO_TENANT_ID, connectionId);
    await f.runtime.testConnection(DEMO_TENANT_ID, connectionId);
    const health = await f.runtime.testConnection(DEMO_TENANT_ID, connectionId);
    expect(health.circuitState).toBe("OPEN");
    expect(health.consecutiveFailures).toBeGreaterThanOrEqual(3);
  });

  it("Q. secrets never appear in serialized frontend configuration", async () => {
    const f = fixture();
    await f.ready;
    const current = f.configuration
      .listConnections(DEMO_TENANT_ID)
      .find((item) => item.id === connectionId)!;
    f.configuration.upsertConnection(DEMO_TENANT_ID, {
      ...current,
      configuration: {
        publicStore: "store",
        apiKey: "secret-api",
        nested: { clientSecret: "secret-client", safe: "yes" },
      },
    });
    const serialized = JSON.stringify(f.configuration.snapshot());
    expect(serialized).not.toContain("secret-api");
    expect(serialized).not.toContain("secret-client");
    expect(serialized).toContain("publicStore");
  });

  it("R. secrets are redacted from logs and errors", () => {
    const value = redactSensitive({
      authorization: "Bearer secret-token",
      nested: { password: "secret-password", safe: "visible" },
    });
    expect(JSON.stringify(value)).not.toContain("secret-token");
    expect(JSON.stringify(value)).not.toContain("secret-password");
    expect(value).toMatchObject({ authorization: "[REDACTED]", nested: { safe: "visible" } });
  });

  it("S. sandbox cannot use the production base URL", async () => {
    const client = new ProviderHttpClient(new StructuredIntegrationLogger());
    await expect(
      client.request({
        tenantId: DEMO_TENANT_ID,
        connectionId,
        providerId: testDeliveryDefinition.id,
        environment: "SANDBOX",
        operation: "isolation",
        correlationId: "corr",
        baseUrls: { SANDBOX: "https://api.example.com", PRODUCTION: "https://api.example.com" },
        path: "/orders",
      }),
    ).rejects.toMatchObject({ code: "ENVIRONMENT_ISOLATION" });
  });

  it("T. a custom provider registers without modifying POS modules", () => {
    const custom = createTestDeliveryAdapter();
    const registry = new ProviderRegistry().register(custom);
    expect(registry.get(testDeliveryDefinition.id)).toBe(custom);
    expect(registry.list("RECEIVE_ORDERS")).toHaveLength(1);
  });

  it("U. existing Daraja and spec-gated payment adapters remain registered", () => {
    const registry = createDefaultProviderRegistry({});
    expect(registry.get("provider-daraja").definition.capabilities).toContain("PAYMENT_PROMPT");
    expect(registry.get("provider-tendepay").definition.capabilities).toEqual([]);
  });

  it("V. existing order and KDS workflow remains operational", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    const created = f.transactions.state.orders[0]!;
    // Marketplace orders arrive held; the kitchen sees them once they are released and sent.
    const preparing = TransactionEngine.setProductionStationStatus(
      dispatchToKitchen(f.transactions.state, created.id),
      created.id,
      created.lines[0]!.productionStation!,
      "PREPARING",
      "Chef",
    );
    expect(preparing.orders[0]?.status).toBe("IN_PROGRESS");
    expect(preparing.orders[0]?.lines[0]?.productionStatus).toBe("PREPARING");
  });

  it("does not activate an order connection without its branch store mapping", async () => {
    const f = fixture({}, { storeMapping: false });
    await f.ready;
    const validation = await f.runtime.validateConnection(DEMO_TENANT_ID, connectionId);
    const health = await f.runtime.testConnection(DEMO_TENANT_ID, connectionId);
    const connection = f.configuration
      .listConnections(DEMO_TENANT_ID)
      .find((item) => item.id === connectionId);
    expect(validation.valid).toBe(false);
    expect(validation.issues.join(" ")).toContain("provider store");
    expect(health.status).toBe("CONFIG_REQUIRED");
    expect(connection?.status).toBe("CONFIGURED");
  });

  it("routes a confirmed payment callback through the transaction engine", async () => {
    const f = fixture();
    await f.ready;
    f.transactions.state = createInitialTransactionState();
    const intent = f.transactions.state.paymentIntents[0]!;
    const callback = webhook(order(), "provider-payment-confirmed", "PAYMENT_CONFIRMED");
    callback.rawBody = new TextEncoder().encode(
      JSON.stringify({
        eventId: "provider-payment-confirmed",
        eventType: "PAYMENT_CONFIRMED",
        resourceId: intent.id,
      }),
    );
    const handled = await f.runtime.handleWebhook(callback);
    expect(handled.result).toMatchObject({ paymentIntentId: intent.id, status: "SUCCEEDED" });
    expect(f.transactions.state.paymentIntents.find((item) => item.id === intent.id)?.status).toBe(
      "SUCCEEDED",
    );
    expect(
      (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
        (mapping) => mapping.resourceType === "PAYMENT",
      ),
    ).toMatchObject({ internalId: intent.id, externalId: "provider-payment-confirmed" });
  });

  it("blocks outbound provider calls while the circuit is open", async () => {
    const controls: TestDeliveryControls = { failuresRemaining: 3, acceptedOrders: [] };
    const f = fixture(controls);
    await f.ready;
    await f.runtime.testConnection(DEMO_TENANT_ID, connectionId);
    await f.runtime.testConnection(DEMO_TENANT_ID, connectionId);
    await f.runtime.testConnection(DEMO_TENANT_ID, connectionId);
    controls.failuresRemaining = 0;
    const queued = await f.runtime.enqueueOutbound({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      eventType: "ORDER_ACCEPTED",
      resourceType: "ORDER",
      resourceId: "circuit-order",
      payload: {},
      idempotencyKey: "circuit-open",
    });
    const result = await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id);
    expect(result.status).toBe("DEAD_LETTER");
    expect(controls.acceptedOrders).toEqual([]);
  });
});

describe("Pass 2 failure injection", () => {
  async function httpFailure(status: number, headers: Record<string, string> = {}) {
    const logs: IntegrationLogEntry[] = [];
    const client = new ProviderHttpClient(
      new StructuredIntegrationLogger((entry) => logs.push(entry)),
      (async () =>
        new Response(JSON.stringify({ error: "safe" }), { status, headers })) as typeof fetch,
    );
    const request = client.request({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      providerId: testDeliveryDefinition.id,
      environment: "SANDBOX",
      operation: `http-${status}`,
      correlationId: `corr-${status}`,
      baseUrls: { SANDBOX: "https://sandbox.example.com", PRODUCTION: "https://api.example.com" },
      path: "/failure",
    });
    return { request, logs };
  }

  it.each([
    [401, "AUTHENTICATION", false],
    [403, "AUTHORIZATION", false],
    [409, "HTTP_409", false],
    [500, "PROVIDER_UNAVAILABLE", true],
  ])("classifies HTTP %s correctly", async (status, code, retryable) => {
    const { request } = await httpFailure(status as number);
    await expect(request).rejects.toMatchObject({ code, retryable });
  });

  it("classifies HTTP 429 with Retry-After", async () => {
    const { request } = await httpFailure(429, { "retry-after": "3" });
    await expect(request).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryable: true,
      retryAfterMs: 3000,
    });
  });

  it("classifies timeout as retryable", async () => {
    const client = new ProviderHttpClient(
      new StructuredIntegrationLogger(),
      ((_: unknown, init?: RequestInit) =>
        new Promise((_, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          ),
        )) as typeof fetch,
    );
    await expect(
      client.request({
        tenantId: DEMO_TENANT_ID,
        connectionId,
        providerId: testDeliveryDefinition.id,
        environment: "SANDBOX",
        operation: "timeout",
        correlationId: "corr-timeout",
        baseUrls: { SANDBOX: "https://sandbox.example.com", PRODUCTION: "https://api.example.com" },
        path: "/slow",
        timeoutMs: 1,
      }),
    ).rejects.toMatchObject({ code: "TIMEOUT", retryable: true });
  });

  it("rejects malformed provider payload", async () => {
    const f = fixture();
    await f.ready;
    await expect(
      f.runtime.handleWebhook({ ...webhook(), rawBody: new TextEncoder().encode("not-json") }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    expect(await f.repository.listEvents(DEMO_TENANT_ID)).toHaveLength(0);
  });

  it("handles out-of-order cancellation without creating an order", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(webhook(order(), "event-cancel-first", "ORDER_CANCELLED"));
    expect(f.transactions.state.orders).toHaveLength(0);
    expect((await f.repository.listEvents(DEMO_TENANT_ID))[0]?.status).toBe("PROCESSED");
  });

  it("does not expose credentials in structured provider call logs", async () => {
    const logs: IntegrationLogEntry[] = [];
    const client = new ProviderHttpClient(
      new StructuredIntegrationLogger((entry) => logs.push(entry)),
      (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
    );
    await client.request({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      providerId: testDeliveryDefinition.id,
      environment: "SANDBOX",
      operation: "redaction",
      correlationId: "corr-log",
      baseUrls: { SANDBOX: "https://sandbox.example.com", PRODUCTION: "https://api.example.com" },
      path: "/ok",
      headers: { authorization: "Bearer should-not-log" },
    });
    expect(JSON.stringify(logs)).not.toContain("should-not-log");
  });
});

describe("Pass 3 marketplace acceptance", () => {
  it("recovers a provider-confirmed uncertain decision without resending acceptance", async () => {
    const controls: TestDeliveryControls = { acceptedOrders: [] };
    const f = fixture(controls, { acceptancePolicy: "MANUAL" });
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    const created = f.transactions.state.orders[0]!;
    const queued = await f.runtime.decideMarketplaceOrder({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      orderId: created.id,
      actorId: "manager",
      decision: "ACCEPT",
      prepMinutes: 20,
    });
    controls.failuresRemaining = 4;
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id);
    const externalId = created.externalSource!.externalOrderId;
    controls.ordersById = {
      [externalId]: order({ providerOrderId: externalId, providerStatus: "CREATED" }),
    };
    await expect(
      f.runtime.recoverMarketplaceDecision(
        DEMO_TENANT_ID,
        DEMO_WESTLANDS_BRANCH_ID,
        queued.record.id,
        "manager",
      ),
    ).rejects.toThrow("not confirmed");
    controls.ordersById[externalId]!.providerStatus = "ACCEPTED";
    await f.runtime.recoverMarketplaceDecision(
      DEMO_TENANT_ID,
      DEMO_WESTLANDS_BRANCH_ID,
      queued.record.id,
      "manager",
    );
    await f.runtime.recoverMarketplaceDecision(
      DEMO_TENANT_ID,
      DEMO_WESTLANDS_BRANCH_ID,
      queued.record.id,
      "manager",
    );
    expect(controls.acceptedOrders).toEqual([]);
    expect(f.transactions.state.marketplaceReceivables).toHaveLength(0);
    expect(f.transactions.state.orders[0]?.status).toBe("OPEN");
    sendFromCart(f);
    expect(f.transactions.state.marketplaceReceivables).toHaveLength(1);
    expect(f.transactions.state.orders[0]?.status).toBe("SENT_TO_KITCHEN");
    expect(
      (await f.repository.listDeadLetters(DEMO_TENANT_ID)).every(
        (row) => row.status === "RESOLVED",
      ),
    ).toBe(true);
    await expect(
      f.runtime.recoverMarketplaceDecision(
        DEMO_TENANT_ID,
        "wrong-branch",
        queued.record.id,
        "manager",
      ),
    ).rejects.toThrow("not found");
  });

  it("allows only one of two concurrent conflicting decisions", async () => {
    const f = fixture({}, { acceptancePolicy: "MANUAL" });
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    const input = {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      orderId: f.transactions.state.orders[0]!.id,
      actorId: "manager",
    };
    const results = await Promise.allSettled([
      f.runtime.decideMarketplaceOrder({ ...input, decision: "ACCEPT", prepMinutes: 20 }),
      f.runtime.decideMarketplaceOrder({ ...input, decision: "REJECT", reason: "Sold out" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await f.repository.listOutbox(DEMO_TENANT_ID)).toHaveLength(1);
  });

  it("does not send a superseded availability request or overwrite the current result", async () => {
    const controls: TestDeliveryControls = { availabilitySyncs: [] };
    const f = fixture(controls);
    await f.ready;
    const input = {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId,
      manual: true,
      actorId: "manager",
    };
    const old = await f.runtime.queueAvailabilitySync({ ...input, available: false });
    const current = await f.runtime.queueAvailabilitySync({ ...input, available: true });
    expect(old[0]!.record.id).not.toBe(current[0]!.record.id);
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, current[0]!.record.id);
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, old[0]!.record.id);
    expect(controls.availabilitySyncs).toHaveLength(1);
    expect(controls.availabilitySyncs![0]).toMatchObject({ available: true });
    const saved = await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    );
    expect(saved?.syncStatus).toBe("SYNCED");
    expect(saved?.metadata["availabilityOverride"]).toMatchObject({ available: true });
  });

  it("recovers a saved timer once and preserves a later manual override", async () => {
    const f = fixture();
    await f.ready;
    const mapping = (await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    ))!;
    await f.repository.upsertMapping({ ...mapping, internalId: products[0]!.id });
    const input = {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId: products[0]!.id,
      manual: true,
      actorId: "manager",
    };
    const restoreAt = new Date(Date.now() + 60_000);
    await f.runtime.queueAvailabilitySync({
      ...input,
      available: false,
      restoreAt: restoreAt.toISOString(),
    });
    await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID, restoreAt);
    const restored = (await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    ))!;
    expect(restored.metadata["availabilityOverride"]).toMatchObject({
      actorId: "system:scheduled-restoration",
    });
    expect(restored.metadata["availabilityOverride"]).not.toHaveProperty("restoreAt");
    const count = (await f.repository.listOutbox(DEMO_TENANT_ID)).length;
    await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID, restoreAt);
    expect(await f.repository.listOutbox(DEMO_TENANT_ID)).toHaveLength(count);
    await f.runtime.queueAvailabilitySync({ ...input, available: false });
    await f.runtime.recoverMarketplaceAvailability(
      DEMO_TENANT_ID,
      new Date(restoreAt.getTime() + 600_000),
    );
    expect(
      (await f.repository.getMapping(DEMO_TENANT_ID, connectionId, "ITEM", externalItemId))
        ?.metadata["availabilityOverride"],
    ).toMatchObject({ available: false, actorId: "manager" });
  });

  it("defers catalog writes while another worker owns the store lease", async () => {
    const controls: TestDeliveryControls = { availabilitySyncs: [] };
    const f = fixture(controls);
    await f.ready;
    const queued = await f.runtime.queueAvailabilitySync({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId,
      available: false,
      manual: true,
    });
    const mapping = (await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "STORE",
      externalStoreId,
    ))!;
    await f.repository.upsertMapping({
      ...mapping,
      metadata: {
        catalogWriteLease: {
          token: "another-worker",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    });
    const result = await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued[0]!.record.id);
    expect(result.status).toBe("RETRY_PENDING");
    expect(result.attemptCount).toBe(0);
    expect(controls.availabilitySyncs).toHaveLength(0);
    await f.repository.upsertMapping(mapping);
    expect((await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued[0]!.record.id)).status).toBe(
      "PROCESSED",
    );
    expect(controls.availabilitySyncs).toHaveLength(1);
  });

  it("HC-003/004 rejects schedules outside the bounded horizon before queuing provider work", async () => {
    const f = fixture();
    await f.ready;
    const tooLate = new Date(Date.now() + 8 * 24 * 60 * 60_000).toISOString();
    const snapshot = async () =>
      structuredClone({
        outbox: await f.repository.listOutbox(DEMO_TENANT_ID),
        mappings: await f.repository.listMappings(DEMO_TENANT_ID),
      });
    const before = await snapshot();
    await expect(
      f.runtime.queueStoreStatus(DEMO_TENANT_ID, connectionId, "PAUSED", { startsAt: tooLate }),
    ).rejects.toThrow("start time");
    expect(await snapshot()).toEqual(before);
    await expect(
      f.runtime.queueStoreStatus(DEMO_TENANT_ID, connectionId, "PAUSED", { resumeAt: tooLate }),
    ).rejects.toThrow("reopening time");
    expect(await snapshot()).toEqual(before);
    await expect(
      f.runtime.queueAvailabilitySync({
        tenantId: DEMO_TENANT_ID,
        branchId: DEMO_WESTLANDS_BRANCH_ID,
        internalItemId,
        available: false,
        manual: true,
        connectionIds: [connectionId],
        restoreAt: tooLate,
      }),
    ).rejects.toThrow("restoration time");
    expect(await snapshot()).toEqual(before);
  });

  it("HC-007 rejects fractional, zero and over-maximum preparation minutes server-side", async () => {
    const f = fixture({}, { acceptancePolicy: "MANUAL" });
    await f.ready;
    const connection = f.configuration
      .listConnections(DEMO_TENANT_ID)
      .find((row) => row.id === connectionId)!;
    f.configuration.upsertConnection(DEMO_TENANT_ID, {
      ...connection,
      configuration: { ...connection.configuration, maximumPrepMinutes: 17 },
    });
    await f.runtime.handleWebhook(webhook());
    for (const prepMinutes of [0, 1.5, 18, NaN])
      await expect(
        f.runtime.decideMarketplaceOrder({
          tenantId: DEMO_TENANT_ID,
          branchId: DEMO_WESTLANDS_BRANCH_ID,
          orderId: f.transactions.state.orders[0]!.id,
          actorId: "manager",
          decision: "ACCEPT",
          prepMinutes,
        }),
      ).rejects.toThrow("between 1 and 17");
  });

  it("takes the preparation time from the app, even past the restaurant's own limit", async () => {
    const f = fixture({}, { acceptancePolicy: "MANUAL" });
    await f.ready;
    const connection = f.configuration
      .listConnections(DEMO_TENANT_ID)
      .find((row) => row.id === connectionId)!;
    f.configuration.upsertConnection(DEMO_TENANT_ID, {
      ...connection,
      configuration: { ...connection.configuration, maximumPrepMinutes: 17 },
    });
    await f.runtime.handleWebhook(
      webhook(order({ estimatedReadyAt: new Date(Date.now() + 40 * 60_000).toISOString() })),
    );
    const created = f.transactions.state.orders[0]!;
    expect(created.externalSource!.metadata["estimatedPrepMinutes"]).toBe(40);
    const [waiting] = await waitingAppOrders(
      undefined,
      f.configuration,
      f.transactions.state,
      DEMO_TENANT_ID,
      DEMO_WESTLANDS_BRANCH_ID,
    );
    expect(waiting).toMatchObject({
      prepMinutes: 40,
      maximumPrepMinutes: 40,
      readyBy: appReceiptOf(created)!.readyBy,
    });
    const accept = (prepMinutes: number) =>
      f.runtime.decideMarketplaceOrder({
        tenantId: DEMO_TENANT_ID,
        branchId: DEMO_WESTLANDS_BRANCH_ID,
        orderId: created.id,
        actorId: "manager",
        decision: "ACCEPT",
        prepMinutes,
      });
    await expect(accept(42)).rejects.toThrow("between 1 and 41");
    await expect(accept(40)).resolves.toMatchObject({ created: true });
  });

  it("persists timed store pauses, skips superseded writes and restores only the current pause", async () => {
    const controls: TestDeliveryControls = { storeStatuses: [] };
    const f = fixture(controls);
    await f.ready;
    const resumeAt = new Date(Date.now() + 60_000).toISOString();
    const pause = await f.runtime.queueStoreStatus(DEMO_TENANT_ID, connectionId, "PAUSED", {
      resumeAt,
      actorId: "manager",
    });
    const close = await f.runtime.queueStoreStatus(
      DEMO_TENANT_ID,
      connectionId,
      "CLOSED_TEMPORARILY",
      { actorId: "manager" },
    );
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, pause.record.id);
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, close.record.id);
    await f.runtime.recoverMarketplaceStores(DEMO_TENANT_ID, new Date(Date.parse(resumeAt) + 1));
    expect(controls.storeStatuses).toEqual(["CLOSED_TEMPORARILY"]);
    await f.runtime.queueStoreStatus(DEMO_TENANT_ID, connectionId, "PAUSED", {
      resumeAt,
      actorId: "manager",
    });
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    await f.runtime.recoverMarketplaceStores(DEMO_TENANT_ID, new Date(Date.parse(resumeAt) + 1));
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(controls.storeStatuses).toEqual(["CLOSED_TEMPORARILY", "PAUSED", "OPEN"]);
    const mapping = await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "STORE",
      externalStoreId,
    );
    expect(mapping?.metadata["confirmedStoreStatus"]).toBe("OPEN");
    expect(mapping?.metadata["storeOverride"]).not.toHaveProperty("resumeAt", resumeAt);
  });

  it("persists future pauses without dispatching early and cancels superseded schedules", async () => {
    const controls: TestDeliveryControls = { storeStatuses: [] };
    const f = fixture(controls);
    await f.ready;
    const start = Date.now() + 900_000;
    const startsAt = new Date(start).toISOString();
    const resumeAt = new Date(start + 1_800_000).toISOString();
    await expect(
      f.runtime.queueStoreStatus(DEMO_TENANT_ID, connectionId, "PAUSED", {
        startsAt,
        resumeAt: new Date(start - 1).toISOString(),
      }),
    ).rejects.toThrow("reopening time");
    const queued = await f.runtime.queueStoreStatus(DEMO_TENANT_ID, connectionId, "PAUSED", {
      startsAt,
      resumeAt,
      actorId: "manager",
    });
    expect(queued.record.nextAttemptAt).toBe(startsAt);
    await f.runtime.recoverMarketplaceStores(DEMO_TENANT_ID);
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect((await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id)).status).toBe(
      "PENDING",
    );
    expect(controls.storeStatuses).toEqual([]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(start + 1);
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(controls.storeStatuses).toEqual(["PAUSED"]);
    await f.runtime.recoverMarketplaceStores(DEMO_TENANT_ID, new Date(Date.parse(resumeAt) + 1));
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(controls.storeStatuses).toEqual(["PAUSED", "OPEN"]);
    const second = await f.runtime.queueStoreStatus(DEMO_TENANT_ID, connectionId, "PAUSED", {
      startsAt: new Date(start + 3_600_000).toISOString(),
    });
    const reopen = await f.runtime.queueStoreStatus(DEMO_TENANT_ID, connectionId, "OPEN");
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, reopen.record.id);
    clock.mockReturnValue(start + 3_600_001);
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, second.record.id);
    expect(controls.storeStatuses).toEqual(["PAUSED", "OPEN", "OPEN"]);
  });

  it("updates preparation time only after acceptance and provider confirmation", async () => {
    const controls: TestDeliveryControls = { readyTimes: [] };
    const f = fixture(controls);
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    const input = {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      orderId: f.transactions.state.orders[0]!.id,
      actorId: "manager",
      readyAt: new Date(Date.now() + 900_000).toISOString(),
    };
    await expect(f.runtime.queueReadyTime(input)).rejects.toThrow("Only accepted");
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    const before = f.transactions.state.orders[0]!.externalSource!.estimatedReadyAt;
    const queued = await f.runtime.queueReadyTime(input);
    expect(f.transactions.state.orders[0]!.externalSource!.estimatedReadyAt).toBe(before);
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id);
    expect(controls.readyTimes).toEqual([input.readyAt]);
    expect(f.transactions.state.orders[0]!.externalSource!.estimatedReadyAt).toBe(input.readyAt);
    await expect(f.runtime.queueReadyTime({ ...input, branchId: "another" })).rejects.toThrow();
  });

  it("does not send a queued update after its connection is disabled", async () => {
    const controls: TestDeliveryControls = { priceSyncs: [] };
    const f = fixture(controls);
    await f.ready;
    const queued = await f.runtime.queuePriceSync({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      internalItemId,
      price: 600,
      currency: "KES",
    });
    const connection = f.configuration
      .listConnections(DEMO_TENANT_ID)
      .find((row) => row.id === connectionId)!;
    f.configuration.upsertConnection(DEMO_TENANT_ID, { ...connection, status: "DISABLED" });
    await expect(f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id)).rejects.toThrow(
      "disabled",
    );
    await expect(f.runtime.queueStoreStatus(DEMO_TENANT_ID, connectionId, "OPEN")).rejects.toThrow(
      "disabled",
    );
    await expect(
      f.runtime.queuePriceSync({
        tenantId: DEMO_TENANT_ID,
        connectionId,
        internalItemId,
        price: 700,
        currency: "KES",
      }),
    ).rejects.toThrow("disabled");
    expect(controls.priceSyncs).toEqual([]);
  });

  it("sends a menu the store had before, and a failed one, again", async () => {
    const controls: TestDeliveryControls = {};
    const f = fixture(controls);
    await f.ready;
    await f.repository.deleteMapping(DEMO_TENANT_ID, "mapping-modifier");
    const send = async () => {
      const { preview } = await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId);
      return f.runtime.queueMenuSync(DEMO_TENANT_ID, connectionId, {
        confirmedMenuHash: preview.menuHash,
        allowDestructive: true,
      });
    };
    await send();
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    const first = await send();
    // Pressed twice before it left: still one message.
    expect((await send()).queued.record.id).toBe(first.queued.record.id);
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(controls.menuSyncs).toHaveLength(2);
    await send();
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(controls.menuSyncs).toHaveLength(3);
  });

  it("does not confirm newer edits when an older menu upload finishes", async () => {
    const f = fixture();
    await f.ready;
    await f.repository.deleteMapping(DEMO_TENANT_ID, "mapping-modifier");
    const linked = await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    );
    const itemId = products[0]!.id;
    await f.repository.upsertMapping({ ...linked!, internalId: itemId });
    const { preview } = await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId);
    const upload = await f.runtime.queueMenuSync(DEMO_TENANT_ID, connectionId, {
      confirmedMenuHash: preview.menuHash,
    });
    vi.spyOn(f.registry.get(testDeliveryDefinition.id), "syncMenu").mockImplementationOnce(
      async () => {
        await f.runtime.queuePriceSync({
          tenantId: DEMO_TENANT_ID,
          connectionId,
          internalItemId: itemId,
          price: 701,
          currency: "KES",
        });
        await f.runtime.queueAvailabilitySync({
          tenantId: DEMO_TENANT_ID,
          branchId: DEMO_WESTLANDS_BRANCH_ID,
          internalItemId: itemId,
          available: false,
          manual: true,
        });
        return { ok: true, value: { synced: true } };
      },
    );
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, upload.queued.record.id);
    const mapping = await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    );
    expect(mapping?.syncStatus).toBe("PENDING");
    expect(mapping?.metadata["confirmedPriceVersion"]).not.toBe(
      (mapping?.metadata["priceOverride"] as { version: string }).version,
    );
    expect(
      (mapping?.metadata["lastAvailabilitySync"] as { availabilityVersion?: string })
        .availabilityVersion,
    ).not.toBe((mapping?.metadata["availabilityOverride"] as { version: string }).version);
    await f.runtime.recoverMarketplaceEdits(DEMO_TENANT_ID);
    await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID);
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    const latest = await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId);
    expect(latest.menu.items.find((item) => item.internalId === itemId)).toMatchObject({
      price: 701,
      available: false,
    });
  });

  it("does not offer a refused availability change again every minute", async () => {
    const f = fixture();
    await f.ready;
    const internalItemId = products[0]!.id;
    const linked = await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    );
    await f.repository.upsertMapping({ ...linked!, internalId: internalItemId });
    await f.runtime.queueAvailabilitySync({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId,
      available: true,
      manual: true,
    });
    const pending = await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    );
    expect((await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID)).recovered).toContain(
      internalItemId,
    );
    await f.repository.upsertMapping({ ...pending!, syncStatus: "FAILED" });
    expect((await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID)).recovered).toEqual([]);

    // A new answer from staff is still sent.
    await f.runtime.queueAvailabilitySync({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId,
      available: false,
      manual: true,
    });
    expect((await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID)).recovered).toContain(
      internalItemId,
    );
  });

  it("sends a dish change again after a passing failure, but not a refused one", async () => {
    const controls: TestDeliveryControls = { availabilitySyncs: [], priceSyncs: [] };
    const f = fixture(controls);
    await f.ready;
    const internalItemId = products[0]!.id;
    const dish = () =>
      f.repository.getMapping(DEMO_TENANT_ID, connectionId, "ITEM", externalItemId);
    await f.repository.upsertMapping({ ...(await dish())!, internalId: internalItemId });
    const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    const change = { tenantId: DEMO_TENANT_ID, internalItemId, manual: true } as const;

    controls.failuresRemaining = 100;
    const off = await f.runtime.queueAvailabilitySync({
      ...change,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      available: false,
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, off[0]!.record.id);
    expect((await dish())?.syncStatus).toBe("FAILED");

    // Not at once, then once, and never the same resend twice.
    controls.failuresRemaining = 0;
    expect(
      (await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID, later(5))).recovered,
    ).toEqual([]);
    await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID, later(16));
    await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID, later(17));
    const waiting = (await f.repository.listOutbox(DEMO_TENANT_ID)).filter(
      (row) => row.eventType === "ITEM_AVAILABILITY" && row.status === "PENDING",
    );
    expect(waiting).toHaveLength(1);
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, waiting[0]!.id);
    expect(controls.availabilitySyncs).toHaveLength(1);
    expect((await dish())?.syncStatus).toBe("SYNCED");

    // A refusal is final: staff see it, and it is not repeated.
    controls.failuresRemaining = 1;
    controls.failureCode = "VALIDATION";
    const price = await f.runtime.queuePriceSync({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      internalItemId,
      price: 650,
      currency: "KES",
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, price.record.id);
    expect((await dish())?.syncStatus).toBe("FAILED");
    const before = (await f.repository.listOutbox(DEMO_TENANT_ID)).length;
    await f.runtime.recoverMarketplaceEdits(DEMO_TENANT_ID, later(24 * 60));
    expect(await f.repository.listOutbox(DEMO_TENANT_ID)).toHaveLength(before);
    expect(controls.priceSyncs).toEqual([]);
  });

  it("sends a failed stock update again with the stock of that moment", async () => {
    const controls: TestDeliveryControls = { availabilitySyncs: [] };
    const f = fixture(controls);
    await f.ready;
    const internalItemId = products[0]!.id;
    const dish = () =>
      f.repository.getMapping(DEMO_TENANT_ID, connectionId, "ITEM", externalItemId);
    await f.repository.upsertMapping({ ...(await dish())!, internalId: internalItemId });
    controls.failuresRemaining = 100;
    const sent = await f.runtime.queueAvailabilitySync({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId,
      available: false,
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, sent[0]!.record.id);
    expect((await dish())?.syncStatus).toBe("FAILED");
    controls.failuresRemaining = 0;
    const portions = vi
      .spyOn(TransactionEngine, "getProductAvailability")
      .mockReturnValue({ available: true, portions: 7 } as never);
    const due = new Date(Date.now() + 16 * 60_000);
    expect((await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID, due)).recovered).toEqual(
      [internalItemId],
    );
    expect((await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID, due)).recovered).toEqual(
      [],
    );
    portions.mockRestore();
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(controls.availabilitySyncs).toEqual([
      expect.objectContaining({ available: true, quantityAvailable: 7 }),
    ]);
    expect((await dish())?.syncStatus).toBe("SYNCED");
    // It still follows stock: nothing was marked as set by hand.
    expect((await dish())?.metadata["availabilityOverride"]).toBeUndefined();
  });

  it("does not send a price again once staff switched price sending off", async () => {
    const controls: TestDeliveryControls = { priceSyncs: [], failuresRemaining: 100 };
    const f = fixture(controls);
    await f.ready;
    const linked = (await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    ))!;
    const internalItemId = products[0]!.id;
    await f.repository.upsertMapping({ ...linked, internalId: internalItemId });
    const price = await f.runtime.queuePriceSync({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      internalItemId,
      price: 650,
      currency: "KES",
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, price.record.id);
    controls.failuresRemaining = 0;
    const queued = async () => (await f.repository.listOutbox(DEMO_TENANT_ID)).length;
    const before = await queued();
    const due = new Date(Date.now() + 16 * 60_000);
    const switchedOff = vi.spyOn(f.configuration, "listConnections").mockReturnValue(
      f.configuration.listConnections(DEMO_TENANT_ID).map((row) => ({
        ...row,
        configuration: { ...row.configuration, priceSyncEnabled: false },
      })),
    );
    await f.runtime.recoverMarketplaceEdits(DEMO_TENANT_ID, due);
    expect(await queued()).toBe(before);
    switchedOff.mockRestore();
    await f.runtime.recoverMarketplaceEdits(DEMO_TENANT_ID, due);
    expect(await queued()).toBe(before + 1);
  });

  it("sends changes refused before resends were kept, a few each minute", async () => {
    const f = fixture();
    await f.ready;
    const linked = (await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    ))!;
    for (let index = 0; index < 25; index += 1)
      await f.repository.upsertMapping({
        ...linked,
        id: `limited-${index}`,
        internalId: `limited-${index}`,
        externalId: `limited-${index}`,
        syncStatus: "FAILED",
        lastError: "Provider rate limit reached",
        metadata: { availabilityOverride: { version: `version-${index}`, available: true } },
      });
    const started = async () =>
      (await f.repository.listMappings(DEMO_TENANT_ID)).filter(
        (row) => row.syncStatus === "PENDING",
      ).length;
    await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID);
    expect(await started()).toBe(10);
    await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID);
    await f.runtime.recoverMarketplaceAvailability(DEMO_TENANT_ID);
    expect(await started()).toBe(25);
  });

  it("follows up a hand-typed app order without a connected app, and still sends stock", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    const internalItemId = products[0]!.id;
    const linked = await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    );
    await f.repository.upsertMapping({ ...linked!, internalId: internalItemId });
    const order = f.transactions.state.orders[0]!;
    order.externalSource = { ...order.externalSource!, connectionId: "manual:phone-app" };
    const result = await f.runtime.dispatchTransactionDomainEvents(
      DEMO_TENANT_ID,
      {
        orderEvents: [
          {
            orderId: order.id,
            branchId: order.branchId!,
            connectionId: "manual:phone-app",
            externalOrderId: order.externalSource.externalOrderId,
            kind: "READY",
            changedAt: new Date().toISOString(),
          },
        ],
        availability: [{ branchId: order.branchId!, productId: internalItemId }],
      },
      f.transactions.state,
    );
    expect(result).toEqual({ readyQueued: 0, availabilityQueued: 1, cancellationsQueued: 0 });
  });

  it("keeps the latest channel price and availability independently confirmed", async () => {
    const controls: TestDeliveryControls = { priceSyncs: [] };
    const f = fixture(controls);
    await f.ready;
    const internalItemId = products[0]!.id;
    const linked = await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    );
    await f.repository.upsertMapping({ ...linked!, internalId: internalItemId });
    const old = await f.runtime.queuePriceSync({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      internalItemId,
      price: 650,
      currency: "KES",
    });
    const latest = await f.runtime.queuePriceSync({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      internalItemId,
      price: 700,
      currency: "KES",
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, latest.record.id);
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, old.record.id);
    expect(controls.priceSyncs).toHaveLength(1);
    expect(
      (await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId)).menu.items[0]?.price,
    ).toBe(700);
    const availability = await f.runtime.queueAvailabilitySync({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId,
      available: false,
      manual: true,
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, availability[0]!.record.id);
    await f.runtime.recoverMarketplaceEdits(DEMO_TENANT_ID);
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(controls.priceSyncs).toHaveLength(1);
    const mapping = await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    );
    expect(mapping?.metadata["lastAvailabilitySync"]).toMatchObject({ available: false });
    expect(mapping?.metadata["lastPriceSync"]).toMatchObject({ price: 700 });
  });

  it("does not accept an order that was cancelled while its decision was queued", async () => {
    const controls: TestDeliveryControls = { acceptedOrders: [] };
    const f = fixture(controls);
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    await f.runtime.handleWebhook(webhook(order(), "cancel-before-accept", "ORDER_CANCELLED"));
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(controls.acceptedOrders).toHaveLength(0);
    expect(f.transactions.state.orders[0]?.status).toBe("CANCELLED");
    expect(f.transactions.state.marketplaceReceivables).toHaveLength(0);
  });

  it("queues one staff decision and posts financials/kitchen only after provider confirmation", async () => {
    const controls: TestDeliveryControls = { acceptedOrders: [] };
    const f = fixture(controls, { acceptancePolicy: "MANUAL" });
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    const created = f.transactions.state.orders[0]!;
    expect(created.status).toBe("HELD");
    expect(f.transactions.state.marketplaceReceivables).toHaveLength(0);
    expect(f.transactions.state.journalEntries).toHaveLength(0);
    const input = {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      orderId: created.id,
      actorId: "manager",
      decision: "ACCEPT" as const,
      prepMinutes: 20,
    };
    const first = await f.runtime.decideMarketplaceOrder(input);
    const duplicate = await f.runtime.decideMarketplaceOrder(input);
    expect(first.record.id).toBe(duplicate.record.id);
    expect(controls.acceptedOrders).toEqual([]);
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, first.record.id);
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, first.record.id);
    expect(controls.acceptedOrders).toHaveLength(1);
    expect(f.transactions.state.orders[0]?.status).toBe("OPEN");
    expect(f.transactions.state.marketplaceReceivables).toHaveLength(0);
    sendFromCart(f);
    expect(f.transactions.state.orders[0]?.status).toBe("SENT_TO_KITCHEN");
    expect(
      f.transactions.state.orders[0]?.externalSource?.metadata["acceptanceConfirmedAt"],
    ).toBeTruthy();
    expect(f.transactions.state.marketplaceReceivables).toHaveLength(1);
    expect(f.transactions.state.receipts).toHaveLength(0);
    await expect(
      f.runtime.decideMarketplaceOrder({ ...input, decision: "REJECT", reason: "Sold out" }),
    ).rejects.toThrow("Another decision");
    await expect(
      f.runtime.decideMarketplaceOrder({ ...input, branchId: "another-branch" }),
    ).rejects.toThrow("not found");
  });

  it("rejects a reviewed order without creating revenue or cash", async () => {
    const f = fixture({}, { acceptancePolicy: "MANUAL" });
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    const queued = await f.runtime.decideMarketplaceOrder({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      orderId: f.transactions.state.orders[0]!.id,
      actorId: "manager",
      decision: "REJECT",
      reason: "Item unavailable",
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id);
    expect(f.transactions.state.orders[0]?.status).toBe("CANCELLED");
    expect(f.transactions.state.marketplaceReceivables).toHaveLength(0);
    expect(f.transactions.state.payments).toHaveLength(0);
  });

  it("rejects on an app that cannot be told, only after staff confirm they rejected it there", async () => {
    const capabilities = testDeliveryDefinition.capabilities;
    const index = capabilities.indexOf("REJECT_ORDER");
    capabilities.splice(index, 1);
    try {
      const f = fixture({}, { acceptancePolicy: "MANUAL" });
      await f.ready;
      await f.runtime.handleWebhook(webhook());
      const input = {
        tenantId: DEMO_TENANT_ID,
        branchId: DEMO_WESTLANDS_BRANCH_ID,
        orderId: f.transactions.state.orders[0]!.id,
        actorId: "manager",
        reason: "Out of chicken",
      };
      await expect(
        f.runtime.decideMarketplaceOrder({ ...input, decision: "REJECT" }),
      ).rejects.toThrow(/Reject it on the .* tablet/);
      await expect(f.runtime.rejectInProviderApp(input)).rejects.toThrow(/tablet first/);
      const outboxBefore = (await f.repository.listOutbox(DEMO_TENANT_ID)).length;
      await f.runtime.rejectInProviderApp({ ...input, rejectedInProviderApp: true });
      const order = f.transactions.state.orders[0]!;
      expect(order.status).toBe("CANCELLED");
      expect(order.externalSource?.metadata["rejectedInProviderAppBy"]).toBe("manager");
      expect(f.transactions.state.marketplaceReceivables).toHaveLength(0);
      // Nothing is sent to an app that cannot receive it.
      expect((await f.repository.listOutbox(DEMO_TENANT_ID)).length).toBe(outboxBefore);
    } finally {
      capabilities.splice(index, 0, "REJECT_ORDER");
    }
  });

  it("lets staff answer again when a send stopped part-way, without sending twice by itself", async () => {
    const controls: TestDeliveryControls = { acceptedOrders: [], ordersById: {} };
    const f = fixture(controls, { acceptancePolicy: "MANUAL" });
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    const { record } = await f.runtime.decideMarketplaceOrder({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      orderId: f.transactions.state.orders[0]!.id,
      actorId: "manager",
      decision: "ACCEPT",
      prepMinutes: 20,
    });
    // The server that claimed the send was stopped before the app answered.
    const claim = (at: number) => ({
      id: "claim",
      tenantId: DEMO_TENANT_ID,
      connectionId,
      key: `outbound-confirmation:${record.id}`,
      eventId: record.id,
      status: "PROCESSING" as const,
      createdAt: new Date(at).toISOString(),
      updatedAt: new Date(at).toISOString(),
    });
    const claimed = await f.repository.claimIdempotency(claim(Date.now()));
    const again = () => f.runtime.processOutboxRecord(DEMO_TENANT_ID, record.id);
    expect((await again()).status).toBe("PROCESSING");
    await f.repository.replaceIdempotency(claimed.record, {
      ...claimed.record,
      createdAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    });
    expect((await again()).status).toBe("DEAD_LETTER");
    expect(controls.acceptedOrders).toEqual([]);
  });

  it("holds uncertain staff decisions instead of blindly repeating acceptance", async () => {
    const controls: TestDeliveryControls = {};
    const f = fixture(controls, { acceptancePolicy: "MANUAL" });
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    controls.failuresRemaining = 5;
    const queued = await f.runtime.decideMarketplaceOrder({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      orderId: f.transactions.state.orders[0]!.id,
      actorId: "manager",
      decision: "ACCEPT",
      prepMinutes: 20,
    });
    const result = await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id);
    expect(result.status).toBe("DEAD_LETTER");
    expect(controls.failuresRemaining).toBe(4);
    expect(f.transactions.state.orders[0]?.status).toBe("HELD");
  });

  it("persists availability and rejects a stale mapping write", async () => {
    const f = fixture();
    await f.ready;
    const before = (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
      (row) => row.id === "mapping-item",
    )!;
    await f.runtime.queueAvailabilitySync({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId,
      available: false,
      manual: true,
      actorId: "manager",
      restoreAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const saved = (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
      (row) => row.id === before.id,
    )!;
    expect(saved.metadata["availabilityOverride"]).toMatchObject({
      available: false,
      actorId: "manager",
    });
    expect(await f.repository.replaceMapping(before, { ...before, syncStatus: "SYNCED" })).toBe(
      false,
    );
    expect(f.transactions.state.inventory).toEqual([]);
  });
  it("blocks a full menu upload that would drop known modifiers", async () => {
    const f = fixture();
    await f.ready;
    const { preview } = await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId);
    await expect(
      f.runtime.queueMenuSync(DEMO_TENANT_ID, connectionId, {
        confirmedMenuHash: preview.menuHash,
        allowDestructive: true,
      }),
    ).rejects.toThrow("remove mapped modifiers");
    expect(await f.repository.listOutbox(DEMO_TENANT_ID)).toHaveLength(0);
  });
  it("never releases a manual scheduled order merely because its preparation time arrived", async () => {
    const f = fixture({}, { acceptancePolicy: "MANUAL" });
    await f.ready;
    await f.runtime.handleWebhook(
      webhook(order({ scheduledFor: new Date(Date.now() + 3_600_000).toISOString() })),
    );
    expect(
      await f.runtime.releaseDueScheduledOrders(DEMO_TENANT_ID, new Date(Date.now() + 7_200_000)),
    ).toEqual({ released: [] });
    expect(f.transactions.state.orders[0]?.status).toBe("HELD");
  });

  it("holds an auto-accepted scheduled order until the provider acknowledgement succeeds", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(
      webhook(order({ scheduledFor: new Date(Date.now() + 3_600_000).toISOString() })),
    );
    expect(
      await f.runtime.releaseDueScheduledOrders(DEMO_TENANT_ID, new Date(Date.now() + 7_200_000)),
    ).toEqual({ released: [] });
  });

  describe("second acceptance of a scheduled order", () => {
    const scheduled = (extra: Record<string, unknown> = {}) =>
      ({
        ...order({ scheduledFor: new Date(Date.now() + 3_600_000).toISOString() }),
        ...extra,
      }) as NormalizedExternalOrder;
    const acceptances = async (f: Fixture) =>
      (await f.repository.listOutbox(DEMO_TENANT_ID)).filter(
        (record) => record.eventType === "ORDER_ACCEPTED",
      );

    it("accepts again when the app sends the order for cooking", async () => {
      const controls: TestDeliveryControls = { acceptedOrders: [] };
      const f = fixture(controls);
      await f.ready;
      await f.runtime.handleWebhook(webhook(scheduled()));
      const [first] = await acceptances(f);
      await f.runtime.processOutboxRecord(DEMO_TENANT_ID, first!.id);
      expect(controls.acceptedOrders).toEqual(["external-order-001"]);

      await f.runtime.handleWebhook(webhook(scheduled({ dueNotice: true }), "event-due"));
      const second = (await acceptances(f)).find((record) => record.id !== first!.id);
      expect(second?.payload).toMatchObject({ repeatAcceptance: true });
      await f.runtime.processOutboxRecord(DEMO_TENANT_ID, second!.id);
      expect(controls.acceptedOrders).toEqual(["external-order-001", "external-order-001"]);
      const source = f.transactions.state.orders[0]!.externalSource!;
      expect(source.metadata["preparationAcceptanceConfirmedAt"]).toBeTruthy();

      // Uber repeats a notice it thinks went unanswered: nothing more is sent.
      await f.runtime.handleWebhook(webhook(scheduled({ dueNotice: true }), "event-due-again"));
      expect(await acceptances(f)).toHaveLength(2);
    });

    it("sends the second acceptance after staff accept when the notice came first", async () => {
      const controls: TestDeliveryControls = { acceptedOrders: [] };
      const f = fixture(controls, { acceptancePolicy: "MANUAL" });
      await f.ready;
      await f.runtime.handleWebhook(webhook(scheduled()));
      await f.runtime.handleWebhook(webhook(scheduled({ dueNotice: true }), "event-due"));
      expect(await acceptances(f)).toHaveLength(0);
      const local = f.transactions.state.orders[0]!;
      expect(local.externalSource!.metadata["preparationNoticeAt"]).toBeTruthy();
      await f.runtime.decideMarketplaceOrder({
        tenantId: DEMO_TENANT_ID,
        branchId: DEMO_WESTLANDS_BRANCH_ID,
        orderId: local.id,
        actorId: "manager",
        decision: "ACCEPT",
        prepMinutes: 20,
      });
      const [first] = await acceptances(f);
      await f.runtime.processOutboxRecord(DEMO_TENANT_ID, first!.id);
      const second = (await acceptances(f)).find((record) => record.id !== first!.id);
      expect(second?.payload).toMatchObject({ repeatAcceptance: true });
      await f.runtime.processOutboxRecord(DEMO_TENANT_ID, second!.id);
      expect(controls.acceptedOrders).toEqual(["external-order-001", "external-order-001"]);
    });

    it("does not accept an ordinary order twice", async () => {
      const controls: TestDeliveryControls = { acceptedOrders: [] };
      const f = fixture(controls);
      await f.ready;
      await f.runtime.handleWebhook(webhook());
      const [first] = await acceptances(f);
      await f.runtime.processOutboxRecord(DEMO_TENANT_ID, first!.id);
      await f.runtime.handleWebhook(
        webhook({ ...order(), dueNotice: true } as NormalizedExternalOrder, "event-repeat"),
      );
      expect(await acceptances(f)).toHaveLength(1);
      expect(controls.acceptedOrders).toEqual(["external-order-001"]);
    });
  });

  it("tells staff and the kitchen when a scheduled order is wanted", async () => {
    const f = fixture({}, { acceptancePolicy: "MANUAL" });
    await f.ready;
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const [from, until] = [at(180), at(210)];
    await f.runtime.handleWebhook(webhook(order({ scheduledFor: from, scheduledUntil: until })));
    const created = f.transactions.state.orders[0]!;
    const [waiting] = await waitingAppOrders(
      undefined,
      f.configuration,
      f.transactions.state,
      DEMO_TENANT_ID,
      DEMO_WESTLANDS_BRANCH_ID,
    );
    expect(waiting).toMatchObject({
      scheduledFor: from,
      scheduledUntil: until,
      scheduledReadyAt: created.externalSource!.scheduledReadyAt,
      scheduledReleaseAt: created.externalSource!.scheduledReleaseAt,
    });
    const ticket = kitchenObligationToPrintOrder(
      { id: "K1", kind: "ORIGINAL", createdAt: at(0), lines: [] } as never,
      created,
      "Cashier",
      "till",
    );
    expect(ticket.scheduledFor).toEqual({ from, until });
  });

  it("allows explicit manual availability without enabling stock automation", async () => {
    const f = fixture();
    await f.ready;
    const connection = f.configuration
      .listConnections(DEMO_TENANT_ID)
      .find((item) => item.id === connectionId)!;
    f.configuration.upsertConnection(DEMO_TENANT_ID, {
      ...connection,
      configuration: { ...connection.configuration, auto86Enabled: false },
    });
    const input = {
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId,
      available: false,
    };
    expect(await f.runtime.queueAvailabilitySync(input)).toEqual([]);
    expect(
      await f.runtime.queueAvailabilitySync({
        ...input,
        manual: true,
        connectionIds: [connectionId],
      }),
    ).toHaveLength(1);
    expect(f.transactions.state.orders).toHaveLength(0);
    await expect(
      f.runtime.queueAvailabilitySync({
        ...input,
        manual: true,
        connectionIds: ["foreign-connection"],
      }),
    ).rejects.toThrow("not enabled for this branch");
    await expect(
      f.runtime.queueAvailabilitySync({ ...input, quantityAvailable: -1 }),
    ).rejects.toThrow("non-negative integer");
  });

  it("lets staff change an accepted app order in the cart before it goes to the kitchen", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    const accepted = f.transactions.state.orders[0]!;
    expect(accepted.status).toBe("OPEN");
    expect(f.transactions.state.bills).toHaveLength(0);
    // The customer asks for one more of the first item before the kitchen starts.
    const [first, ...rest] = accepted.lines;
    f.transactions.state = TransactionEngine.updateOrderDraft(
      f.transactions.state,
      accepted.id,
      {
        tenantId: accepted.tenantId,
        branchId: accepted.branchId,
        branch: accepted.branch,
        // Another app was selected on the till when this order was opened.
        customer: "Bolt Food",
        channel: "BOLT",
        cashier: "Cashier",
        lines: [{ ...first!, quantity: first!.quantity + 1 }, ...rest],
        ...(accepted.delivery ? { delivery: accepted.delivery } : {}),
      },
      "Cashier",
    );
    expect(f.transactions.state.orders[0]!.lines[0]!.quantity).toBe(first!.quantity + 1);
    expect(f.transactions.state.orders[0]).toMatchObject({
      customer: accepted.customer,
      channel: accepted.channel,
    });
    expect(accepted.externalSource!.metadata["orderChannelId"]).toBe("channel-test-delivery");
    sendFromCart(f);
    expect(f.transactions.state.orders[0]?.status).toBe("SENT_TO_KITCHEN");
    expect(f.transactions.state.bills).toHaveLength(1);
    expect(f.transactions.state.marketplaceReceivables).toHaveLength(1);
    // Booked once: sending again doesn't book a second invoice.
    sendFromCart(f);
    expect(f.transactions.state.marketplaceReceivables).toHaveLength(1);
  });

  it("AA. posts marketplace-paid orders to a provider receivable without cash settlement", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    expect(f.transactions.state.orders[0]?.status).toBe("HELD");
    expect(f.transactions.state.marketplaceReceivables).toHaveLength(0);
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(f.transactions.state.bills).toHaveLength(0);
    sendFromCart(f);

    expect(f.transactions.state.orders[0]).toMatchObject({
      total: 1000,
      paymentStatus: "PROVIDER_RECEIVABLE",
    });
    expect(f.transactions.state.bills[0]).toMatchObject({
      total: 1000,
      status: "PROVIDER_RECEIVABLE",
      paid: 0,
    });
    expect(f.transactions.state.marketplaceReceivables[0]).toMatchObject({
      grossAmount: 1000,
      outstandingAmount: 1000,
      settledAmount: 0,
      receivableAccount: "Marketplace Receivables - Test",
      status: "OPEN",
    });
    expect(f.transactions.state.payments).toHaveLength(0);
    expect(f.transactions.state.receipts).toHaveLength(0);
    expect(f.transactions.state.externalTransactions).toHaveLength(0);
    expect(f.transactions.state.paymentIntents).toHaveLength(0);
    expect(f.transactions.state.journalEntries[0]?.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account: "Marketplace Receivables - Test", debit: 1000 }),
        expect.objectContaining({ account: "Restaurant Revenue", credit: 1000 }),
      ]),
    );
  });

  it("AB. records provider promotions separately without reducing gross sale", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(
      webhook(
        order({
          pricing: { subtotal: 1000, discounts: 100, taxes: 0, total: 900 },
          payment: { externallyPaid: true, amountPaid: 900 },
          charges: [
            {
              type: "PROMOTION",
              description: "Provider promotion",
              amount: 100,
              currency: "KES",
              source: "PROVIDER_ORDER",
              externalReference: "promo-1",
              metadata: {},
            },
          ],
        }),
      ),
    );
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    sendFromCart(f);
    expect(f.transactions.state.orders[0]?.total).toBe(1000);
    expect(f.transactions.state.marketplaceReceivables[0]).toMatchObject({
      grossAmount: 1000,
      externallyCollectedAmount: 900,
      outstandingAmount: 1000,
    });
    expect(f.transactions.state.marketplaceCharges[0]).toMatchObject({
      type: "PROMOTION",
      amount: 100,
    });
  });

  it("E-F. preserves mapped modifiers and special instructions for KDS and KOT", async () => {
    const f = fixture();
    await f.ready;
    const incoming = order({
      specialInstructions: "Allergy: sesame",
      items: [
        {
          externalItemId,
          name: "Mapped dish",
          quantity: 1,
          unitPrice: 1000,
          total: 1000,
          notes: "No chilli",
          modifiers: [
            {
              externalModifierId,
              name: "Extra gravy",
              quantity: 1,
              unitPrice: 0,
            },
          ],
        },
      ],
    });
    await f.runtime.handleWebhook(webhook(incoming));
    expect(f.transactions.state.orders[0]?.kitchenNote).toBe("Allergy: sesame");
    expect(f.transactions.state.orders[0]?.lines[0]?.itemNote).toContain("No chilli");
    expect(f.transactions.state.orders[0]?.lines[0]?.itemNote).toContain("Extra gravy");
  });

  it("sends each marketplace item to its menu station, like the till", async () => {
    const f = fixture(
      {},
      {
        catalog: async () =>
          [
            {
              id: internalItemId,
              name: "Passion Juice",
              category: "Drinks",
              price: 300,
              prep: 3,
              productionStation: "BAR",
              importSource: "menu-import",
            },
          ] as typeof products,
      },
    );
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    expect(f.transactions.state.orders[0]?.lines[0]).toMatchObject({
      productionStation: "BAR",
      category: "Drinks",
    });
  });

  it("sends a marketplace item missing from the menu to the branch kitchen", async () => {
    const f = fixture({}, { catalog: async () => [] });
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    expect(f.transactions.state.orders[0]?.lines[0]).toMatchObject({
      productionStation: "KITCHEN",
      category: "External order",
    });
  });

  it("J-K. queues READY only after every production station is ready", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    f.transactions.state.orders[0]!.lines.push({
      id: "bar-line",
      name: "Test drink",
      category: "Drinks",
      quantity: 1,
      unitPrice: 0,
      productionStation: "BAR",
      productionStatus: "NEW",
    });
    // Marketplace orders arrive held; the kitchen sees them once they are released and sent.
    const previous = dispatchToKitchen(
      structuredClone(f.transactions.state),
      f.transactions.state.orders[0]!.id,
    );
    const kitchenPreparing = TransactionEngine.setProductionStationStatus(
      previous,
      previous.orders[0]!.id,
      previous.orders[0]!.lines[0]!.productionStation!,
      "PREPARING",
      "Chef",
    );
    const billed = TransactionEngine.requestBill(
      kitchenPreparing,
      kitchenPreparing.orders[0]!.id,
      "Cashier",
    );
    expect(billed.orders[0]!.status).toBe("BILL_REQUESTED");
    const kitchenReady = TransactionEngine.setProductionStationStatus(
      billed,
      billed.orders[0]!.id,
      "KITCHEN",
      "READY",
      "Chef",
    );
    expect(kitchenReady.orders[0]!.status).toBe("BILL_REQUESTED");
    await f.runtime.captureTransactionDomainEvents(previous, kitchenReady);
    expect(
      (await f.repository.listOutbox(DEMO_TENANT_ID)).filter(
        (record) => record.eventType === "ORDER_READY",
      ),
    ).toHaveLength(0);

    const barPreparing = TransactionEngine.setProductionStationStatus(
      kitchenReady,
      kitchenReady.orders[0]!.id,
      "BAR",
      "PREPARING",
      "Bartender",
    );
    const allReady = TransactionEngine.setProductionStationStatus(
      barPreparing,
      barPreparing.orders[0]!.id,
      "BAR",
      "READY",
      "Bartender",
    );
    expect(allReady.orders[0]!.status).toBe("BILL_REQUESTED");
    expect(allReady.orders[0]!.externalSource?.readyAt).toBeTruthy();
    await f.runtime.captureTransactionDomainEvents(kitchenReady, allReady);
    expect(
      (await f.repository.listOutbox(DEMO_TENANT_ID)).filter(
        (record) => record.eventType === "ORDER_READY",
      ),
    ).toHaveLength(1);
  });

  it("L-N. applies provider modifications and cancellations to production", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    sendFromCart(f);
    await f.runtime.handleWebhook(
      webhook(
        order({
          items: [
            {
              externalItemId,
              name: "Mapped dish",
              quantity: 3,
              unitPrice: 500,
              total: 1500,
              modifiers: [],
            },
          ],
          pricing: { subtotal: 1500, discounts: 0, taxes: 0, total: 1500 },
          payment: { externallyPaid: true, amountPaid: 1500 },
          providerStatus: "UPDATED",
        }),
        "event-update",
        "ORDER_UPDATED",
      ),
    );
    expect(f.transactions.state.productionAmendments).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "ADDITION" })]),
    );
    expect(f.transactions.state.marketplaceReceivables[0]?.grossAmount).toBe(1500);

    await f.runtime.handleWebhook(webhook(order(), "event-cancel", "ORDER_CANCELLED"));
    expect(f.transactions.state.orders[0]?.status).toBe("CANCELLED");
    expect(f.transactions.state.productionAmendments).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "CANCEL_ITEM" })]),
    );
    expect(f.transactions.state.marketplaceReceivables[0]?.status).toBe("CANCELLED");
  });

  it("Z. replay and delayed create events cannot duplicate or resurrect an order", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(webhook());
    await f.runtime.handleWebhook(webhook(order(), "different-create-event"));
    expect(f.transactions.state.orders).toHaveLength(1);

    resetIntegrationMemoryForTests();
    const cancelled = fixture();
    await cancelled.ready;
    await cancelled.runtime.handleWebhook(
      webhook(order(), "cancel-before-create", "ORDER_CANCELLED"),
    );
    await cancelled.runtime.handleWebhook(webhook(order(), "late-create"));
    expect(cancelled.transactions.state.orders).toHaveLength(0);
  });

  it("O-Q. coalesces sold-out/restock availability within the correct tenant", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.queueAvailabilitySync({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId,
      available: false,
      quantityAvailable: 0,
    });
    await f.runtime.queueAvailabilitySync({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId,
      available: true,
      quantityAvailable: 12,
    });
    const records = (await f.repository.listOutbox(DEMO_TENANT_ID)).filter(
      (record) => record.eventType === "ITEM_AVAILABILITY",
    );
    expect(records).toHaveLength(1);
    expect(records[0]?.payload).toMatchObject({ available: true, quantityAvailable: 12 });
    expect(await f.repository.listOutbox("tenant-b")).toHaveLength(0);
  });

  it("W-X. releases scheduled orders and capability-gates store status", async () => {
    const controls: TestDeliveryControls = { storeStatuses: [] };
    const f = fixture(controls);
    await f.ready;
    const scheduledFor = new Date(Date.now() + 60 * 60_000).toISOString();
    await f.runtime.handleWebhook(
      webhook(order({ providerOrderId: "scheduled-order", scheduledFor }), "scheduled-event"),
    );
    expect(f.transactions.state.orders[0]?.status).toBe("HELD");
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    await f.runtime.releaseDueScheduledOrders(DEMO_TENANT_ID, new Date(Date.now() + 61 * 60_000));
    // Released into the till's cart at prep time; staff send it on from there.
    expect(f.transactions.state.orders[0]?.status).toBe("OPEN");
    sendFromCart(f);
    expect(f.transactions.state.orders[0]?.status).toBe("SENT_TO_KITCHEN");

    const queued = await f.runtime.queueStoreStatus(DEMO_TENANT_ID, connectionId, "PAUSED");
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, queued.record.id);
    expect(controls.storeStatuses).toEqual(["PAUSED"]);
  });

  it("tells the app the scheduled ready time and leaves the rider's trip before it", async () => {
    const f = fixture();
    await f.ready;
    const scheduledFor = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
    await f.runtime.handleWebhook(
      webhook(order({ providerOrderId: "scheduled-ready", scheduledFor }), "scheduled-ready-event"),
    );
    const source = f.transactions.state.orders[0]!.externalSource!;
    expect(f.transactions.state.orders[0]!.status).toBe("HELD");
    // Delivery orders are ready before the delivery time, by the rider's trip.
    expect(Date.parse(source.scheduledReadyAt!)).toBeLessThan(Date.parse(scheduledFor));
    expect(Date.parse(source.scheduledReleaseAt!)).toBeLessThan(
      Date.parse(source.scheduledReadyAt!),
    );
    expect(source.estimatedReadyAt).toBe(source.scheduledReadyAt);
    const accepted = (await f.repository.listOutbox(DEMO_TENANT_ID)).find(
      (record) => record.eventType === "ORDER_ACCEPTED",
    );
    expect((accepted?.payload as Record<string, unknown> | undefined)?.["estimatedReadyAt"]).toBe(
      source.scheduledReadyAt,
    );
  });

  it("holds an order with an unreadable scheduled time for staff instead of cooking it", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(
      webhook(order({ providerOrderId: "bad-time", scheduledFor: "not a date" }), "bad-time-event"),
    );
    const held = f.transactions.state.orders[0]!;
    expect(held.status).toBe("HELD");
    expect(held.lines.every((line) => !line.sentAt)).toBe(true);
    expect(held.externalSource?.metadata["invalidScheduledTime"]).toBe("not a date");
    // Not accepted automatically: staff decide.
    const outbox = await f.repository.listOutbox(DEMO_TENANT_ID);
    expect(outbox.some((record) => record.eventType === "ORDER_ACCEPTED")).toBe(false);
  });

  it("leaves no rider trip before a scheduled dine-in or pickup order", async () => {
    const f = fixture();
    await f.ready;
    const scheduledFor = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
    await f.runtime.handleWebhook(
      webhook(
        order({
          providerOrderId: "dine-in-later",
          orderType: "DINE_IN",
          delivery: { type: "NONE", providerManaged: false },
          scheduledFor,
        }),
        "dine-in-later-event",
      ),
    );
    const source = f.transactions.state.orders[0]!.externalSource!;
    expect(source.scheduledReadyAt).toBe(new Date(scheduledFor).toISOString());
  });

  it("never lets the scheduled release overwrite a change saved after it loaded", async () => {
    const f = fixture();
    await f.ready;
    const loaded = await f.transactions.loadStateWithRevision!(DEMO_TENANT_ID);
    // Something else commits after the load.
    await f.transactions.saveState(
      { ...loaded.state },
      systemActorForTest(),
      "Concurrent till save",
    );
    await expect(
      f.transactions.saveState(loaded.state, systemActorForTest(), "Stale release", {
        expectedRevision: loaded.revision,
      }),
    ).rejects.toThrow(/changed/i);
  });

  /** A till saves one sale right after the server has read the records for its own change. */
  function tillSavesAfterRead(f: Fixture, reads = 1) {
    let left = reads;
    const load = f.transactions.loadState.bind(f.transactions);
    const sell = () => {
      left -= 1;
      f.transactions.state = TransactionEngine.createOrder(
        f.transactions.state,
        {
          tenantId: DEMO_TENANT_ID,
          branchId: DEMO_WESTLANDS_BRANCH_ID,
          branch: "Westlands",
          customer: `Till sale ${left}`,
          channel: "Takeaway",
          cashier: "Till",
          lines: [
            {
              id: `till-line-${left}`,
              name: "Tea",
              category: "Drinks",
              quantity: 1,
              unitPrice: 100,
              productionStation: "NONE",
            },
          ],
        },
        "HELD",
      );
      f.transactions.currentRevision += 1;
    };
    f.transactions.loadState = async (tenantId) => {
      const read = await load(tenantId);
      if (left > 0) sell();
      return read;
    };
    f.transactions.loadStateWithRevision = async (tenantId) => {
      const read = { revision: f.transactions.currentRevision, state: await load(tenantId) };
      if (left > 0) sell();
      return read;
    };
  }

  it("keeps every till sale saved while an app order arrives, updates or is cancelled", async () => {
    const f = fixture();
    await f.ready;
    tillSavesAfterRead(f, 4);
    await f.runtime.handleWebhook(webhook());
    const sales = () =>
      f.transactions.state.orders.filter((row) => row.customer.startsWith("Till sale"));
    const app = () => f.transactions.state.orders.filter((row) => row.externalSource);
    expect(sales()).toHaveLength(4);
    expect(app()).toHaveLength(1);
    expect(new Set(f.transactions.state.orders.map((row) => row.id)).size).toBe(5);

    // Two more sales while the app is being told the order is accepted.
    tillSavesAfterRead(f, 2);
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(sales()).toHaveLength(6);
    expect(app()[0]!.status).toBe("OPEN");
    sendFromCart(f, f.transactions.state.orders.indexOf(app()[0]!));
    tillSavesAfterRead(f, 3);
    await f.runtime.handleWebhook(
      webhook(
        order({
          items: [
            {
              externalItemId,
              name: "Mapped dish",
              quantity: 3,
              unitPrice: 500,
              total: 1500,
              modifiers: [],
            },
          ],
          pricing: { subtotal: 1500, discounts: 0, taxes: 0, total: 1500 },
          payment: { externallyPaid: true, amountPaid: 1500 },
        }),
        "update-busy",
        "ORDER_UPDATED",
      ),
    );
    expect(app()[0]!.total).toBe(1500);
    expect(appReceiptOf(app()[0]!)).toMatchObject({ subtotal: 1500, items: [{ quantity: 3 }] });
    expect(sales()).toHaveLength(9);

    tillSavesAfterRead(f, 3);
    await f.runtime.handleWebhook(webhook(order(), "cancel-busy", "ORDER_CANCELLED"));
    expect(sales()).toHaveLength(12);
    expect(app()[0]!.status).toBe("CANCELLED");
  });

  it("recovers missed active orders through the same idempotent ingestion path", async () => {
    const recovered = order({ providerOrderId: "recovered-order" });
    const controls: TestDeliveryControls = {
      recoverableOrders: [
        { externalOrderId: recovered.providerOrderId, providerEventId: "recovery-event" },
      ],
      ordersById: { [recovered.providerOrderId]: recovered },
    };
    const f = fixture(controls);
    await f.ready;
    const first = await f.runtime.recoverActiveOrders(DEMO_TENANT_ID, connectionId);
    const second = await f.runtime.recoverActiveOrders(DEMO_TENANT_ID, connectionId);
    expect(first).toMatchObject({ found: 1, imported: 1, failed: 0 });
    expect(second).toMatchObject({ found: 1, duplicates: 1, failed: 0 });
    expect(f.transactions.state.orders).toHaveLength(1);
  });

  describe("busy mode", () => {
    const storeMapping = async (f: Fixture) =>
      (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
        (row) => row.resourceType === "STORE",
      )!;

    it("asks the app for extra preparation time and records until when", async () => {
      const controls: TestDeliveryControls = {};
      const f = fixture(controls);
      await f.ready;
      const at = new Date("2027-01-01T12:00:00.000Z");
      const delay = { extraMinutes: 15, durationMinutes: 60 };
      const busy = (change: typeof delay | null, key: string) =>
        f.runtime.setMarketplaceStoreBusy(DEMO_TENANT_ID, connectionId, change, "manager", key, at);
      await busy(delay, "busy-on");
      expect(controls.prepDelays).toEqual([delay]);
      expect((await storeMapping(f)).metadata["busyMode"]).toEqual({
        extraMinutes: 15,
        until: "2027-01-01T13:00:00.000Z",
        actorId: "manager",
        setAt: at.toISOString(),
      });
      await busy(null, "busy-off");
      expect(controls.prepDelays).toEqual([delay, null]);
      expect((await storeMapping(f)).metadata["busyMode"]).toBeUndefined();
      // A retried press is answered from the record; the app is not asked again.
      await expect(busy(delay, "busy-on")).resolves.toEqual({ busyMode: null });
      expect(controls.prepDelays).toEqual([delay, null]);
    });

    it("refuses a second change while another is still being sent", async () => {
      const controls: TestDeliveryControls = {};
      const f = fixture(controls);
      await f.ready;
      const at = new Date("2027-01-01T12:00:00.000Z");
      const store = await storeMapping(f);
      await f.repository.replaceMapping(store, {
        ...store,
        metadata: {
          ...store.metadata,
          busyModeRequest: { key: "other-terminal", at: "2027-01-01T11:59:40.000Z" },
        },
      });
      await expect(
        f.runtime.setMarketplaceStoreBusy(
          DEMO_TENANT_ID,
          connectionId,
          null,
          "manager",
          "this-terminal",
          at,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(controls.prepDelays).toBeUndefined();
      // A claim left by a request that never finished stops holding the store after a minute.
      await f.runtime.setMarketplaceStoreBusy(
        DEMO_TENANT_ID,
        connectionId,
        null,
        "manager",
        "this-terminal",
        new Date("2027-01-01T12:01:00.000Z"),
      );
      expect(controls.prepDelays).toEqual([null]);
      expect((await storeMapping(f)).metadata["busyModeRequest"]).toBeUndefined();
    });

    it("records nothing when the app refuses, and refuses silly times itself", async () => {
      const controls: TestDeliveryControls = { failuresRemaining: 1, failureCode: "VALIDATION" };
      const f = fixture(controls);
      await f.ready;
      const delay = { extraMinutes: 15, durationMinutes: 60 };
      await expect(
        f.runtime.setMarketplaceStoreBusy(DEMO_TENANT_ID, connectionId, delay, "manager", "k1"),
      ).rejects.toMatchObject({ code: "VALIDATION" });
      expect((await storeMapping(f)).metadata["busyMode"]).toBeUndefined();
      expect((await storeMapping(f)).metadata["busyModeRequest"]).toBeUndefined();
      await expect(
        f.runtime.setMarketplaceStoreBusy(
          DEMO_TENANT_ID,
          connectionId,
          { extraMinutes: 0, durationMinutes: 60 },
          "manager",
          "k2",
        ),
      ).rejects.toThrow("extra minutes");
      expect(controls.prepDelays).toBeUndefined();
    });
  });

  describe("store sweep", () => {
    const storeMapping = async (f: Fixture) =>
      (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
        (row) => row.resourceType === "STORE",
      )!;

    it("imports an order the app holds whose notice never came, but not a brand-new one", async () => {
      const missed = order({ providerOrderId: "missed-order" });
      const fresh = order({ providerOrderId: "fresh-order" });
      const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
      const controls: TestDeliveryControls = {
        recoverableOrders: [
          { externalOrderId: missed.providerOrderId, placedAt: minutesAgo(4) },
          { externalOrderId: fresh.providerOrderId, placedAt: minutesAgo(0.5) },
        ],
        ordersById: { [missed.providerOrderId]: missed, [fresh.providerOrderId]: fresh },
        storeAvailabilityReads: [],
      };
      const f = fixture(controls);
      await f.ready;
      const [first] = await f.runtime.sweepMarketplaceStores(DEMO_TENANT_ID);
      expect(first).toMatchObject({ imported: 1, online: true, errors: [] });
      expect(f.transactions.state.orders.map((row) => row.externalSource?.externalOrderId)).toEqual(
        ["missed-order"],
      );
      // The next sweep finds the same order again and changes nothing.
      const [second] = await f.runtime.sweepMarketplaceStores(DEMO_TENANT_ID);
      expect(second).toMatchObject({ imported: 0 });
      expect(f.transactions.state.orders).toHaveLength(1);
      expect(controls.storeAvailabilityReads).toEqual([externalStoreId, externalStoreId]);
    });

    it("keeps the app's own store status, and when it changed", async () => {
      const controls: TestDeliveryControls = {
        storeAvailability: {
          online: false,
          reasonCode: "PAUSED_BY_UBER",
          reason: "Paused by Uber",
        },
      };
      const f = fixture(controls);
      await f.ready;
      const first = new Date("2027-01-01T10:00:00.000Z");
      await f.runtime.sweepMarketplaceStores(DEMO_TENANT_ID, first);
      await f.runtime.sweepMarketplaceStores(DEMO_TENANT_ID, new Date("2027-01-01T10:05:00.000Z"));
      expect((await storeMapping(f)).metadata["providerStoreStatus"]).toEqual({
        online: false,
        reasonCode: "PAUSED_BY_UBER",
        reason: "Paused by Uber",
        checkedAt: "2027-01-01T10:05:00.000Z",
        since: first.toISOString(),
      });
    });

    it("reads the status again when the app says it changed", async () => {
      const controls: TestDeliveryControls = { storeAvailability: { online: true } };
      const f = fixture(controls);
      await f.ready;
      await f.runtime.handleWebhook(webhook(order(), "store-status-event", "STORE_STATUS_CHANGED"));
      expect((await storeMapping(f)).metadata["providerStoreStatus"]).toMatchObject({
        online: true,
      });
    });

    it("asks to run again soon when the app's order list fails for a passing reason", async () => {
      const controls: TestDeliveryControls = { recoverableOrdersUnavailable: true };
      const f = fixture(controls);
      await f.ready;
      const [result] = await f.runtime.sweepMarketplaceStores(DEMO_TENANT_ID);
      expect(result).toMatchObject({ retryOrders: true, online: true });
      controls.recoverableOrdersUnavailable = false;
      const [next] = await f.runtime.sweepMarketplaceStores(DEMO_TENANT_ID);
      expect(next).toMatchObject({ retryOrders: false, errors: [] });
    });

    it("leaves a disabled connection alone", async () => {
      const controls: TestDeliveryControls = { storeAvailabilityReads: [] };
      const f = fixture(controls);
      await f.ready;
      const connection = f.configuration
        .listConnections(DEMO_TENANT_ID)
        .find((row) => row.id === connectionId)!;
      f.configuration.upsertConnection(DEMO_TENANT_ID, { ...connection, status: "DISABLED" });
      expect(await f.runtime.sweepMarketplaceStores(DEMO_TENANT_ID)).toEqual([]);
      expect(controls.storeAvailabilityReads).toEqual([]);
    });
  });

  it("R. exports the configured channel price instead of a provider-name multiplier", async () => {
    const f = fixture();
    await f.ready;
    const connection = f.configuration
      .listConnections(DEMO_TENANT_ID, DEMO_WESTLANDS_BRANCH_ID)
      .find((candidate) => candidate.id === connectionId)!;
    const product = products[0]!;
    f.configuration.upsertConnection(DEMO_TENANT_ID, {
      ...connection,
      configuration: {
        ...connection.configuration,
        priceList: {
          id: "price-list-marketplace",
          name: "Marketplace pricing",
          currency: "KES",
          active: true,
          items: [{ internalItemId: product.id, price: 1234, active: true }],
          metadata: {},
        },
      },
      updatedAt: new Date().toISOString(),
    });

    const { menu } = await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId);
    expect(menu.items.find((item) => item.internalId === product.id)?.price).toBe(1234);
  });

  it("T-U. preserves mappings on success and marks them failed when menu delivery fails", async () => {
    const controls: TestDeliveryControls = { menuSyncs: [] };
    const f = fixture(controls);
    await f.ready;
    // This synchronization case is a plain menu without modifier choices.
    await f.repository.deleteMapping(DEMO_TENANT_ID, "mapping-modifier");
    const product = products[0]!;
    const stamp = new Date().toISOString();
    await f.repository.upsertMapping({
      id: "mapping-menu-item",
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      connectionId,
      providerId: testDeliveryDefinition.id,
      resourceType: "ITEM",
      internalId: product.id,
      externalId: "provider-product-001",
      status: "MAPPED",
      syncStatus: "NOT_SYNCED",
      metadata: {},
      createdAt: stamp,
      updatedAt: stamp,
    });

    const firstPreview = await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId);
    await f.runtime.queueMenuSync(DEMO_TENANT_ID, connectionId, {
      confirmedMenuHash: firstPreview.preview.menuHash,
      allowDestructive: true,
    });
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    const successful = (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
      (mapping) => mapping.id === "mapping-menu-item",
    );
    expect(controls.menuSyncs).toHaveLength(1);
    expect(successful).toMatchObject({
      externalId: "provider-product-001",
      syncStatus: "SYNCED",
    });
    expect(successful?.lastSyncedHash).toBeTruthy();

    controls.failuresRemaining = 1;
    controls.failureCode = "AUTHENTICATION";
    const connection = f.configuration
      .listConnections(DEMO_TENANT_ID, DEMO_WESTLANDS_BRANCH_ID)
      .find((candidate) => candidate.id === connectionId)!;
    f.configuration.upsertConnection(DEMO_TENANT_ID, {
      ...connection,
      configuration: {
        ...connection.configuration,
        priceList: {
          id: "price-list-changed",
          name: "Changed pricing",
          currency: "KES",
          active: true,
          items: [{ internalItemId: product.id, price: product.price + 1, active: true }],
          metadata: {},
        },
      },
      updatedAt: new Date().toISOString(),
    });
    const failedPreview = await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId);
    await f.runtime.queueMenuSync(DEMO_TENANT_ID, connectionId, {
      confirmedMenuHash: failedPreview.preview.menuHash,
      allowDestructive: true,
    });
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    const failed = (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
      (mapping) => mapping.id === "mapping-menu-item",
    );
    expect(failed).toMatchObject({
      externalId: "provider-product-001",
      syncStatus: "FAILED",
    });
    expect(failed?.lastError).toContain("AUTHENTICATION");
  });
});

function systemActorForTest() {
  return {
    id: "system:test",
    name: "Test",
    tenantId: DEMO_TENANT_ID,
    branchId: DEMO_WESTLANDS_BRANCH_ID,
    branch: "Westlands",
    roleIds: [],
    permissions: [],
    assignedBranchIds: [DEMO_WESTLANDS_BRANCH_ID],
    assignedBranches: [],
    branchScope: { type: "BRANCH" },
    role: "System",
  } as unknown as Parameters<TransactionRepository["saveState"]>[1];
}

describe("marketplace store lifecycle webhooks", () => {
  function storeEvent(eventId: string, eventType: "STORE_CONNECTED" | "STORE_DISCONNECTED") {
    return {
      ...webhook(order(), eventId, eventType),
      rawBody: new TextEncoder().encode(
        JSON.stringify({
          eventId,
          eventType,
          resourceId: externalStoreId,
          storeId: externalStoreId,
        }),
      ),
    };
  }

  it("records a provisioned store and retires the mapping when the store is deprovisioned", async () => {
    const f = fixture();
    await f.ready;
    await f.runtime.handleWebhook(storeEvent("store-on", "STORE_CONNECTED"));
    let store = (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
      (row) => row.resourceType === "STORE",
    );
    expect(store).toMatchObject({
      status: "MAPPED",
      metadata: { providerLink: { state: "PROVISIONED" } },
    });

    await f.runtime.handleWebhook(storeEvent("store-off", "STORE_DISCONNECTED"));
    const duplicate = await f.runtime.handleWebhook(storeEvent("store-off", "STORE_DISCONNECTED"));
    expect(duplicate).toMatchObject({ duplicate: true });
    store = (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
      (row) => row.resourceType === "STORE",
    );
    expect(store).toMatchObject({
      status: "DISABLED",
      metadata: { providerLink: { state: "DEPROVISIONED" } },
    });
  });
});

describe("Marketplace order delivery hardening", () => {
  const eventFor = async (f: Fixture, id: string) =>
    (await f.repository.listEvents(DEMO_TENANT_ID)).find((event) => event.id === id);
  // Moves every pending retry's backoff into the past, as if the wait had passed.
  const makeDue = async (f: Fixture) => {
    for (const event of await f.repository.listEvents(DEMO_TENANT_ID))
      if (event.status === "RETRY_PENDING")
        await f.repository.updateEvent(DEMO_TENANT_ID, event.id, {
          nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
        });
  };

  it("processes the provider's redelivery after a temporary failure, once", async () => {
    const f = fixture();
    await f.ready;
    vi.spyOn(f.transactions, "loadState").mockRejectedValueOnce(
      new ProviderUnavailableError("Database briefly unavailable"),
    );
    await expect(f.runtime.handleWebhook(webhook())).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
    const [failed] = await f.repository.listEvents(DEMO_TENANT_ID);
    expect(failed).toMatchObject({ status: "RETRY_PENDING", attemptCount: 1 });
    expect(Date.parse(failed!.nextAttemptAt!)).toBeGreaterThan(Date.now());
    expect(await f.repository.listDeadLetters(DEMO_TENANT_ID)).toHaveLength(0);

    // A redelivery before the backoff has passed waits and uses up no attempt.
    expect((await f.runtime.handleWebhook(webhook())).duplicate).toBe(true);
    expect(await eventFor(f, failed!.id)).toMatchObject({
      status: "RETRY_PENDING",
      attemptCount: 1,
    });

    await makeDue(f);
    const redelivered = await f.runtime.handleWebhook(webhook());
    expect(redelivered).toMatchObject({ duplicate: false, eventId: failed!.id });
    expect(f.transactions.state.orders).toHaveLength(1);
    expect(await eventFor(f, failed!.id)).toMatchObject({ status: "PROCESSED", attemptCount: 2 });

    const again = await f.runtime.handleWebhook(webhook());
    expect(again.duplicate).toBe(true);
    expect(f.transactions.state.orders).toHaveLength(1);
    expect(await f.repository.listEvents(DEMO_TENANT_ID)).toHaveLength(1);
  });

  it("retries a failed order on its own when the provider does not redeliver", async () => {
    const f = fixture();
    await f.ready;
    vi.spyOn(f.transactions, "loadState").mockRejectedValueOnce(
      new ProviderUnavailableError("Database briefly unavailable"),
    );
    await expect(f.runtime.handleWebhook(webhook())).rejects.toBeTruthy();
    const [failed] = await f.repository.listEvents(DEMO_TENANT_ID);
    // Not due yet: the backoff is respected.
    expect((await f.runtime.processDueInboundRetries(DEMO_TENANT_ID)).processed).toBe(0);
    await f.repository.updateEvent(DEMO_TENANT_ID, failed!.id, {
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
    });
    const sweep = await f.runtime.processDueInboundRetries(DEMO_TENANT_ID);
    expect(sweep.results).toEqual([{ eventId: failed!.id, status: "PROCESSED" }]);
    expect(f.transactions.state.orders).toHaveLength(1);
    expect((await f.runtime.handleWebhook(webhook())).duplicate).toBe(true);
    expect(f.transactions.state.orders).toHaveLength(1);
  });

  it("dead-letters a temporary failure only after the last attempt, with the real count", async () => {
    const f = fixture();
    await f.ready;
    vi.spyOn(f.transactions, "loadState").mockRejectedValue(
      new ProviderUnavailableError("Database unavailable"),
    );
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expect(f.runtime.handleWebhook(webhook())).rejects.toBeTruthy();
      await makeDue(f);
    }
    const [event] = await f.repository.listEvents(DEMO_TENANT_ID);
    expect(event).toMatchObject({ status: "DEAD_LETTER", attemptCount: 5 });
    const letters = await f.repository.listDeadLetters(DEMO_TENANT_ID);
    expect(letters).toHaveLength(1);
    expect(letters[0]).toMatchObject({ attemptCount: 5, status: "OPEN" });
    expect(letters[0]?.error).toContain("gave up after 5 attempts");
    expect((await f.runtime.handleWebhook(webhook())).duplicate).toBe(true);
  });

  it("backs off 30 s, 1, 2 and 4 minutes and honours a longer Retry-After", async () => {
    const { inboundRetryDelayMs } = await import("@/integrations/runtime/integration-runtime");
    expect([1, 2, 3, 4, 5].map((attempt) => inboundRetryDelayMs(attempt))).toEqual([
      30_000, 60_000, 120_000, 240_000, 240_000,
    ]);
    expect(inboundRetryDelayMs(1, 90_000)).toBe(90_000);
    // A provider's Retry-After is never cut short.
    expect(inboundRetryDelayMs(2, 30 * 60_000)).toBe(30 * 60_000);
  });

  it("does not retry an order that went through when only the health record fails", async () => {
    const { IntegrationHealthService } = await import("@/integrations/runtime/health-service");
    vi.spyOn(IntegrationHealthService.prototype, "recordSuccess").mockRejectedValue(
      new Error("health table unavailable"),
    );
    const f = fixture();
    await f.ready;
    const handled = await f.runtime.handleWebhook(webhook());
    expect(handled.duplicate).toBe(false);
    const [event] = await f.repository.listEvents(DEMO_TENANT_ID);
    expect(event?.status).toBe("PROCESSED");
    expect(f.transactions.state.orders).toHaveLength(1);
  });

  it("counts a failed credential lookup in the retry sweep as an attempt", async () => {
    const f = fixture();
    await f.ready;
    vi.spyOn(f.transactions, "loadState").mockRejectedValueOnce(
      new ProviderUnavailableError("Database briefly unavailable"),
    );
    await expect(f.runtime.handleWebhook(webhook())).rejects.toBeTruthy();
    const [failed] = await f.repository.listEvents(DEMO_TENANT_ID);
    await makeDue(f);
    vi.spyOn(StaticCredentialResolver.prototype, "getSecret").mockRejectedValueOnce(
      new ProviderUnavailableError("Secret store unavailable"),
    );
    const sweep = await f.runtime.processDueInboundRetries(DEMO_TENANT_ID);
    expect(sweep.results).toEqual([{ eventId: failed!.id, status: "FAILED" }]);
    const after = await eventFor(f, failed!.id);
    expect(after).toMatchObject({ status: "RETRY_PENDING", attemptCount: 2 });
    expect(Date.parse(after!.nextAttemptAt!)).toBeGreaterThan(Date.now());
    // The claim was released, so the next due sweep finishes the order.
    await makeDue(f);
    expect((await f.runtime.processDueInboundRetries(DEMO_TENANT_ID)).results).toEqual([
      { eventId: failed!.id, status: "PROCESSED" },
    ]);
    expect(f.transactions.state.orders).toHaveLength(1);
  });

  it("recovers an order whose worker stopped mid-attempt once the lease has run out", async () => {
    const { INBOUND_CLAIM_LEASE_MS } = await import("@/integrations/runtime/integration-runtime");
    const f = fixture();
    await f.ready;
    // Simulate a worker that stopped after claiming and recording the event.
    vi.spyOn(f.transactions, "loadState").mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    void f.runtime.handleWebhook(webhook()).catch(() => undefined);
    await vi.waitFor(async () =>
      expect(await f.repository.listEvents(DEMO_TENANT_ID)).toHaveLength(1),
    );
    const [stuck] = await f.repository.listEvents(DEMO_TENANT_ID);
    // Still inside the lease: nobody takes it over.
    expect((await f.runtime.processDueInboundRetries(DEMO_TENANT_ID)).results).toEqual([
      { eventId: stuck!.id, status: "SKIPPED" },
    ]);
    const claim = (await f.repository.getIdempotency(
      DEMO_TENANT_ID,
      connectionId,
      stuck!.idempotencyKey!,
    ))!;
    const stale = new Date(Date.now() - INBOUND_CLAIM_LEASE_MS - 1000).toISOString();
    await f.repository.replaceIdempotency(claim, { ...claim, updatedAt: stale });
    expect((await f.runtime.processDueInboundRetries(DEMO_TENANT_ID)).results).toEqual([
      { eventId: stuck!.id, status: "PROCESSED" },
    ]);
    expect(f.transactions.state.orders).toHaveLength(1);
  });

  it("processes a redelivery whose first claim was saved without its event", async () => {
    const f = fixture();
    await f.ready;
    vi.spyOn(f.repository, "appendEvent").mockRejectedValueOnce(new Error("write failed"));
    await expect(f.runtime.handleWebhook(webhook())).rejects.toBeTruthy();
    expect(await f.repository.listEvents(DEMO_TENANT_ID)).toHaveLength(0);
    // Inside the lease the redelivery waits; after it, the order is processed.
    expect((await f.runtime.handleWebhook(webhook())).duplicate).toBe(true);
    const { INBOUND_CLAIM_LEASE_MS } = await import("@/integrations/runtime/integration-runtime");
    const real = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => real() + INBOUND_CLAIM_LEASE_MS + 1000);
    const handled = await f.runtime.handleWebhook(webhook());
    expect(handled.duplicate).toBe(false);
    expect(f.transactions.state.orders).toHaveLength(1);
    expect(await f.repository.listEvents(DEMO_TENANT_ID)).toHaveLength(1);
  });

  it("retries an order when the catalog lookup fails instead of rejecting it", async () => {
    let catalogDown = true;
    const f = fixture(
      {},
      {
        itemMapping: false,
        catalog: async () => {
          if (catalogDown) throw new Error("catalog unavailable");
          return products;
        },
      },
    );
    await f.ready;
    const echoed = order({
      items: [
        {
          externalItemId: "provider-generated-id",
          publishedInternalId: products[0]!.id,
          name: products[0]!.name,
          quantity: 2,
          unitPrice: 500,
          total: 1000,
          modifiers: [],
        },
      ],
    });
    await expect(f.runtime.handleWebhook(webhook(echoed))).rejects.toMatchObject({
      retryable: true,
    });
    expect(await f.repository.listDeadLetters(DEMO_TENANT_ID)).toHaveLength(0);
    catalogDown = false;
    await makeDue(f);
    expect((await f.runtime.handleWebhook(webhook(echoed))).duplicate).toBe(false);
    expect(f.transactions.state.orders).toHaveLength(1);
  });

  it("replays a dead-lettered order that needs fetching and resolves its dead letter", async () => {
    const controls: TestDeliveryControls = { ordersById: {} };
    const f = fixture(controls);
    await f.ready;
    const fetchOnly = {
      ...webhook(),
      rawBody: new TextEncoder().encode(
        JSON.stringify({
          eventId: "event-fetch",
          eventType: "ORDER_CREATED",
          resourceId: "external-order-001",
          storeId: externalStoreId,
        }),
      ),
    };
    // The first attempt cannot fetch the order, so it is dead-lettered.
    await expect(f.runtime.handleWebhook(fetchOnly)).rejects.toBeTruthy();
    const [original] = await f.repository.listEvents(DEMO_TENANT_ID);
    expect(original?.status).toBe("DEAD_LETTER");
    controls.ordersById!["external-order-001"] = order();
    const replay = await f.runtime.replayEvent(DEMO_TENANT_ID, original!.id, "manager-1");
    expect(replay.resultStatus).toBe("PROCESSED");
    expect(f.transactions.state.orders).toHaveLength(1);
    const [letter] = await f.repository.listDeadLetters(DEMO_TENANT_ID);
    expect(letter).toMatchObject({ status: "RESOLVED", resolvedBy: "manager-1" });
  });

  it("closes the dead letter when a replayed order was already imported another way", async () => {
    const f = fixture({ ordersById: {} });
    await f.ready;
    const fetchOnly = {
      ...webhook(),
      rawBody: new TextEncoder().encode(
        JSON.stringify({
          eventId: "event-fetch-2",
          eventType: "ORDER_CREATED",
          resourceId: "external-order-001",
          storeId: externalStoreId,
        }),
      ),
    };
    await expect(f.runtime.handleWebhook(fetchOnly)).rejects.toBeTruthy();
    const [original] = await f.repository.listEvents(DEMO_TENANT_ID);
    // The order then arrives in full on another notification.
    await f.runtime.handleWebhook(webhook());
    expect(f.transactions.state.orders).toHaveLength(1);
    const replay = await f.runtime.replayEvent(DEMO_TENANT_ID, original!.id, "manager-1");
    expect(replay.resultStatus).toBe("IGNORED");
    expect(f.transactions.state.orders).toHaveLength(1);
    const [letter] = await f.repository.listDeadLetters(DEMO_TENANT_ID);
    expect(letter).toMatchObject({ status: "RESOLVED", resolvedBy: "manager-1" });
  });

  it("holds an order for staff instead of dropping it when automatic acceptance is not allowed", async () => {
    const controls: TestDeliveryControls = { acceptedOrders: [] };
    const f = fixture(controls, { acceptancePolicy: "AUTO_ACCEPT_VALID" });
    await f.ready;
    const current = f.configuration
      .listConnections(DEMO_TENANT_ID)
      .find((item) => item.id === connectionId)!;
    f.configuration.upsertConnection(DEMO_TENANT_ID, { ...current, status: "DEGRADED" });
    const handled = await f.runtime.handleWebhook(webhook());
    expect(handled.duplicate).toBe(false);
    expect(handled.result).toMatchObject({ acceptanceQueued: false });
    expect(f.transactions.state.orders).toHaveLength(1);
    expect(f.transactions.state.orders[0]?.status).toBe("HELD");
    expect(await f.repository.listDeadLetters(DEMO_TENANT_ID)).toHaveLength(0);
    expect(
      (await f.repository.listOutbox(DEMO_TENANT_ID)).some(
        (record) => record.eventType === "ORDER_ACCEPTED",
      ),
    ).toBe(false);
  });

  it("maps an item Seramet published by the product id the provider echoes back", async () => {
    const f = fixture({}, { itemMapping: false });
    await f.ready;
    const echoed = order({
      items: [
        {
          externalItemId: "provider-generated-id",
          publishedInternalId: products[0]!.id,
          name: products[0]!.name,
          quantity: 2,
          unitPrice: 500,
          total: 1000,
          modifiers: [],
        },
      ],
    });
    await f.runtime.handleWebhook(webhook(echoed));
    expect(f.transactions.state.orders[0]?.lines[0]?.productId).toBe(products[0]!.id);

    resetIntegrationMemoryForTests();
    const unknown = fixture({}, { itemMapping: false });
    await unknown.ready;
    const forged = order({
      items: [{ ...echoed.items[0]!, publishedInternalId: "not-a-product" }],
    });
    await expect(unknown.runtime.handleWebhook(webhook(forged))).rejects.toMatchObject({
      code: "MAPPING",
    });
  });

  it("publishes Uber item ids that match the stored item mapping", async () => {
    const { serializeUberMenu } = await import("@/integrations/delivery/uber-eats/adapter");
    const menu = serializeUberMenu({
      storeId: "uber-store-1",
      currency: "KES",
      locale: "en-KE",
      menus: [{ internalId: "menu-1", name: "Main", categoryIds: ["category-1"] }],
      categories: [
        { internalId: "category-1", name: "Main", itemIds: ["product-1"], metadata: {} },
      ],
      items: [
        {
          internalId: "product-1",
          sku: "SKU-1",
          name: "Chicken Biryani",
          price: 1200,
          available: true,
          categoryIds: ["category-1"],
          modifierGroupIds: [],
          metadata: {},
        },
      ],
      modifierGroups: [],
      metadata: {},
    });
    expect(menu.items[0]).toMatchObject({ id: "SKU-1", external_data: "product-1" });
    expect(menu.categories[0]?.entities).toEqual([{ id: "SKU-1", type: "ITEM" }]);
  });
});

describe("warnings that no longer need anyone", () => {
  // Shaped like the dish updates Uber refused as too many on 1 January.
  const refused = (id: string, payload: Record<string, unknown>): IntegrationDeadLetter => ({
    id,
    tenantId: DEMO_TENANT_ID,
    branchId: DEMO_WESTLANDS_BRANCH_ID,
    connectionId,
    providerId: testDeliveryDefinition.id,
    sourceType: "OUTBOX",
    sourceId: `outbox-${id}`,
    originalPayload: payload,
    error: "Provider rate limit reached",
    attemptCount: 4,
    correlationId: `corr-${id}`,
    status: "OPEN",
    createdAt: new Date(Date.now() - 86_400_000).toISOString(),
  });
  const statusOf = async (f: Fixture) =>
    Object.fromEntries(
      (await f.repository.listDeadLetters(DEMO_TENANT_ID)).map((row) => [row.id, row.status]),
    );

  it("closes a dish's refused update once the dish is sent again and confirmed", async () => {
    const controls: TestDeliveryControls = {};
    const f = fixture(controls);
    await f.ready;
    const productId = products[0]!.id;
    const linked = await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    );
    await f.repository.upsertMapping({ ...linked!, internalId: productId });
    await f.repository.appendDeadLetter(
      refused("stock", { externalItemId, internalItemId: productId, available: true }),
    );
    await f.repository.appendDeadLetter(
      refused("price", {
        externalItemId,
        internalItemId: productId,
        price: 650,
        currency: "KES",
        priceVersion: "old",
      }),
    );
    await f.repository.appendDeadLetter(
      refused("other-dish", { externalItemId: "another-dish", available: true }),
    );

    const stock = await f.runtime.queueAvailabilitySync({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId: productId,
      available: false,
      manual: true,
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, stock[0]!.record.id);
    expect(controls.availabilitySyncs).toHaveLength(1);
    expect(await statusOf(f)).toEqual({ stock: "RESOLVED", price: "OPEN", "other-dish": "OPEN" });

    const price = await f.runtime.queuePriceSync({
      tenantId: DEMO_TENANT_ID,
      connectionId,
      internalItemId: productId,
      price: 700,
      currency: "KES",
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, price.record.id);
    expect(await statusOf(f)).toEqual({
      stock: "RESOLVED",
      price: "RESOLVED",
      "other-dish": "OPEN",
    });
    expect(
      (await f.repository.listDeadLetters(DEMO_TENANT_ID)).find((row) => row.id === "stock"),
    ).toMatchObject({
      resolvedBy: "system:integration-sync",
      resolutionReason: "Sent again and confirmed by the app",
    });
  });

  it("keeps the warning while the dish is still refused", async () => {
    const controls: TestDeliveryControls = { dishesRateLimited: true };
    const f = fixture(controls);
    await f.ready;
    const productId = products[0]!.id;
    const linked = await f.repository.getMapping(
      DEMO_TENANT_ID,
      connectionId,
      "ITEM",
      externalItemId,
    );
    await f.repository.upsertMapping({ ...linked!, internalId: productId });
    await f.repository.appendDeadLetter(refused("stock", { externalItemId, available: true }));
    const stock = await f.runtime.queueAvailabilitySync({
      tenantId: DEMO_TENANT_ID,
      branchId: DEMO_WESTLANDS_BRANCH_ID,
      internalItemId: productId,
      available: true,
      manual: true,
    });
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, stock[0]!.record.id);
    expect(await statusOf(f)).toEqual({ stock: "OPEN" });
  });

  it("closes the refused updates of every dish a published menu carried", async () => {
    const controls: TestDeliveryControls = {};
    const f = fixture(controls);
    await f.ready;
    for (const row of await f.repository.listMappings(DEMO_TENANT_ID, connectionId))
      if (row.resourceType.startsWith("MODIFIER"))
        await f.repository.deleteMapping(DEMO_TENANT_ID, row.id);
    const { menu, preview } = await f.runtime.previewMenuSync(DEMO_TENANT_ID, connectionId);
    await f.runtime.queueMenuSync(DEMO_TENANT_ID, connectionId, {
      confirmedMenuHash: preview.menuHash,
      allowDestructive: true,
    });
    const published = (await f.repository.listMappings(DEMO_TENANT_ID, connectionId)).find(
      (row) => row.resourceType === "ITEM" && row.internalId === menu.items[0]!.internalId,
    )!;
    await f.repository.appendDeadLetter(
      refused("published", { externalItemId: published.externalId, available: true }),
    );
    await f.repository.appendDeadLetter(
      refused("not-on-menu", { externalItemId: "not-on-this-menu", available: true }),
    );
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(controls.menuSyncs).toHaveLength(1);
    expect(await statusOf(f)).toEqual({ published: "RESOLVED", "not-on-menu": "OPEN" });
  });

  it("does not send a refusal for an order the app has already cancelled", async () => {
    // Without the app's cancellation the refusal is sent as before.
    const sent: TestDeliveryControls = {};
    const before = fixture(sent, { itemMapping: false });
    await before.ready;
    await expect(before.runtime.handleWebhook(webhook())).rejects.toMatchObject({
      code: "MAPPING",
    });
    await before.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(sent.rejectedOrders).toEqual(["external-order-001"]);
    resetIntegrationMemoryForTests();

    const controls: TestDeliveryControls = {};
    const f = fixture(controls, { itemMapping: false });
    await f.ready;
    await expect(f.runtime.handleWebhook(webhook())).rejects.toMatchObject({ code: "MAPPING" });
    await f.runtime.handleWebhook(webhook(order(), "cancelled-by-app", "ORDER_CANCELLED"));
    await f.runtime.processDueOutbox(DEMO_TENANT_ID);
    expect(controls.rejectedOrders ?? []).toEqual([]);
    expect(
      (await f.repository.listOutbox(DEMO_TENANT_ID)).find(
        (row) => row.eventType === "ORDER_REJECTED",
      ),
    ).toMatchObject({ status: "PROCESSED" });
    expect(
      (await f.repository.listDeadLetters(DEMO_TENANT_ID)).filter(
        (row) => row.sourceType === "OUTBOX",
      ),
    ).toEqual([]);
  });

  it("does not mark ready an order the app has already cancelled, but still sends others", async () => {
    const controls: TestDeliveryControls = {};
    const f = fixture(controls);
    await f.ready;
    const ready = (resourceId: string) =>
      f.runtime.enqueueOutbound({
        tenantId: DEMO_TENANT_ID,
        branchId: DEMO_WESTLANDS_BRANCH_ID,
        connectionId,
        eventType: "ORDER_READY",
        resourceType: "ORDER",
        resourceId,
        payload: {},
        idempotencyKey: `ready:${resourceId}`,
      });
    await f.runtime.handleWebhook(webhook());
    await f.runtime.handleWebhook(webhook(order(), "cancelled-by-app", "ORDER_CANCELLED"));
    const cancelled = await ready("external-order-001");
    const skipped = await f.runtime.processOutboxRecord(DEMO_TENANT_ID, cancelled.record.id);
    expect(skipped.status).toBe("PROCESSED");
    const other = await ready("still-cooking");
    await f.runtime.processOutboxRecord(DEMO_TENANT_ID, other.record.id);
    expect(controls.readyOrders).toEqual(["still-cooking"]);
  });
});

function dispatchToKitchen(
  state: ReturnType<typeof createInitialTransactionState>,
  orderId: string,
) {
  return TransactionEngine.sendToKitchen(
    TransactionEngine.releaseHeldOrder(state, orderId, "Cashier"),
    orderId,
    "Cashier",
  );
}
