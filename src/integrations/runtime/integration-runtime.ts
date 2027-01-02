import {
  buildOrganizationRequest,
  assertOrganizationPeriodOpen,
  type MpesaOrganizationRequest,
} from "@/integrations/payments/daraja/organization";
import {
  APP_RECEIPT_KEY,
  appReceiptOf,
  buildAppReceipt,
  minutesUntilReady,
} from "@/integrations/marketplace/app-receipt";
import { ReconciliationEngine } from "@/payments/reconciliation-engine";
import { createJournal } from "@/payments/accounting-posting";
import { payOutRefund } from "@/payments/refund-payout";
import { currentBusinessDate } from "@/payments/daily-closing";
import type { DarajaHistoryWindow } from "@/integrations/payments/daraja/history";
import type { TransactionDomainPlan } from "@/lib/transaction-followup";
import { storeMenuCatalog } from "@/integrations/marketplace/store-menu";
import type { ProviderRegistry } from "@/integrations/provider-registry";
import type { CredentialResolver } from "@/integrations/runtime/credential-resolver";
import { IntegrationEventStore } from "@/integrations/runtime/event-store";
import { MAX_MARKETPLACE_DURATION_MINUTES } from "@/integrations/marketplace/policies";
import {
  validActionKey,
  type AvailabilityOutcome,
} from "@/integrations/marketplace/manual-actions";
import {
  RESENDS_PER_STORE_PER_RUN,
  afterFailedDish,
  dishResendState,
  dishResendSuffix,
  startDishResend,
  withoutDishResend,
  type DishResendKind,
} from "@/integrations/runtime/dish-resend";
import {
  CircuitOpenError,
  IntegrationError,
  IntegrationValidationError,
  MappingError,
  UnsupportedCapabilityError,
  WebhookVerificationError,
  normalizeIntegrationError,
} from "@/integrations/runtime/integration-errors";
import {
  URGENT_OUTBOX_EVENTS,
  isDishUpdate,
  slowDownUntil,
  spacedRateLimit,
} from "@/integrations/runtime/outbox-priority";
import type { IntegrationRepository } from "@/integrations/runtime/integration-repository";
import { IdempotencyService, stableHash } from "@/integrations/runtime/idempotency-service";
import { ExternalMappingService } from "@/integrations/runtime/mapping-service";
import type {
  IntegrationOutbox,
  ExternalResourceMapping,
  IntegrationDeadLetter,
  IntegrationEvent,
  IntegrationIdempotencyRecord,
  IntegrationReplay,
  OrderAcceptancePolicy,
  UnmappedItemPolicy,
} from "@/integrations/runtime/models";
import type { IntegrationOutboxService } from "@/integrations/runtime/outbox-service";
import { redactSensitive, type IntegrationLogger } from "@/integrations/runtime/redaction";
import type {
  NormalizedExternalOrder,
  ParsedProviderEvent,
  ProviderAdapter,
  ProviderExecutionContext,
  ProviderOperationResult,
  StorePrepDelay,
  ProviderStoreAvailability,
} from "@/integrations/types";
import {
  buildMarketplaceMenu,
  itemSyncHash,
  previewMarketplaceMenuSync,
  snapshot as marketplaceItemSnapshot,
  storeMenuChanges,
  unconfirmedDishes,
} from "@/integrations/marketplace/marketplace-service";
import {
  parseMarketplaceConnectionConfig,
  type MarketplaceStoreStatus,
} from "@/integrations/marketplace/types";
import type { ConfigurationRepository } from "@/platform/repositories/configuration-repository";
import type {
  IntegrationConnection,
  OrderChannelDefinition,
  ProviderCapability,
} from "@/platform/types";
import {
  loadLiveState,
  loadStateRecords,
  TransactionConflictError,
  type TransactionRepository,
} from "@/lib/seramet-repository";
import { commitOnLatest, isRevisionConflict } from "@/lib/commit-on-latest";
import {
  TransactionEngine,
  type TransactionLine,
  type TransactionOrder,
} from "@/lib/transaction-engine";
import type { TransactionState } from "@/lib/transaction-engine";
import { allPermissionCodes } from "@/platform/permissions";
import {
  answeredDishLetters,
  cancelledByApp,
  dishChangeOf,
  isOrderFollowUp,
  type DishChange,
} from "@/integrations/runtime/stale-letters";
import type { IntegrationHealthService } from "@/integrations/runtime/health-service";
import type { StoreFactsReader } from "@/integrations/marketplace/store-facts";
import type { MenuCatalogReader } from "@/integrations/marketplace/menu-catalog-reader";
import { invoiceBalanceMinor, PaymentOrchestrator } from "@/payments/payment-orchestrator";
import { billNamedByReference, unverifiedByReceipt } from "@/payments/mpesa-matching";
import { custodyLedger } from "@/payments/custody-ledger";
import {
  BOOKING_KEY,
  type MarketplaceBooking,
} from "@/integrations/marketplace/accepted-order-booking";
import { parseMajorAmount } from "@/payments/money";
import { deliverySettings, type DeliveryCharge } from "@/delivery/delivery-charge";
import {
  InvalidScheduledTimeError,
  isScheduledHold,
  scheduledOrderTimes,
  shiftScheduledRelease,
} from "@/orders/scheduled-orders";

export type WebhookEnvelope = {
  tenantId: string;
  providerCode: string;
  connectionId: string;
  rawBody: Uint8Array;
  headers: Record<string, string>;
};

export type IntegrationRuntimeDependencies = {
  configuration: ConfigurationRepository;
  registry: ProviderRegistry;
  credentials: CredentialResolver;
  repository: IntegrationRepository;
  transactions: TransactionRepository;
  outbox: IntegrationOutboxService;
  health: IntegrationHealthService;
  logger: IntegrationLogger;
  catalog: MenuCatalogReader;
  storeFacts: StoreFactsReader;
};

export class IntegrationRuntime {
  private events: IntegrationEventStore;
  private idempotency: IdempotencyService;
  private mappings: ExternalMappingService;

  constructor(private dependencies: IntegrationRuntimeDependencies) {
    this.events = new IntegrationEventStore(dependencies.repository);
    this.idempotency = new IdempotencyService(dependencies.repository);
    this.mappings = new ExternalMappingService(dependencies.repository);
  }

  async initiatePayment(input: {
    tenantId: string;
    branchId: string;
    invoiceId: string;
    paymentMethodId: string;
    amountMinor: number;
    currency: string;
    actor: string;
    idempotencyKey: string;
    operation: "PAYMENT_PROMPT" | "QR_PAYMENT";
    customerPhone?: string;
    customer?: Record<string, string>;
    deviceId?: string;
    /**
     * QR only: when this idempotency key already created the intent (a bill
     * reprint), ask the provider for the same intent's QR again instead of
     * returning without one. No new intent or state change is made.
     */
    reissueQrOnReplay?: boolean;
  }) {
    const method = this.dependencies.configuration
      .listPaymentMethods(input.tenantId, true)
      .find(
        (candidate) =>
          candidate.id === input.paymentMethodId || candidate.code === input.paymentMethodId,
      );
    if (!method?.providerConnectionId) {
      throw new IntegrationValidationError("Configured provider payment method is required");
    }
    const connection = this.requireTenantConnection(input.tenantId, method.providerConnectionId);
    this.assertConnectionEnabled(connection);
    if (
      method.metadata["providerOperation"] &&
      method.metadata["providerOperation"] !== input.operation
    )
      throw new IntegrationValidationError(
        "This operation does not match the configured payment method",
      );
    if (connection.branchId && connection.branchId !== input.branchId) {
      throw new IntegrationValidationError("Provider connection is not assigned to this branch");
    }
    const adapter = this.dependencies.registry.resolve(connection, input.operation);
    const operation =
      input.operation === "PAYMENT_PROMPT" ? adapter.createPaymentPrompt : adapter.createPaymentQr;
    if (!operation) {
      throw new UnsupportedCapabilityError(
        `${adapter.definition.displayName} does not implement ${input.operation}`,
      );
    }
    const credentials = await this.resolveCredentials(connection);
    const context: ProviderExecutionContext = {
      connection,
      credentials,
      correlationId: crypto.randomUUID(),
    };
    const orchestrator = new PaymentOrchestrator(this.dependencies.configuration);
    const branchName = this.dependencies.configuration.getBranch(
      input.tenantId,
      input.branchId,
    ).name;
    const created = await commitOnLatest(
      this.dependencies.transactions,
      input.tenantId,
      (current) => {
        const invoice = current.bills.find(
          (candidate) =>
            candidate.id === input.invoiceId &&
            candidate.tenantId === input.tenantId &&
            candidate.branchId === input.branchId,
        );
        if (!invoice) throw new MappingError("Tenant-scoped invoice was not found");
        if (connection.providerId === "provider-daraja" && input.operation === "PAYMENT_PROMPT") {
          if (
            input.amountMinor > invoiceBalanceMinor(invoice, input.currency) ||
            !["OPEN", "PARTIAL", "PENDING"].includes(invoice.status)
          )
            throw new IntegrationValidationError(
              "This prompt exceeds the available invoice balance",
            );
          const waiting = current.paymentOperations?.intents.some(
            (row) =>
              row.tenantId === input.tenantId &&
              row.branchId === input.branchId &&
              row.invoiceIds.includes(input.invoiceId) &&
              row.providerConnectionId === connection.id &&
              row.metadata["operation"] === "PAYMENT_PROMPT" &&
              ["CREATED", "PENDING", "AWAITING_CUSTOMER", "PROCESSING"].includes(row.status) &&
              row.idempotencyKey !== input.idempotencyKey,
          );
          if (waiting)
            throw new IntegrationValidationError(
              "An M-Pesa prompt is already outstanding on this bill",
            );
        }
        const created = orchestrator.createIntent(current, {
          tenantId: input.tenantId,
          branchId: input.branchId,
          ...(invoice.orderIds[0] ? { orderId: invoice.orderIds[0] } : {}),
          invoiceIds: [invoice.id],
          paymentMethodId: method.id,
          amountRequestedMinor: input.amountMinor,
          currency: input.currency,
          createdBy: input.actor,
          ...(input.deviceId ? { deviceId: input.deviceId } : {}),
          idempotencyKey: input.idempotencyKey,
          metadata: { operation: input.operation },
        });
        if (
          created.replayed &&
          (!created.intent.providerReference ||
            created.intent.paymentMethodId !== method.id ||
            created.intent.branchId !== input.branchId ||
            !created.intent.invoiceIds.includes(input.invoiceId) ||
            created.intent.amountRequestedMinor !== input.amountMinor ||
            created.intent.currency !== input.currency ||
            ["FAILED", "CANCELLED", "EXPIRED"].includes(created.intent.status))
        )
          throw new IntegrationValidationError(
            "Check the previous payment request before trying again",
          );
        return { state: created.state, value: created };
      },
      systemActor(input.tenantId, input.branchId, branchName),
      `Created ${method.displayName} payment intent`,
    );
    if (created.replayed && created.intent.providerReference) {
      if (input.operation === "QR_PAYMENT" && input.reissueQrOnReplay) {
        const provider = await operation({ intent: created.intent }, connection, context);
        return { intent: created.intent, provider, replayed: true };
      }
      return { intent: created.intent, replayed: true };
    }
    let result: Awaited<ReturnType<typeof operation>>;
    try {
      result = await operation(
        {
          intent: created.intent,
          customerPhone: input.customerPhone,
          customer: input.customer,
        },
        connection,
        context,
      );
    } catch (error) {
      // The intent is already saved. Leaving it open would block every retry on this bill.
      await this.finishIntent(input.tenantId, created.intent.id, {
        change: (state) =>
          orchestrator.failIntent(state, {
            tenantId: input.tenantId,
            intentId: created.intent.id,
            actor: input.actor,
            reason: "Provider request did not complete",
          }),
        actor: systemActor(input.tenantId, input.branchId, branchName),
        reason: `Failed ${method.displayName} payment`,
      });
      throw error;
    }
    // The provider may take seconds to answer, so the outcome goes onto the newest records.
    const intent = await this.finishIntent(input.tenantId, created.intent.id, {
      change: (state) =>
        result.ok
          ? orchestrator.markIntentInitiated(state, {
              tenantId: input.tenantId,
              intentId: created.intent.id,
              providerReference: result.providerReference ?? created.intent.id,
              status: input.operation === "PAYMENT_PROMPT" ? "AWAITING_CUSTOMER" : "PROCESSING",
              actor: input.actor,
            })
          : orchestrator.failIntent(state, {
              tenantId: input.tenantId,
              intentId: created.intent.id,
              actor: input.actor,
              reason: result.message,
            }),
      actor: systemActor(input.tenantId, input.branchId, branchName),
      reason: result.ok
        ? `Initiated ${method.displayName} payment`
        : `Failed ${method.displayName} payment`,
    });
    return {
      intent,
      provider: result,
      replayed: false,
    };
  }

  async initiateUnallocatedPayment(input: {
    tenantId: string;
    branchId: string;
    paymentMethodId: string;
    amountMinor: number;
    currency: string;
    actor: string;
    idempotencyKey: string;
    merchantReference: string;
    collectionCreditAccountId: string;
    collectionPurpose: string;
    operation: "PAYMENT_PROMPT" | "QR_PAYMENT";
    customerPhone?: string;
    customer?: Record<string, string>;
    expiresAt?: string;
  }) {
    const method = this.dependencies.configuration
      .listPaymentMethods(input.tenantId, true)
      .find(
        (candidate) =>
          candidate.id === input.paymentMethodId || candidate.code === input.paymentMethodId,
      );
    if (!method?.providerConnectionId) {
      throw new IntegrationValidationError("Configured provider payment method is required");
    }
    const connection = this.requireTenantConnection(input.tenantId, method.providerConnectionId);
    if (connection.branchId && connection.branchId !== input.branchId) {
      throw new IntegrationValidationError("Provider connection is not assigned to this branch");
    }
    const adapter = this.dependencies.registry.resolve(connection, input.operation);
    const operation =
      input.operation === "PAYMENT_PROMPT" ? adapter.createPaymentPrompt : adapter.createPaymentQr;
    if (!operation) {
      throw new UnsupportedCapabilityError(
        `${adapter.definition.displayName} does not implement ${input.operation}`,
      );
    }
    const credentials = await this.resolveCredentials(connection);
    const context: ProviderExecutionContext = {
      connection,
      credentials,
      correlationId: crypto.randomUUID(),
    };
    const orchestrator = new PaymentOrchestrator(this.dependencies.configuration);
    const branch = this.dependencies.configuration.getBranch(input.tenantId, input.branchId);
    const created = await commitOnLatest(
      this.dependencies.transactions,
      input.tenantId,
      (current) => {
        const made = orchestrator.createIntent(current, {
          tenantId: input.tenantId,
          branchId: input.branchId,
          invoiceIds: [],
          paymentMethodId: method.id,
          amountRequestedMinor: input.amountMinor,
          currency: input.currency,
          createdBy: input.actor,
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
          idempotencyKey: input.idempotencyKey,
          metadata: {
            operation: input.operation,
            merchantReference: input.merchantReference,
            collectionCreditAccountId: input.collectionCreditAccountId,
            collectionPurpose: input.collectionPurpose,
          },
        });
        return { state: made.state, value: made };
      },
      systemActor(input.tenantId, input.branchId, branch.name),
      `Created ${input.collectionPurpose.toLowerCase()} payment intent`,
    );
    if (created.replayed && created.intent.providerReference) {
      return { intent: created.intent, replayed: true };
    }
    const result = await operation(
      {
        intent: created.intent,
        customerPhone: input.customerPhone,
        customer: input.customer,
      },
      connection,
      context,
    );
    // The provider may take seconds to answer, so the outcome goes onto the newest records.
    const intent = await this.finishIntent(input.tenantId, created.intent.id, {
      change: (state) =>
        result.ok
          ? orchestrator.markIntentInitiated(state, {
              tenantId: input.tenantId,
              intentId: created.intent.id,
              providerReference: result.providerReference ?? created.intent.id,
              status: input.operation === "PAYMENT_PROMPT" ? "AWAITING_CUSTOMER" : "PROCESSING",
              actor: input.actor,
            })
          : orchestrator.failIntent(state, {
              tenantId: input.tenantId,
              intentId: created.intent.id,
              actor: input.actor,
              reason: result.message,
            }),
      actor: systemActor(input.tenantId, input.branchId, branch.name),
      reason: result.ok
        ? `Initiated ${input.collectionPurpose.toLowerCase()} payment`
        : `Failed ${input.collectionPurpose.toLowerCase()} payment`,
    });
    return {
      intent,
      provider: result,
      replayed: false,
    };
  }

  /** Saves a provider's answer about one payment request and returns the request as saved. */
  private finishIntent(
    tenantId: string,
    intentId: string,
    outcome: {
      change: (state: TransactionState) => TransactionState;
      actor: ReturnType<typeof systemActor>;
      reason: string;
    },
  ) {
    return commitOnLatest(
      this.dependencies.transactions,
      tenantId,
      (state) => {
        const next = outcome.change(state);
        return {
          state: next,
          value: next.paymentOperations?.intents.find((item) => item.id === intentId),
        };
      },
      outcome.actor,
      outcome.reason,
    );
  }

  async handleWebhook(envelope: WebhookEnvelope) {
    const { connection, adapter } = this.resolveConnection(envelope);
    const bodyLimit = adapter.definition.adapterMetadata?.webhookBodyLimitBytes ?? 1_048_576;
    if (envelope.rawBody.byteLength > bodyLimit)
      throw new IntegrationValidationError("Webhook body exceeds the configured limit");
    if (!adapter.verifyWebhook || !adapter.parseWebhook)
      throw new UnsupportedCapabilityError("Provider has no verified webhook adapter");
    const credentials = await this.resolveCredentials(connection);
    const request = {
      rawBody: envelope.rawBody,
      headers: lowerCaseHeaders(envelope.headers),
      connection,
      credentials,
    };
    if (!(await adapter.verifyWebhook(request))) throw new WebhookVerificationError();
    const parsedResult = await adapter.parseWebhook(request);
    if (!parsedResult.ok) throw resultToError(parsedResult);
    const parsed = parsedResult.value;
    const payloadHash = await stableHash(envelope.rawBody);
    const idempotencyKey =
      parsed.providerEventId ??
      (parsed.eventType === "ORDER_UPDATED"
        ? `ORDER_UPDATED:${parsed.externalResourceId ?? ""}:${payloadHash}`
        : `${parsed.eventType}:${parsed.externalResourceId ?? payloadHash}`);
    const eventId = crypto.randomUUID();
    const claimed = await this.idempotency.claim(
      envelope.tenantId,
      connection.id,
      idempotencyKey,
      eventId,
    );
    const newEvent = (id: string): IntegrationEvent => {
      const now = new Date().toISOString();
      return {
        id,
        tenantId: envelope.tenantId,
        ...(connection.branchId ? { branchId: connection.branchId } : {}),
        connectionId: connection.id,
        providerId: connection.providerId,
        direction: "INBOUND",
        eventType: parsed.eventType,
        ...(parsed.providerEventId ? { providerEventId: parsed.providerEventId } : {}),
        ...(parsed.externalResourceId ? { externalResourceId: parsed.externalResourceId } : {}),
        correlationId: envelope.headers["x-correlation-id"] ?? crypto.randomUUID(),
        idempotencyKey,
        payload: redactSensitive(parsed.payload),
        payloadHash,
        receivedAt: now,
        status: "RECEIVED",
        attemptCount: 0,
        ...(parsed.requiresOrderFetch ? { requiresOrderFetch: true } : {}),
        createdAt: now,
      };
    };
    if (!claimed.claimed) {
      // A redelivery after a failed or abandoned attempt runs that same event again; anything
      // else (finished, dead-lettered, still running or not yet due) is a true duplicate.
      const taken = await this.reclaimInboundEvent(
        envelope.tenantId,
        connection,
        claimed.record,
        parsed.eventType,
      );
      if (!taken) {
        return {
          accepted: true,
          duplicate: true,
          eventId: claimed.record.eventId,
          result: claimed.record.result,
        };
      }
      let event = taken.event;
      if (!event) {
        // The claim was saved but its event never was; record it now under the claimed id.
        event = newEvent(taken.record.eventId);
        await this.events.append(event);
      }
      return this.runInboundEvent(
        event,
        parsed,
        connection,
        adapter,
        credentials,
        idempotencyKey,
        taken.record.updatedAt,
      );
    }

    const event = newEvent(eventId);
    await this.events.append(event);
    return this.runInboundEvent(
      event,
      parsed,
      connection,
      adapter,
      credentials,
      idempotencyKey,
      claimed.record.updatedAt,
    );
  }

  /**
   * Runs one attempt of an inbound event. A temporary failure (provider timeout, rate limit,
   * database briefly unavailable) is retried with backoff, by the provider's redelivery or by
   * `processDueInboundRetries`, and is dead-lettered only after `INBOUND_MAX_ATTEMPTS`. A
   * permanent failure (validation, mapping) is dead-lettered at once with its reason.
   * `claimToken` is the update time of the idempotency claim this attempt holds; it fences the
   * attempt's failure handling if a later attempt has taken the event over.
   */
  private async runInboundEvent(
    event: IntegrationEvent,
    parsed: ParsedProviderEvent,
    connection: IntegrationConnection,
    adapter: ProviderAdapter,
    credentials: Record<string, string>,
    idempotencyKey: string,
    claimToken: string,
  ) {
    let result: unknown;
    try {
      result = await this.processEvent(event, parsed, connection, adapter, credentials);
      await this.idempotency.complete(event.tenantId, connection.id, idempotencyKey, result);
    } catch (error) {
      throw await this.failInboundAttempt(event, connection, idempotencyKey, claimToken, error);
    }
    // The order is in; bookkeeping below must not turn that into a retry.
    await this.dependencies.health.recordSuccess(connection, true).catch(() => undefined);
    if (event.attemptCount > 0)
      await this.resolveDeadLettersFor(
        event.tenantId,
        connection.id,
        event.id,
        "system:integration-retry",
        `Processed on attempt ${event.attemptCount + 1}`,
      ).catch(() => undefined);
    return { accepted: true, duplicate: false, eventId: event.id, result };
  }

  /**
   * Records a failed attempt: schedules the next try with backoff, or dead-letters the event.
   * Returns the normalized error for the caller to throw.
   */
  private async failInboundAttempt(
    event: IntegrationEvent,
    connection: IntegrationConnection,
    idempotencyKey: string,
    claimToken: string,
    error: unknown,
  ) {
    const normalized = normalizeIntegrationError(error);
    const attempt = event.attemptCount + 1;
    // Marketplace order events and authenticated Daraja notifications get bounded retries.
    const managedRetry = managedInboundEvent(connection, event.eventType);
    if (managedRetry) {
      const current = await this.dependencies.repository.getIdempotency(
        event.tenantId,
        connection.id,
        idempotencyKey,
      );
      // A newer attempt took this event over after the lease ran out; its outcome counts.
      if (current && (current.eventId !== event.id || current.updatedAt !== claimToken))
        return normalized;
    }
    const retry = normalized.retryable && (!managedRetry || attempt < INBOUND_MAX_ATTEMPTS);
    if (retry) {
      await this.events.updateStatus(event.tenantId, event.id, {
        status: "RETRY_PENDING",
        lastError: normalized.message,
        attemptCount: attempt,
        nextAttemptAt: managedRetry
          ? new Date(
              Date.now() + inboundRetryDelayMs(attempt, normalized.retryAfterMs),
            ).toISOString()
          : undefined,
      });
      if (managedRetry)
        await this.releaseInboundClaim(
          event.tenantId,
          connection.id,
          idempotencyKey,
          event.id,
          claimToken,
        );
    } else {
      await this.deadLetterEvent(
        event,
        normalized.retryable
          ? `${normalized.message} (gave up after ${attempt} attempts)`
          : normalized.message,
        attempt,
      );
    }
    await this.dependencies.health
      .recordFailure(
        connection,
        normalized.message,
        normalized.retryAfterMs
          ? new Date(Date.now() + normalized.retryAfterMs).toISOString()
          : undefined,
      )
      .catch(() => undefined);
    return normalized;
  }

  /** Marks this attempt's claim as failed so the next redelivery or retry sweep may take it. */
  private async releaseInboundClaim(
    tenantId: string,
    connectionId: string,
    idempotencyKey: string,
    eventId: string,
    claimToken: string,
  ) {
    const current = await this.dependencies.repository.getIdempotency(
      tenantId,
      connectionId,
      idempotencyKey,
    );
    if (
      !current ||
      current.eventId !== eventId ||
      current.status !== "PROCESSING" ||
      current.updatedAt !== claimToken
    )
      return;
    await this.dependencies.repository.replaceIdempotency(current, {
      ...current,
      status: "FAILED",
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * Takes over an inbound order event whose earlier attempt failed temporarily and is now due,
   * or whose worker stopped mid-attempt (claim held past the lease). Only one caller can win.
   * `event` is null when the claim was saved but its event never was; the caller records it.
   */
  private async reclaimInboundEvent(
    tenantId: string,
    connection: IntegrationConnection,
    record: IntegrationIdempotencyRecord,
    deliveredEventType?: string,
  ): Promise<{ event: IntegrationEvent | null; record: IntegrationIdempotencyRecord } | null> {
    if (record.status === "COMPLETED") return null;
    const now = Date.now();
    const leaseExpired = now - Date.parse(record.updatedAt) > INBOUND_CLAIM_LEASE_MS;
    const event = await this.events.get(tenantId, record.eventId);
    if (!event) {
      if (!deliveredEventType || !managedInboundEvent(connection, deliveredEventType)) return null;
      if (record.status !== "FAILED" && !leaseExpired) return null;
    } else {
      if (event.connectionId !== connection.id || !managedInboundEvent(connection, event.eventType))
        return null;
      const due =
        event.status === "RETRY_PENDING" &&
        record.status === "FAILED" &&
        (!event.nextAttemptAt || Date.parse(event.nextAttemptAt) <= now);
      const abandoned =
        ["RECEIVED", "PROCESSING", "RETRY_PENDING"].includes(event.status) &&
        record.status === "PROCESSING" &&
        leaseExpired &&
        (!event.nextAttemptAt || Date.parse(event.nextAttemptAt) <= now);
      if (!due && !abandoned) return null;
    }
    const next: IntegrationIdempotencyRecord = {
      ...record,
      status: "PROCESSING",
      updatedAt: new Date(Math.max(now, Date.parse(record.updatedAt) + 1)).toISOString(),
    };
    const won = await this.dependencies.repository.replaceIdempotency(record, next);
    return won ? { event, record: next } : null;
  }

  /**
   * Retries inbound order events that failed temporarily, or whose worker stopped mid-attempt,
   * and that the provider has not redelivered, once each is due. Run every minute by the
   * integration recovery job. Events older than `INBOUND_RECOVERY_WINDOW_MS` are left for staff.
   */
  async processDueInboundRetries(tenantId: string, limit = 25) {
    const now = Date.now();
    const candidates = await this.dependencies.repository.listInboundRecoveryEvents(
      tenantId,
      new Date(now - INBOUND_RECOVERY_WINDOW_MS).toISOString(),
      Math.max(1, Math.min(100, limit)) * 4,
    );
    const due = candidates
      .filter(
        (event) =>
          Boolean(event.idempotencyKey) &&
          (!event.nextAttemptAt || Date.parse(event.nextAttemptAt) <= now),
      )
      .slice(0, Math.max(1, Math.min(100, limit)));
    const results: Array<{ eventId: string; status: "PROCESSED" | "FAILED" | "SKIPPED" }> = [];
    for (const event of due) {
      const connection = this.dependencies.configuration
        .listConnections(tenantId)
        .find((item) => item.id === event.connectionId);
      if (!connection || connection.status === "DISABLED") {
        results.push({ eventId: event.id, status: "SKIPPED" });
        continue;
      }
      const record = await this.dependencies.repository.getIdempotency(
        tenantId,
        connection.id,
        event.idempotencyKey!,
      );
      if (!record || record.eventId !== event.id) {
        results.push({ eventId: event.id, status: "SKIPPED" });
        continue;
      }
      const taken = await this.reclaimInboundEvent(tenantId, connection, record);
      if (!taken?.event) {
        results.push({ eventId: event.id, status: "SKIPPED" });
        continue;
      }
      try {
        let adapter: ProviderAdapter;
        let credentials: Record<string, string>;
        try {
          adapter = this.dependencies.registry.resolve(connection);
          credentials = await this.resolveCredentials(connection);
        } catch (error) {
          // Setup failures count as attempts too, so they back off and end in a dead letter.
          throw await this.failInboundAttempt(
            taken.event,
            connection,
            event.idempotencyKey!,
            taken.record.updatedAt,
            error,
          );
        }
        let parsed: ParsedProviderEvent;
        try {
          parsed = await storedInboundEvent(taken.event, adapter, connection, credentials);
        } catch (error) {
          throw await this.failInboundAttempt(
            taken.event,
            connection,
            event.idempotencyKey!,
            taken.record.updatedAt,
            error,
          );
        }
        await this.runInboundEvent(
          taken.event,
          parsed,
          connection,
          adapter,
          credentials,
          event.idempotencyKey!,
          taken.record.updatedAt,
        );
        results.push({ eventId: event.id, status: "PROCESSED" });
      } catch {
        results.push({ eventId: event.id, status: "FAILED" });
      }
    }
    return { processed: results.length, results };
  }

  /** Closes open dead letters raised for one event once its order has gone through. */
  private async resolveDeadLettersFor(
    tenantId: string,
    connectionId: string,
    sourceId: string,
    actorId: string,
    reason: string,
  ) {
    for (const letter of await this.dependencies.repository.listDeadLetters(
      tenantId,
      connectionId,
    )) {
      if (letter.sourceId === sourceId && letter.status === "OPEN")
        await this.dependencies.repository.updateDeadLetter(tenantId, letter.id, {
          status: "RESOLVED",
          resolvedAt: new Date().toISOString(),
          resolvedBy: actorId,
          resolutionReason: reason,
        });
    }
  }

  async enqueueOutbound(input: {
    tenantId: string;
    branchId?: string;
    connectionId: string;
    eventType: string;
    resourceType: string;
    resourceId: string;
    payload: unknown;
    idempotencyKey: string;
    coalescingKey?: string;
    nextAttemptAt?: string;
  }) {
    const connection = this.requireTenantConnection(input.tenantId, input.connectionId);
    const record = {
      ...input,
      providerId: connection.providerId,
      correlationId: crypto.randomUUID(),
      payload: redactSensitive(input.payload),
      maxAttempts: Number(connection.configuration["maxRetryAttempts"] ?? 4),
    };
    return input.coalescingKey
      ? this.dependencies.outbox.enqueueCoalesced({ ...record, coalescingKey: input.coalescingKey })
      : this.dependencies.outbox.enqueue(record);
  }

  /**
   * Asks the provider about payment prompts that have had no answer, so a cancelled or timed-out
   * prompt is marked failed with a reason the cashier can act on. A provider saying "paid" without
   * a receipt is noted but not counted as money; the receipt arrives by callback or notification.
   */
  async checkPendingPrompts(
    tenantId: string,
    options: { branchId?: string; intentId?: string; olderThanMs?: number; limit?: number } = {},
  ) {
    const olderThan = Date.now() - (options.olderThanMs ?? 45_000);
    const newerThan = Date.now() - 24 * 60 * 60 * 1000;
    const unanswered = (source: TransactionState) =>
      (source.paymentOperations?.intents ?? [])
        .filter(
          (intent) =>
            intent.tenantId === tenantId &&
            (options.branchId === undefined || intent.branchId === options.branchId) &&
            intent.metadata["operation"] !== "QR_PAYMENT" &&
            intent.providerConnectionId &&
            intent.providerReference &&
            ["PENDING", "AWAITING_CUSTOMER", "PROCESSING"].includes(intent.status) &&
            (options.intentId
              ? intent.id === options.intentId
              : Date.parse(intent.createdAt) <= olderThan &&
                Date.parse(intent.createdAt) >= newerThan),
        )
        .slice(0, options.limit ?? 10);
    // Unanswered prompts are open records, so the working set shows whether there is anything
    // to ask the provider about. Usually there is not, and the history is never read. When
    // there is, the outcomes are collected first and then applied to the newest full state.
    const live = await loadLiveState(this.dependencies.transactions, tenantId);
    if (unanswered(live).length === 0) return { checked: 0, results: [] };
    const candidates = unanswered(await this.dependencies.transactions.loadState(tenantId));
    const results: Array<{ intentId: string; outcome: string; reason?: string }> = [];
    const outcomes: Array<(state: TransactionState) => TransactionState> = [];
    for (const intent of candidates) {
      const connection = this.dependencies.configuration
        .listConnections(tenantId)
        .find((item) => item.id === intent.providerConnectionId);
      const adapter = connection
        ? this.dependencies.registry.get(connection.providerId)
        : undefined;
      if (
        !connection ||
        connection.status === "DISABLED" ||
        (connection.branchId && connection.branchId !== intent.branchId) ||
        !adapter?.queryPayment
      ) {
        results.push({ intentId: intent.id, outcome: "UNSUPPORTED" });
        continue;
      }
      const queried = await adapter.queryPayment(intent.providerReference!, {
        connection,
        credentials: await this.resolveCredentials(connection),
        correlationId: crypto.randomUUID(),
      });
      if (!queried.ok) {
        results.push({ intentId: intent.id, outcome: "UNKNOWN", reason: queried.message });
        continue;
      }
      if (queried.value.status === "FAILED") {
        const reason = queried.value.failureReason ?? "The payment was not completed";
        outcomes.push((state) =>
          // The customer's payment may have arrived while the provider was being asked.
          state.paymentOperations?.intents.find((item) => item.id === intent.id)?.status ===
          intent.status
            ? new PaymentOrchestrator(this.dependencies.configuration).failIntent(state, {
                tenantId,
                intentId: intent.id,
                actor: `${connection.displayName} status check`,
                reason,
              })
            : state,
        );
        results.push({ intentId: intent.id, outcome: "FAILED", reason });
      } else if (queried.value.status === "CONFIRMED") {
        if (intent.metadata["providerReportsPaid"] !== true)
          outcomes.push((state) => {
            const record = state.paymentOperations?.intents.find((item) => item.id === intent.id);
            if (record) record.metadata = { ...record.metadata, providerReportsPaid: true };
            return state;
          });
        results.push({ intentId: intent.id, outcome: "PAID_AWAITING_RECEIPT" });
      } else {
        results.push({ intentId: intent.id, outcome: "WAITING" });
      }
    }
    if (outcomes.length) {
      const branch = this.dependencies.configuration.getBranch(tenantId, candidates[0]!.branchId);
      await commitOnLatest(
        this.dependencies.transactions,
        tenantId,
        (latest) => ({
          state: outcomes.reduce((state, apply) => apply(state), latest),
          value: undefined,
        }),
        systemActor(tenantId, branch.id, branch.name),
        "Checked unanswered payment prompts",
      );
    }
    return { checked: results.length, results };
  }

  /** Tells the provider where to send payments customers make without a Seramet request. */
  async registerPaymentNotifications(tenantId: string, connectionId: string) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    const adapter = this.dependencies.registry.resolve(connection);
    if (!adapter.registerPaymentNotification)
      throw new UnsupportedCapabilityError("Provider does not register payment notifications");
    const result = await adapter.registerPaymentNotification(
      {},
      {
        connection,
        credentials: await this.resolveCredentials(connection),
        correlationId: crypto.randomUUID(),
      },
    );
    if (!result.ok) throw resultToError(result);
    return result.value;
  }

  async registerMpesaHistory(tenantId: string, connectionId: string, nominatedNumber: string) {
    const connection = this.requireSandboxDaraja(tenantId, connectionId);
    const adapter = this.dependencies.registry.resolve(connection);
    if (!adapter.registerPaymentHistory)
      throw new UnsupportedCapabilityError("Pull registration unavailable");
    const result = await adapter.registerPaymentHistory(
      { nominatedNumber },
      {
        connection,
        credentials: await this.resolveCredentials(connection),
        correlationId: crypto.randomUUID(),
      },
    );
    if (!result.ok) throw resultToError(result);
    return result.value;
  }

  private requireSandboxDaraja(tenantId: string, connectionId: string) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    this.assertConnectionEnabled(connection);
    if (
      connection.providerId !== "provider-daraja" ||
      connection.environment !== "SANDBOX" ||
      !connection.branchId
    )
      throw new UnsupportedCapabilityError("A sandbox branch Daraja connection is required");
    return connection;
  }

  async recoverMpesaHistory(
    tenantId: string,
    connectionId: string,
    input: DarajaHistoryWindow,
    actorId: string,
  ) {
    const connection = this.requireSandboxDaraja(tenantId, connectionId);
    const adapter = this.dependencies.registry.resolve(connection);
    if (!adapter.pullPaymentHistory)
      throw new UnsupportedCapabilityError("Pull Transactions unavailable");
    const id = crypto.randomUUID();
    const stamp = new Date().toISOString();
    const event: IntegrationEvent = {
      id,
      tenantId,
      branchId: connection.branchId!,
      connectionId,
      providerId: connection.providerId,
      direction: "OUTBOUND",
      eventType: "MPESA_HISTORY_PAGE",
      providerEventId: id,
      idempotencyKey: id,
      correlationId: id,
      payload: { ...input, actorId },
      payloadHash: await stableHash({ input, actorId }),
      receivedAt: stamp,
      createdAt: stamp,
      status: "PROCESSING",
      attemptCount: 1,
    };
    await this.events.append(event);
    try {
      const pulled = await adapter.pullPaymentHistory(input, {
        connection,
        credentials: await this.resolveCredentials(connection),
        correlationId: id,
      });
      if (!pulled.ok) throw resultToError(pulled);
      // Bound per-request work. Offset is a row offset; a subsequent request may replay overlaps.
      const page = pulled.value.rows.slice(0, 50);
      const outcomes: Array<{ receipt: string; status: string }> = [];
      for (const row of page) {
        const repository = this.dependencies.transactions;
        const latest = repository.loadStateWithRevision
          ? await repository.loadStateWithRevision(tenantId)
          : { state: await repository.loadState(tenantId), revision: undefined };
        const existing = latest.state.paymentOperations?.transactions.find(
          (t) => t.providerConnectionId === connectionId && t.providerTransactionId === row.receipt,
        );
        if (existing) {
          if (
            existing.branchId !== connection.branchId ||
            existing.amountMinor !== row.amountMinor ||
            existing.currency !== "KES" ||
            existing.direction !== "COLLECTION"
          )
            throw new IntegrationValidationError(
              "Historical receipt conflicts with a recorded collection",
            );
          outcomes.push({ receipt: row.receipt, status: "DUPLICATE" });
          continue;
        }
        const date = currentBusinessDate(tenantId, connection.branchId!, new Date(row.occurredAt));
        if (
          latest.state.paymentOperations?.dayCloses.some(
            (d) =>
              d.branchId === connection.branchId &&
              d.businessDate === date &&
              d.status === "CLOSED",
          )
        ) {
          outcomes.push({ receipt: row.receipt, status: "CLOSED_PERIOD_REVIEW" });
          continue;
        }
        const parsed: ParsedProviderEvent = {
          eventType: "PAYMENT_CONFIRMED",
          providerEventId: row.receipt,
          externalResourceId: row.receipt,
          providerTransactionId: row.receipt,
          amountMinor: row.amountMinor,
          currency: "KES",
          occurredAt: row.occurredAt,
          merchantReference: row.accountReference ?? row.receipt,
          directPayment: {
            ...(row.accountReference ? { customerReference: row.accountReference } : {}),
          },
          payload: row,
        };
        const outcome = await this.recordDirectPayment(
          event,
          parsed,
          connection,
          latest.state,
          parsed.directPayment!,
          latest.revision,
        );
        outcomes.push({ receipt: row.receipt, status: String(outcome.status) });
      }
      const nextOffset = page.length ? input.offset + page.length : pulled.value.nextOffset;
      const summary = {
        requestId: id,
        nextOffset,
        outcomes,
        complete: nextOffset === null,
        needsReview: outcomes.some(
          (o) => o.status === "CLOSED_PERIOD_REVIEW" || o.status === "AMOUNT_MISMATCH",
        ),
      };
      await this.events.updateStatus(tenantId, id, {
        status: summary.needsReview ? "MAPPING_REQUIRED" : "PROCESSED",
        processedAt: new Date().toISOString(),
        responseMetadata: summary,
      });
      return summary;
    } catch (error) {
      await this.events.updateStatus(tenantId, id, {
        status: "FAILED",
        lastError:
          "M-Pesa history page could not be fully reconciled; replay the same window and offset",
      });
      throw error;
    }
  }

  async syncMpesaSettlements(tenantId: string, connectionId: string) {
    const connection = this.requireSandboxDaraja(tenantId, connectionId);
    const repository = this.dependencies.transactions;
    const latest = repository.loadStateWithRevision
      ? await repository.loadStateWithRevision(tenantId)
      : { state: await repository.loadState(tenantId), revision: undefined };
    const result = new ReconciliationEngine(
      this.dependencies.configuration,
    ).syncExactMpesaSettlements(latest.state, {
      tenantId,
      branchId: connection.branchId!,
      connectionId,
    });
    if (result.matches.length) {
      const branch = this.dependencies.configuration.getBranch(tenantId, connection.branchId!);
      await repository.saveState(
        result.state,
        systemActor(tenantId, branch.id, branch.name),
        "Exact M-Pesa settlement reconciliation",
        latest.revision === undefined ? undefined : { expectedRevision: latest.revision },
      );
    }
    return { matches: result.matches, review: result.review };
  }

  async createMpesaOrganizationRequest(
    tenantId: string,
    connectionId: string,
    actorId: string,
    body: Record<string, unknown>,
  ) {
    const connection = this.requireSandboxDaraja(tenantId, connectionId);
    const state = await this.dependencies.transactions.loadState(tenantId);
    const payload = buildOrganizationRequest(
      state,
      connection,
      actorId,
      body,
      this.dependencies.configuration,
    );
    // A reversal can only be requested once for its original collection, irrespective of a
    // browser-generated request key. Payout retries reuse the caller's immutable request key.
    const identity =
      payload.kind === "REVERSAL" ? payload.originalTransactionId : payload.requestKey;
    const id =
      "mpesa-org-" + (await stableHash({ tenantId, connectionId, identity, kind: payload.kind }));
    const hash = await stableHash(payload);
    const existing = await this.events.get(tenantId, id);
    if (existing) {
      if (existing.payloadHash !== hash)
        throw new IntegrationValidationError(
          "Operation key is already in use with different details",
        );
      return existing;
    }
    const now = new Date().toISOString();
    const event: IntegrationEvent = {
      id,
      tenantId,
      branchId: connection.branchId!,
      connectionId,
      providerId: connection.providerId,
      direction: "OUTBOUND",
      eventType: "MPESA_ORGANIZATION_REQUEST",
      providerEventId: id,
      idempotencyKey: id,
      correlationId: id,
      payload,
      payloadHash: hash,
      receivedAt: now,
      createdAt: now,
      status: "QUEUED",
      attemptCount: 0,
    };
    try {
      await this.events.append(event);
    } catch (error) {
      const prior = await this.events.get(tenantId, id);
      if (!prior || prior.payloadHash !== hash) throw error;
      return prior;
    }
    return event;
  }

  async listMpesaOrganizationRequests(tenantId: string, connectionId: string) {
    const connection = this.requireSandboxDaraja(tenantId, connectionId);
    const state = await this.dependencies.transactions.loadState(tenantId);
    const accounts = (state.paymentOperations?.accounts ?? [])
      .filter(
        (a) =>
          a.tenantId === tenantId &&
          a.active &&
          a.currency === "KES" &&
          (!a.branchId || a.branchId === connection.branchId) &&
          (a.type === "EXPENSE" ||
            (a.type === "MOBILE_MONEY" && a.providerConnectionId === connectionId)),
      )
      .map(({ id, name, type }) => ({ id, name, type }));
    const refunds = state.refunds
      .filter(
        (r) =>
          r.tenantId === tenantId && r.branchId === connection.branchId && r.status === "APPROVED",
      )
      .map(({ id, invoiceId, amount }) => ({ id, invoiceId, amount }));
    return {
      operations: await this.events.list(tenantId, {
        connectionId,
        eventType: "MPESA_ORGANIZATION_REQUEST",
        direction: "OUTBOUND",
      }),
      accounts,
      refunds,
    };
  }

  async approveMpesaOrganizationRequest(
    tenantId: string,
    connectionId: string,
    requestId: string,
    actorId: string,
  ) {
    const connection = this.requireSandboxDaraja(tenantId, connectionId);
    const event = await this.events.get(tenantId, requestId);
    if (
      !event ||
      event.connectionId !== connectionId ||
      event.branchId !== connection.branchId ||
      event.eventType !== "MPESA_ORGANIZATION_REQUEST"
    )
      throw new MappingError("Organization request not found");
    const payload = event.payload as MpesaOrganizationRequest;
    if (payload.requestedBy === actorId)
      throw new IntegrationValidationError("A different authorized person must approve");
    if (event.status !== "QUEUED") return event;
    const state = await this.dependencies.transactions.loadState(tenantId);
    assertOrganizationPeriodOpen(
      state,
      connection.branchId!,
      currentBusinessDate(tenantId, connection.branchId!),
    );
    const current = buildOrganizationRequest(
      state,
      connection,
      payload.requestedBy,
      payload,
      this.dependencies.configuration,
    );
    if ((await stableHash(current)) !== event.payloadHash)
      throw new IntegrationValidationError(
        "The approved operation no longer matches the original request",
      );
    const adapter = this.dependencies.registry.resolve(connection);
    const credentials = await this.resolveCredentials(connection);
    const claim = await this.idempotency.claim(
      tenantId,
      connectionId,
      `mpesa-send:${requestId}`,
      event.id,
    );
    if (!claim.claimed) return (await this.events.get(tenantId, requestId))!;
    // Never retry a disbursement automatically, even when the provider acknowledgement is lost.
    const context = { connection, credentials, correlationId: requestId };
    await this.events.updateStatus(tenantId, requestId, {
      status: "PROCESSING",
      attemptCount: 1,
      responseMetadata: { approvedBy: actorId },
    });
    try {
      const result =
        payload.kind === "REVERSAL"
          ? await adapter.requestOrganizationReversal?.(
              {
                receipt: payload.originalReceipt!,
                amountMinor: payload.amountMinor,
                remarks: payload.remarks,
              },
              context,
            )
          : await adapter.requestOrganizationPayout?.(
              {
                kind: payload.kind,
                requestId: (await stableHash(requestId)).slice(0, 19),
                recipient: payload.recipient!,
                ...(payload.accountReference ? { accountReference: payload.accountReference } : {}),
                amountMinor: payload.amountMinor,
                currency: "KES",
                remarks: payload.remarks,
              },
              context,
            );
      if (!result?.ok) {
        return this.events.updateStatus(tenantId, requestId, {
          status: "MAPPING_REQUIRED",
          lastError: "Provider acknowledgement absent; investigate before any further request",
        });
      }
      return this.events.updateStatus(tenantId, requestId, {
        status: "PROCESSING",
        externalResourceId: result.value.conversationId,
        responseMetadata: {
          approvedBy: actorId,
          originatorConversationId: result.value.originatorConversationId,
        },
      });
    } catch {
      return this.events.updateStatus(tenantId, requestId, {
        status: "MAPPING_REQUIRED",
        lastError: "Provider outcome is uncertain; do not resend",
      });
    }
  }

  private async processMpesaOrganizationResult(
    event: IntegrationEvent,
    parsed: ParsedProviderEvent,
    connection: IntegrationConnection,
  ) {
    if (
      connection.environment !== "SANDBOX" ||
      connection.providerId !== "provider-daraja" ||
      !connection.branchId
    )
      throw new IntegrationValidationError("Organization callbacks are not live-certified");
    const result = (
      parsed.payload as {
        Result?: {
          ResultType?: number | string;
          ResultCode?: number | string;
          OriginatorConversationID?: string;
          TransactionID?: string;
          ResultParameters?: { ResultParameter?: Array<{ Key?: string; Value?: unknown }> };
        };
      }
    ).Result;
    const matches = await this.dependencies.repository.findMpesaOrganizationRequests(
      event.tenantId,
      connection.id,
      String(parsed.externalResourceId ?? ""),
      String(result?.OriginatorConversationID ?? ""),
    );
    if (matches.length !== 1 || matches[0]!.branchId !== connection.branchId)
      throw new IntegrationError(
        "M-Pesa organization acknowledgement not found",
        "MPESA_ORGANIZATION_UNRESOLVED",
        true,
        409,
      );
    const request = matches[0]!;
    if (request.eventType === "ACCOUNT_BALANCE_REQUEST")
      return this.processMpesaBalanceResult(event, parsed, connection);
    if (request.status === "PROCESSED" || request.status === "FAILED")
      return { status: "DUPLICATE" };
    if (!result || String(result.ResultType) !== "0") return { status: "PENDING" };
    if (String(result.ResultCode) !== "0") {
      // Nonzero results may be timeout/ambiguous. Keep an explicit review gate and no ledger.
      await this.events.updateStatus(event.tenantId, request.id, {
        status: "MAPPING_REQUIRED",
        lastError: "M-Pesa returned a non-success result; confirm final status before retry",
      });
      return { status: "NEEDS_REVIEW" };
    }
    const payload = request.payload as MpesaOrganizationRequest;
    const receipt = String(result.TransactionID ?? "").toUpperCase();
    const fields = result.ResultParameters?.ResultParameter ?? [];
    const amount = fields.find((p) => p.Key === "TransactionAmount" || p.Key === "Amount")?.Value;
    if (
      !/^[A-Z0-9]{6,40}$/.test(receipt) ||
      receipt === payload.originalReceipt ||
      ((payload.kind !== "REVERSAL" || amount !== undefined) &&
        parseMajorAmount(String(amount ?? ""), "KES") !== payload.amountMinor)
    )
      throw new IntegrationValidationError(
        "Organization result does not prove the requested transfer",
      );
    const returnedReceipt = fields.find((p) => p.Key === "TransactionReceipt")?.Value;
    if (returnedReceipt !== undefined && String(returnedReceipt).toUpperCase() !== receipt)
      throw new IntegrationValidationError("Organization receipt fields conflict");
    const repository = this.dependencies.transactions;
    const latest = repository.loadStateWithRevision
      ? await repository.loadStateWithRevision(event.tenantId)
      : { state: await repository.loadState(event.tenantId), revision: undefined };
    let next = latest.state;
    const date = currentBusinessDate(event.tenantId, connection.branchId);
    const branch = this.dependencies.configuration.getBranch(event.tenantId, connection.branchId);
    const actor = systemActor(event.tenantId, branch.id, branch.name);
    const journalId = "MPESA-DISBURSEMENT-" + request.id;
    const already =
      payload.kind === "REVERSAL"
        ? next.refunds.some(
            (r) =>
              r.id === payload.refundId &&
              r.status === "COMPLETED" &&
              r.payoutReference === receipt,
          )
        : next.paymentOperations?.journals.some(
            (j) =>
              j.id === journalId &&
              j.sourceId === request.id &&
              j.lines.some(
                (line) =>
                  line.metadata["receipt"] === receipt &&
                  line.metadata["connectionId"] === connection.id,
              ),
          );
    if (!already) {
      assertOrganizationPeriodOpen(next, branch.id, date);
      if (
        (await stableHash(
          buildOrganizationRequest(
            next,
            connection,
            payload.requestedBy,
            payload,
            this.dependencies.configuration,
          ),
        )) !== request.payloadHash
      )
        throw new IntegrationValidationError(
          "Financial source or refund changed; provider result must be reconciled",
        );
      if (payload.kind === "REVERSAL") {
        next = payOutRefund(
          next,
          actor,
          { refundId: payload.refundId!, reference: receipt },
          { originalTransactionId: payload.originalTransactionId!, receipt },
        );
      } else {
        const prior = next.paymentOperations!.journals.find(
          (j) =>
            j.sourceType === "PROVIDER_DISBURSEMENT" &&
            j.lines.some(
              (line) =>
                line.metadata["receipt"] === receipt &&
                line.metadata["connectionId"] === connection.id,
            ),
        );
        if (prior) throw new IntegrationValidationError("M-Pesa disbursement receipt already used");
        next.paymentOperations!.journals.unshift(
          createJournal({
            id: journalId,
            tenantId: event.tenantId,
            branchId: branch.id,
            sourceType: "PROVIDER_DISBURSEMENT",
            sourceId: request.id,
            businessDate: date,
            description: `M-Pesa ${payload.kind} ${receipt}`,
            postedBy: actor.name,
            lines: [
              {
                accountId: payload.expenseAccountId!,
                debitMinor: payload.amountMinor,
                creditMinor: 0,
                currency: "KES",
                metadata: { receipt, connectionId: connection.id },
              },
              {
                accountId: payload.sourceAccountId!,
                debitMinor: 0,
                creditMinor: payload.amountMinor,
                currency: "KES",
                metadata: { receipt, connectionId: connection.id },
              },
            ],
          }),
        );
      }
      await repository.saveState(
        next,
        actor,
        `Confirmed M-Pesa organization operation ${request.id}`,
        latest.revision === undefined ? undefined : { expectedRevision: latest.revision },
      );
    }
    await this.events.updateStatus(event.tenantId, request.id, {
      status: "PROCESSED",
      processedAt: new Date().toISOString(),
      responseMetadata: { ...request.responseMetadata, receipt, ledgerPosted: true },
    });
    return { status: "COMPLETED" };
  }

  /** A sandbox-only read operation. Acknowledgement is PENDING, never a balance. */
  async requestMpesaBalance(tenantId: string, connectionId: string, actorId: string) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    this.assertConnectionEnabled(connection);
    if (
      connection.providerId !== "provider-daraja" ||
      connection.environment !== "SANDBOX" ||
      !connection.branchId
    )
      throw new UnsupportedCapabilityError(
        "Only sandbox branch M-Pesa balance inquiries are enabled",
      );
    const adapter = this.dependencies.registry.resolve(connection);
    if (!adapter.queryAccountBalance)
      throw new UnsupportedCapabilityError("Balance query unavailable");
    const credentials = await this.resolveCredentials(connection);
    const stamp = new Date().toISOString();
    const eventId = crypto.randomUUID();
    await this.events.append({
      id: eventId,
      tenantId,
      branchId: connection.branchId,
      connectionId,
      providerId: connection.providerId,
      direction: "OUTBOUND",
      eventType: "ACCOUNT_BALANCE_REQUEST",
      providerEventId: eventId,
      idempotencyKey: eventId,
      payloadHash: await stableHash({ actorId }),
      correlationId: eventId,
      payload: { actorId },
      receivedAt: stamp,
      createdAt: stamp,
      status: "PROCESSING",
      attemptCount: 1,
    });
    const result = await adapter.queryAccountBalance({
      connection,
      credentials,
      correlationId: eventId,
    });
    if (!result.ok) {
      // No retry: an ambiguous acknowledgement may still result in a callback.
      await this.events.updateStatus(tenantId, eventId, {
        status: result.retryable ? "RETRY_PENDING" : "FAILED",
        lastError: result.message,
      });
      return { requestId: eventId, status: result.retryable ? "UNKNOWN" : "FAILED" };
    }
    await this.events.updateStatus(tenantId, eventId, {
      externalResourceId: result.value.conversationId,
      responseMetadata: { originatorConversationId: result.value.originatorConversationId },
    });
    return { requestId: eventId, status: "PENDING" };
  }

  async getMpesaBalanceRequest(tenantId: string, connectionId: string, requestId: string) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    const event = await this.events.get(tenantId, requestId);
    if (
      !event ||
      event.connectionId !== connection.id ||
      event.branchId !== connection.branchId ||
      event.eventType !== "ACCOUNT_BALANCE_REQUEST" ||
      event.direction !== "OUTBOUND"
    )
      throw new MappingError("Balance request not found");
    return {
      requestId,
      status:
        event.status === "PROCESSED"
          ? "COMPLETED"
          : event.status === "FAILED"
            ? "FAILED"
            : event.status === "RETRY_PENDING"
              ? "UNKNOWN"
              : "PENDING",
      ...(event.status === "PROCESSED"
        ? { balances: event.responseMetadata?.["balances"], receivedAt: event.processedAt }
        : {}),
    };
  }

  private async processMpesaBalanceResult(
    event: IntegrationEvent,
    parsed: ParsedProviderEvent,
    connection: IntegrationConnection,
  ) {
    if (connection.providerId !== "provider-daraja" || connection.environment !== "SANDBOX")
      throw new IntegrationValidationError("Organization callbacks are not live-certified");
    const result = (
      parsed.payload as {
        Result?: {
          ResultType?: string | number;
          ResultCode?: string | number;
          OriginatorConversationID?: string;
          ResultParameters?: { ResultParameter?: Array<{ Key?: string; Value?: unknown }> };
        };
      }
    ).Result;
    const matches = (
      await this.dependencies.repository.findMpesaOrganizationRequests(
        event.tenantId,
        connection.id,
        String(parsed.externalResourceId ?? ""),
        String(result?.OriginatorConversationID ?? ""),
      )
    ).filter(
      (row) => row.eventType === "ACCOUNT_BALANCE_REQUEST" && row.branchId === connection.branchId,
    );
    if (matches.length !== 1)
      throw new IntegrationError(
        "Balance request acknowledgement not found",
        "BALANCE_REQUEST_UNRESOLVED",
        true,
        409,
      );
    const request = matches[0]!;
    if (request.status === "PROCESSED" || request.status === "FAILED")
      return { status: "DUPLICATE" };
    if (!result || String(result.ResultType) !== "0") return { status: "PENDING" };
    if (String(result.ResultCode) !== "0") {
      await this.events.updateStatus(event.tenantId, request.id, {
        status: "FAILED",
        processedAt: new Date().toISOString(),
        lastError: "M-Pesa balance inquiry failed",
      });
      return { status: "FAILED" };
    }
    const raw = result.ResultParameters?.ResultParameter?.find(
      (entry) => entry.Key === "AccountBalance",
    )?.Value;
    if (typeof raw !== "string" || raw.length > 4096)
      throw new IntegrationValidationError("Balance data is missing or too large");
    const balances = raw.split("&").map((entry) => {
      const [account, currency, current, available, reserved, uncleared, ...extra] =
        entry.split("|");
      if (
        !account ||
        currency !== "KES" ||
        extra.length ||
        [current, available, reserved, uncleared].some((v) => v === undefined)
      )
        throw new IntegrationValidationError("Unrecognized M-Pesa balance account format");
      return {
        account,
        currency,
        amountsMinor: [current!, available!, reserved!, uncleared!].map((v) => {
          try {
            return parseMajorAmount(v, currency);
          } catch {
            throw new IntegrationValidationError("Invalid account balance amount");
          }
        }),
      };
    });
    if (new Set(balances.map((item) => item.account)).size !== balances.length)
      throw new IntegrationValidationError("Duplicate account balances");
    await this.events.updateStatus(event.tenantId, request.id, {
      status: "PROCESSED",
      processedAt: new Date().toISOString(),
      responseMetadata: { ...request.responseMetadata, balances },
    });
    return { status: "COMPLETED" };
  }

  async recoverActiveOrders(tenantId: string, connectionId: string) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    const adapter = this.dependencies.registry.resolve(connection, "RECOVER_ACTIVE_ORDERS");
    if (!adapter.recoverActiveOrders)
      throw new UnsupportedCapabilityError("Provider does not implement active-order recovery");
    const marketplace = await this.marketplaceContext(tenantId, connection);
    const credentials = await this.resolveCredentials(connection);
    const context: ProviderExecutionContext = {
      connection: {
        ...connection,
        configuration: {
          ...connection.configuration,
          externalStoreId: marketplace.externalStoreId,
        },
      },
      credentials,
      correlationId: crypto.randomUUID(),
    };
    const recovered = await adapter.recoverActiveOrders(marketplace.externalStoreId, context);
    if (!recovered.ok) throw resultToError(recovered);
    const results: Array<{
      externalOrderId: string;
      orderId?: string;
      duplicate: boolean;
      error?: string;
    }> = [];
    for (const candidate of recovered.value) {
      try {
        const result = await this.ingestRecoveredOrder(
          tenantId,
          connection,
          adapter,
          credentials,
          candidate,
        );
        results.push({ externalOrderId: candidate.externalOrderId, ...result });
      } catch (error) {
        const normalized = normalizeIntegrationError(error);
        results.push({
          externalOrderId: candidate.externalOrderId,
          duplicate: false,
          error: normalized.message,
        });
      }
    }
    return {
      found: recovered.value.length,
      imported: results.filter((result) => result.orderId && !result.duplicate).length,
      duplicates: results.filter((result) => result.duplicate).length,
      failed: results.filter((result) => result.error).length,
      results,
    };
  }

  async previewMenuSync(tenantId: string, connectionId: string) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    const adapter = this.dependencies.registry.resolve(connection);
    const context = await this.marketplaceContext(tenantId, connection);
    const menu = await buildMarketplaceMenu(context);
    const problem = adapter.menuProblem?.(menu);
    if (problem) throw new IntegrationValidationError(problem);
    const preview = await previewMarketplaceMenuSync(connection, menu, context.mappings);
    const [sent] = (await this.dependencies.repository.listOutbox(tenantId, connectionId))
      .filter((record) => record.eventType === "MENU_SYNC" && record.status !== "DEAD_LETTER")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return {
      menu,
      preview,
      changes: storeMenuChanges(
        menu,
        context.mappings,
        (sent?.payload as { menu?: typeof menu } | undefined)?.menu,
      ),
      unconfirmedPrices: unconfirmedDishes(menu, context.mappings).price.map(
        ({ item }) => item.internalId,
      ),
    };
  }

  async recoverMarketplaceDecision(
    tenantId: string,
    branchId: string,
    recordId: string,
    actorId: string,
  ) {
    const record = await this.dependencies.repository.getOutbox(tenantId, recordId);
    if (
      !record ||
      record.branchId !== branchId ||
      !["ORDER_ACCEPTED", "ORDER_REJECTED"].includes(record.eventType)
    )
      throw new IntegrationValidationError("Order decision not found in this branch");
    if (record.status === "PROCESSED") return record;
    const connection = this.requireTenantConnection(tenantId, record.connectionId);
    const adapter = this.dependencies.registry.resolve(connection);
    if (!adapter.getOrder || !adapter.normalizeIncomingOrder)
      throw new UnsupportedCapabilityError(
        "This provider cannot verify an uncertain order decision automatically",
      );
    const context: ProviderExecutionContext = {
      connection,
      credentials: await this.resolveCredentials(connection),
      correlationId: crypto.randomUUID(),
    };
    const fetched = await adapter.getOrder(record.resourceId, context);
    if (!fetched.ok) throw resultToError(fetched);
    const normalized = await adapter.normalizeIncomingOrder(fetched.value, connection, {
      ...context,
      tenantCurrency: this.dependencies.configuration.getTenant(tenantId).defaultCurrency,
    });
    if (!normalized.ok) throw resultToError(normalized);
    if (normalized.value.providerOrderId !== record.resourceId)
      throw new IntegrationValidationError("Provider returned another order");
    const status = normalized.value.providerStatus?.toUpperCase();
    const confirmed =
      record.eventType === "ORDER_ACCEPTED"
        ? status === "ACCEPTED"
        : DECLINED.includes(status ?? "");
    if (!confirmed)
      throw new IntegrationValidationError(
        "Provider has not confirmed this decision. No action was replayed.",
      );
    const key = `outbound-confirmation:${record.id}`;
    await this.dependencies.repository.claimIdempotency({
      id: crypto.randomUUID(),
      tenantId,
      connectionId: connection.id,
      key,
      eventId: record.id,
      status: "PROCESSING",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await this.dependencies.repository.completeIdempotency(tenantId, connection.id, key, {
      confirmedAt: new Date().toISOString(),
      verifiedBy: actorId,
      providerStatus: status,
    });
    await this.recordOutboundSuccess(record);
    const result = await this.dependencies.repository.updateOutbox(tenantId, record.id, {
      status: "PROCESSED",
      processedAt: new Date().toISOString(),
      lastError: undefined,
    });
    for (const letter of await this.dependencies.repository.listDeadLetters(
      tenantId,
      connection.id,
    )) {
      if (letter.sourceId === record.id && letter.status === "OPEN")
        await this.dependencies.repository.updateDeadLetter(tenantId, letter.id, {
          status: "RESOLVED",
          resolvedAt: new Date().toISOString(),
          resolvedBy: actorId,
          resolutionReason: "Provider read-back confirmed decision; no provider write replayed",
        });
    }
    return result;
  }

  async decideMarketplaceOrder(input: {
    tenantId: string;
    branchId: string;
    orderId: string;
    actorId: string;
    decision: "ACCEPT" | "REJECT";
    prepMinutes?: number;
    reason?: string;
  }) {
    const state = await this.dependencies.transactions.loadState(input.tenantId);
    const order = state.orders.find(
      (row) => row.id === input.orderId && row.branchId === input.branchId,
    );
    if (!order?.externalSource)
      throw new IntegrationValidationError("Marketplace order not found in this branch");
    const source = order.externalSource;
    const connection = this.requireTenantConnection(input.tenantId, source.connectionId);
    if (
      connection.branchId !== input.branchId ||
      ["DISABLED", "UNCONFIGURED", "CREDENTIALS_REQUIRED"].includes(connection.status)
    )
      throw new IntegrationValidationError("Marketplace connection is not enabled for this branch");
    const providerAdapter = this.dependencies.registry.resolve(connection);
    if (
      input.decision === "REJECT" &&
      !providerAdapter.definition.capabilities.includes("REJECT_ORDER")
    )
      throw new IntegrationValidationError(
        `${providerAdapter.definition.displayName} cannot be told about a rejection from Seramet. Reject it on the ${providerAdapter.definition.displayName} tablet, then confirm here.`,
      );
    this.dependencies.registry.resolve(
      connection,
      input.decision === "ACCEPT" ? "ACCEPT_ORDER" : "REJECT_ORDER",
    );
    const baseKey = `order-decision:${connection.id}:${source.externalOrderId}`;
    // An answer the app never confirmed can be given again, once the app says it is still waiting.
    let key = baseKey;
    let unconfirmed: IntegrationOutbox | undefined;
    for (let attempt = 2; ; attempt += 1) {
      const last = await this.dependencies.repository.getOutboxByKey(input.tenantId, key);
      if (last?.status !== "DEAD_LETTER") break;
      unconfirmed = last;
      key = `${baseKey}:${attempt}`;
    }
    if (unconfirmed) {
      const confirmed = await this.recheckDecision(input, connection, providerAdapter, unconfirmed);
      if (confirmed) return { created: false, record: confirmed };
    }
    const existing = await this.dependencies.repository.getIdempotency(
      input.tenantId,
      connection.id,
      key,
    );
    const existingInput = existing?.result as typeof input | undefined;
    if (existingInput && existingInput.decision !== input.decision)
      throw new IntegrationValidationError("Another decision already exists for this order");
    if (!existing) {
      if (order.status !== "HELD" || source.metadata["acceptanceConfirmedAt"])
        throw new IntegrationValidationError("Only unaccepted held orders can be reviewed");
      if (input.decision === "ACCEPT") {
        const config = parseMarketplaceConnectionConfig(connection.configuration);
        // The app's own ready time is always allowed, even past the restaurant's limit.
        const longest = Math.max(
          config.maximumPrepMinutes,
          // A minute more, for a time that was on the screen when it was accepted.
          minutesUntilReady(appReceiptOf(order)?.readyBy, Date.now() - 60_000) ?? 0,
        );
        if (
          !Number.isInteger(input.prepMinutes) ||
          input.prepMinutes! < 1 ||
          input.prepMinutes! > longest
        )
          throw new IntegrationValidationError(
            `Preparation time must be between 1 and ${longest} minutes`,
          );
        if (
          config.unmappedItemPolicy !== "USE_EXTERNAL_DESCRIPTION" &&
          order.lines.some(
            (line) => !line.productId || line.itemNote?.includes("[UNMAPPED MODIFIER]"),
          )
        )
          throw new IntegrationValidationError(
            "A dish on this order isn't on the menu Seramet sent to this store. Reject the order, then publish the menu to the store.",
          );
      } else if (!input.reason?.trim() || input.reason.length > 500) {
        throw new IntegrationValidationError(
          "A rejection reason of up to 500 characters is required",
        );
      }
    }
    const stamp = new Date().toISOString();
    const claimed = await this.dependencies.repository.claimIdempotency({
      id: crypto.randomUUID(),
      tenantId: input.tenantId,
      connectionId: connection.id,
      key,
      eventId: input.orderId,
      status: "PROCESSING",
      result: input,
      createdAt: stamp,
      updatedAt: stamp,
    });
    const decision = claimed.record.result as typeof input;
    if (!decision || decision.decision !== input.decision)
      throw new IntegrationValidationError("Another decision already exists for this order");
    // A repeated identical request repairs a crash between decision persistence and queue publication.
    return this.enqueueOutbound({
      tenantId: input.tenantId,
      branchId: input.branchId,
      connectionId: connection.id,
      eventType: decision.decision === "ACCEPT" ? "ORDER_ACCEPTED" : "ORDER_REJECTED",
      resourceType: "ORDER",
      resourceId: source.externalOrderId,
      payload: {
        orderId: order.id,
        actorId: decision.actorId,
        decisionKey: key,
        estimatedPrepMinutes: decision.prepMinutes,
        // The app's rider is booked for the scheduled ready time, not prep minutes from now.
        estimatedReadyAt:
          source.isScheduled && source.scheduledReadyAt
            ? source.scheduledReadyAt
            : new Date(
                new Date(claimed.record.createdAt).getTime() + (decision.prepMinutes ?? 0) * 60_000,
              ).toISOString(),
        reason: "OTHER",
        reasonDetail: decision.reason,
      },
      idempotencyKey: key,
    });
  }

  /**
   * What the app says about an order whose answer it never confirmed. Returns the record when
   * that answer did arrive, nothing when the order still waits for one, and throws otherwise.
   */
  private async recheckDecision(
    input: { tenantId: string; branchId: string; actorId: string },
    connection: IntegrationConnection,
    adapter: ProviderAdapter,
    record: IntegrationOutbox,
  ) {
    const app = adapter.definition.displayName;
    if (!adapter.getOrder || !adapter.normalizeIncomingOrder)
      throw new IntegrationValidationError(
        `Seramet can't ask ${app} what happened to this order. Answer it on the ${app} tablet.`,
      );
    const context: ProviderExecutionContext = {
      connection,
      credentials: await this.resolveCredentials(connection),
      correlationId: crypto.randomUUID(),
    };
    const fetched = await adapter.getOrder(record.resourceId, context);
    if (!fetched.ok)
      throw new IntegrationValidationError(
        `Couldn't reach ${app}. Try again, or answer on the ${app} tablet.`,
      );
    const order = await adapter.normalizeIncomingOrder(fetched.value, connection, {
      ...context,
      tenantCurrency: this.dependencies.configuration.getTenant(input.tenantId).defaultCurrency,
    });
    if (!order.ok) throw resultToError(order);
    const status = order.value.providerStatus?.toUpperCase() ?? "";
    if (["CREATED", "RECEIVED", "OFFERED", "PENDING"].includes(status)) return undefined;
    const arrived =
      record.eventType === "ORDER_ACCEPTED" ? status === "ACCEPTED" : DECLINED.includes(status);
    if (arrived)
      return this.recoverMarketplaceDecision(
        input.tenantId,
        input.branchId,
        record.id,
        input.actorId,
      );
    throw new IntegrationValidationError(
      DECLINED.includes(status)
        ? `${app} has already cancelled this order.`
        : `${app} says this order is ${status.toLowerCase() || "in an unknown state"}. Answer it on the ${app} tablet.`,
    );
  }

  /**
   * Some apps (Glovo) give restaurants no way to reject through their API. Staff reject on the
   * app's own tablet and confirm it here; Seramet then cancels the order without sending
   * anything, so nothing is cooked or booked as owed by the app.
   */
  async rejectInProviderApp(input: {
    tenantId: string;
    branchId: string;
    orderId: string;
    actorId: string;
    reason?: string;
    rejectedInProviderApp?: boolean;
  }) {
    const state = await this.dependencies.transactions.loadState(input.tenantId);
    const order = state.orders.find(
      (row) => row.id === input.orderId && row.branchId === input.branchId,
    );
    if (!order?.externalSource)
      throw new IntegrationValidationError("Marketplace order not found in this branch");
    const connection = this.requireTenantConnection(
      input.tenantId,
      order.externalSource.connectionId,
    );
    if (connection.branchId !== input.branchId)
      throw new IntegrationValidationError("Marketplace connection is not enabled for this branch");
    const definition = this.dependencies.registry.resolve(connection).definition;
    const providerName = definition.displayName;
    if (definition.capabilities.includes("REJECT_ORDER"))
      throw new IntegrationValidationError(
        `${providerName} can be told about rejections; reject it from Seramet instead`,
      );
    if (!input.reason?.trim() || input.reason.length > 500)
      throw new IntegrationValidationError(
        "A rejection reason of up to 500 characters is required",
      );
    if (input.rejectedInProviderApp !== true)
      throw new IntegrationValidationError(
        `${providerName} cannot be told about a rejection from Seramet. Reject it on the ${providerName} tablet first, then confirm here.`,
      );
    await commitOnLatest(
      this.dependencies.transactions,
      input.tenantId,
      (latest) => {
        const held = latest.orders.find((row) => row.id === order.id);
        if (held?.status !== "HELD" || held.externalSource?.metadata["acceptanceConfirmedAt"])
          throw new IntegrationValidationError("Only unaccepted held orders can be reviewed");
        const next = TransactionEngine.cancelOrder(latest, held.id, {
          user: input.actorId,
          reason: `Rejected on ${providerName}: ${input.reason!.trim()}`,
          affectedItems: held.lines.map((line) => line.id),
        });
        const saved = next.orders.find((row) => row.id === held.id);
        if (saved?.externalSource) {
          saved.externalSource.metadata["rejectedInProviderAppAt"] = new Date().toISOString();
          saved.externalSource.metadata["rejectedInProviderAppBy"] = input.actorId;
          delete saved.externalSource.metadata["pendingMarketplaceFinancials"];
        }
        return { state: next, value: undefined };
      },
      systemActor(input.tenantId, input.branchId, order.branch),
      `Rejected ${providerName} order ${order.externalSource.externalOrderId ?? order.id} on the app`,
    );
    return { localOnly: true as const, orderId: order.id };
  }

  async queueMenuSync(
    tenantId: string,
    connectionId: string,
    input: { confirmedMenuHash: string; allowDestructive?: boolean },
  ) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    this.assertConnectionEnabled(connection);
    const adapter = this.dependencies.registry.resolve(connection, "SYNC_MENU");
    if (!adapter.syncMenu)
      throw new UnsupportedCapabilityError("Provider does not implement menu synchronization");
    const config = parseMarketplaceConnectionConfig(connection.configuration);
    if (config.menuSyncMode === "PROVIDER_TO_SERAMET")
      throw new IntegrationValidationError("This connection is configured provider-to-Seramet");
    if (config.menuSyncMode === "BIDIRECTIONAL")
      throw new IntegrationValidationError(
        "Bidirectional synchronization is not enabled without provider conflict guarantees",
      );
    const { menu, preview } = await this.previewMenuSync(tenantId, connectionId);
    const existingMappings = await this.dependencies.repository.listMappings(
      tenantId,
      connectionId,
    );
    const exportedGroups = new Set(menu.modifierGroups.map((group) => group.internalId));
    const exportedModifiers = new Set(
      menu.modifierGroups.flatMap((group) =>
        group.modifiers.map((modifier) => modifier.internalId),
      ),
    );
    if (
      existingMappings.some(
        (mapping) =>
          mapping.status !== "DISABLED" &&
          ((mapping.resourceType === "MODIFIER_GROUP" && !exportedGroups.has(mapping.internalId)) ||
            (mapping.resourceType === "MODIFIER" && !exportedModifiers.has(mapping.internalId))),
      )
    )
      throw new IntegrationValidationError(
        "Menu publishing would remove mapped modifiers. Preserve those choices before publishing.",
      );
    if (preview.menuHash !== input.confirmedMenuHash)
      throw new IntegrationValidationError("Menu changed after preview; preview it again");
    if (preview.counts.conflicts)
      throw new IntegrationValidationError("Resolve menu conflicts before synchronizing");
    if (preview.destructive && !input.allowDestructive)
      throw new IntegrationValidationError("Removed items require explicit confirmation");
    const branchId = connection.branchId;
    if (!branchId) throw new MappingError("Connection has no branch assignment");
    // A second press while this menu is on its way changes nothing, but a menu the store had
    // before (a dish taken off and put back), or one that failed, has to go out again.
    const finished = (await this.dependencies.repository.listOutbox(tenantId, connectionId))
      .filter(
        (record) =>
          record.eventType === "MENU_SYNC" && ["PROCESSED", "DEAD_LETTER"].includes(record.status),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const queued = await this.enqueueOutbound({
      tenantId,
      branchId,
      connectionId,
      eventType: "MENU_SYNC",
      resourceType: "MENU",
      resourceId: menu.storeId,
      payload: { menu, preview },
      idempotencyKey: `menu:${connectionId}:${preview.menuHash}${finished[0] ? `:${finished.length}:${finished[0].id}` : ""}`,
      coalescingKey: `menu:${connectionId}`,
    });
    const stamp = new Date().toISOString();
    const currentMappings = await this.dependencies.repository.listMappings(tenantId, connectionId);
    for (const item of menu.items) {
      const existing = contextMapping(preview, item.internalId);
      const current = currentMappings.find(
        (mapping) => mapping.resourceType === "ITEM" && mapping.internalId === item.internalId,
      );
      const internalHash = await itemSyncHash(item);
      if (!current) {
        await this.dependencies.repository.upsertMapping({
          id: crypto.randomUUID(),
          tenantId,
          ...(connection.branchId ? { branchId: connection.branchId } : {}),
          connectionId,
          providerId: connection.providerId,
          resourceType: "ITEM",
          internalId: item.internalId,
          externalId: item.externalId ?? item.sku ?? item.internalId,
          status: "AUTO_MATCHED",
          syncStatus: "PENDING",
          lastInternalHash: internalHash,
          metadata: {
            displayName: item.name,
            pendingSnapshot: marketplaceItemSnapshot(item),
          },
          createdAt: stamp,
          updatedAt: stamp,
        });
        continue;
      }
      await this.dependencies.repository.replaceMapping(current, {
        ...current,
        syncStatus: existing?.operation === "CONFLICT" ? "CONFLICT" : "PENDING",
        lastInternalHash: internalHash,
        metadata: { ...current.metadata, pendingSnapshot: marketplaceItemSnapshot(item) },
        updatedAt: stamp,
      });
    }
    for (const category of menu.categories) {
      if (
        currentMappings.some(
          (mapping) =>
            mapping.resourceType === "CATEGORY" && mapping.internalId === category.internalId,
        )
      )
        continue;
      await this.dependencies.repository.upsertMapping({
        id: crypto.randomUUID(),
        tenantId,
        ...(connection.branchId ? { branchId: connection.branchId } : {}),
        connectionId,
        providerId: connection.providerId,
        resourceType: "CATEGORY",
        internalId: category.internalId,
        externalId: category.externalId ?? category.internalId,
        status: "AUTO_MATCHED",
        syncStatus: "PENDING",
        metadata: { displayName: category.name },
        createdAt: stamp,
        updatedAt: stamp,
      });
    }
    return { queued, preview };
  }

  // Persist the binding before the mapping CAS. The outbox and recovery sweep both
  // deduplicate on this version, even if the first response or queue publication is lost.
  private async overrideVersion(
    mapping: ExternalResourceMapping,
    key: string | undefined,
    previous: string | undefined,
    command: unknown,
  ) {
    if (key === undefined) return crypto.randomUUID();
    if (!validActionKey(key)) throw new IntegrationValidationError("Invalid action key");
    const fingerprint = await stableHash([
      mapping.id,
      mapping.branchId,
      mapping.externalId,
      command,
    ]);
    const stamp = new Date().toISOString();
    const { record } = await this.dependencies.repository.claimIdempotency({
      id: crypto.randomUUID(),
      tenantId: mapping.tenantId,
      connectionId: mapping.connectionId,
      key: "marketplace-override:" + key,
      eventId: crypto.randomUUID(),
      status: "COMPLETED",
      result: { fingerprint, previous },
      createdAt: stamp,
      updatedAt: stamp,
    });
    const binding = record.result as { fingerprint: string; previous?: string };
    if (binding.fingerprint !== fingerprint)
      throw new IntegrationValidationError("Action key was already used for a different update");
    if (previous !== record.eventId && previous !== binding.previous)
      throw new IntegrationValidationError(
        "Update was superseded; refresh before making a new change",
      );
    return record.eventId;
  }

  async queueManualAvailability(
    input: Parameters<IntegrationRuntime["queueAvailabilitySync"]>[0] & {
      connectionIds: string[];
      idempotencyKey: string;
    },
  ) {
    const outcomes: AvailabilityOutcome[] = [];
    const queued = [];
    for (const connectionId of new Set(input.connectionIds)) {
      try {
        const [result] = await this.queueAvailabilitySync({
          ...input,
          manual: true,
          connectionIds: [connectionId],
        });
        if (!result) throw new IntegrationValidationError("No eligible mapping");
        queued.push(result);
        outcomes.push({ connectionId, status: result.record.status });
      } catch (error) {
        // An unexpected failure may follow a committed override or durable outbox insert.
        // Do not report a rollback or return infrastructure errors to the operator.
        if (error instanceof IntegrationValidationError)
          outcomes.push({ connectionId, status: "REJECTED", message: error.message });
        else outcomes.push({ connectionId, status: "UNKNOWN" });
      }
    }
    return { queued, outcomes };
  }

  async queueAvailabilitySync(input: {
    tenantId: string;
    branchId: string;
    internalItemId: string;
    available: boolean;
    quantityAvailable?: number;
    manual?: boolean;
    idempotencyKey?: string;
    connectionIds?: string[];
    restoreAt?: string;
    actorId?: string;
    reason?: string;
    resourceType?: "ITEM" | "MODIFIER";
  }) {
    if (
      input.restoreAt &&
      (!Number.isFinite(Date.parse(input.restoreAt)) ||
        Date.parse(input.restoreAt) <= Date.now() ||
        Date.parse(input.restoreAt) > Date.now() + MAX_MARKETPLACE_DURATION_MINUTES * 60_000 ||
        input.available)
    )
      throw new IntegrationValidationError(
        "Choose a future restoration time for an unavailable item",
      );
    const eligible = this.marketplaceConnections(input.tenantId, input.branchId);
    if (input.connectionIds?.some((id) => !eligible.some((connection) => connection.id === id)))
      throw new IntegrationValidationError("Selected marketplace is not enabled for this branch");
    if (
      input.quantityAvailable !== undefined &&
      (!Number.isInteger(input.quantityAvailable) || input.quantityAvailable < 0)
    )
      throw new IntegrationValidationError("Available quantity must be a non-negative integer");
    const connections = eligible.filter((connection) => {
      const config = parseMarketplaceConnectionConfig(connection.configuration);
      return (
        (input.resourceType !== "MODIFIER" ||
          this.dependencies.registry
            .resolve(connection)
            .definition.capabilities.includes("SYNC_MODIFIERS")) &&
        config.availabilitySyncEnabled &&
        (input.manual || config.auto86Enabled) &&
        (!input.connectionIds || input.connectionIds.includes(connection.id)) &&
        this.dependencies.registry
          .resolve(connection)
          .definition.capabilities.includes("SYNC_AVAILABILITY")
      );
    });
    const results = [];
    for (const connection of connections) {
      const mapping = (
        await this.dependencies.repository.listMappings(input.tenantId, connection.id)
      ).find(
        (candidate) =>
          candidate.resourceType === (input.resourceType ?? "ITEM") &&
          candidate.internalId === input.internalItemId &&
          ["MAPPED", "AUTO_MATCHED"].includes(candidate.status),
      );
      if (!mapping) continue;
      const previous = mapping.metadata["availabilityOverride"] as { version?: string } | undefined;
      const version = input.manual
        ? await this.overrideVersion(mapping, input.idempotencyKey, previous?.version, {
            kind: "availability",
            actorId: input.actorId,
            branchId: input.branchId,
            resourceType: mapping.resourceType,
            internalItemId: input.internalItemId,
            available: input.available,
            quantityAvailable: input.quantityAvailable,
            reason: input.reason,
            restoreAt: input.restoreAt,
          })
        : crypto.randomUUID();
      if (input.manual && previous?.version !== version) {
        const saved = await this.dependencies.repository.replaceMapping(mapping, {
          ...mapping,
          syncStatus: "PENDING",
          updatedAt: new Date().toISOString(),
          metadata: {
            ...mapping.metadata,
            availabilityOverride: {
              version,
              available: input.available,
              restoreAt: input.restoreAt,
              actorId: input.actorId,
              reason: input.reason,
              changedAt: new Date().toISOString(),
            },
          },
        });
        if (!saved)
          throw new IntegrationValidationError(
            "Availability changed on another terminal. Refresh before retrying.",
          );
      } else if (!input.manual && previous) {
        continue;
      }
      results.push(
        await this.enqueueOutbound({
          tenantId: input.tenantId,
          branchId: input.branchId,
          connectionId: connection.id,
          eventType: "ITEM_AVAILABILITY",
          resourceType: input.resourceType ?? "ITEM",
          resourceId: mapping.externalId,
          payload: {
            externalItemId: mapping.externalId,
            internalItemId: input.internalItemId,
            available: input.available,
            ...(input.manual
              ? {
                  availabilityVersion: version,
                  actorId: input.actorId,
                  reason: input.reason,
                  restoreAt: input.restoreAt,
                }
              : {}),
            ...(input.quantityAvailable === undefined
              ? {}
              : { quantityAvailable: input.quantityAvailable }),
          },
          idempotencyKey: `availability:${connection.id}:${input.resourceType ?? "ITEM"}:${input.internalItemId}:${version}`,
          ...(!input.manual
            ? { coalescingKey: `availability:${connection.id}:${input.internalItemId}` }
            : {}),
        }),
      );
    }
    if (input.manual && !results.length)
      throw new IntegrationValidationError(
        "No enabled marketplace has an eligible mapping for this item",
      );
    return results;
  }

  /**
   * Sends availability only for dishes whose state the provider has not confirmed. It repeats
   * what the menu already says, so it never marks a dish as set by hand: a dish marked by hand
   * stops following stock.
   */
  async queueAvailabilityDifferences(tenantId: string, connectionId: string) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    this.assertConnectionEnabled(connection);
    this.assertMarketplaceProviderEnabled(connection);
    if (!parseMarketplaceConnectionConfig(connection.configuration).availabilitySyncEnabled)
      throw new IntegrationValidationError("Availability synchronization is disabled");
    this.dependencies.registry.resolve(connection, "SYNC_AVAILABILITY");
    const context = await this.marketplaceContext(tenantId, connection);
    const menu = await buildMarketplaceMenu(context);
    const { availability } = unconfirmedDishes(menu, context.mappings);
    for (const { item, mapping } of availability) {
      const override = mapping.metadata["availabilityOverride"] as { version?: string } | undefined;
      await this.enqueueOutbound({
        tenantId,
        branchId: context.branch.id,
        connectionId,
        eventType: "ITEM_AVAILABILITY",
        resourceType: "ITEM",
        resourceId: mapping.externalId,
        payload: {
          externalItemId: mapping.externalId,
          internalItemId: item.internalId,
          available: item.available,
          ...(override?.version ? { availabilityVersion: override.version } : {}),
          ...(item.quantityAvailable === undefined
            ? {}
            : { quantityAvailable: item.quantityAvailable }),
        },
        idempotencyKey: `availability:${connectionId}:ITEM:${item.internalId}:${crypto.randomUUID()}`,
        coalescingKey: `availability:${connectionId}:${item.internalId}`,
      });
    }
    return { queued: availability.length, total: menu.items.length };
  }

  /**
   * A dish change as it should be queued now, or nothing while it must wait. One that failed for
   * a passing reason is sent again later, a few per store at a time; a refused one is not.
   */
  private async dishChangeToSend(
    mapping: ExternalResourceMapping,
    kind: DishResendKind,
    version: string,
    at: Date,
    resent: Map<string, number>,
  ) {
    const state = dishResendState(mapping, kind, version, at.getTime());
    if (state === "ON_ITS_WAY")
      return { mapping, suffix: dishResendSuffix(mapping, kind, version) };
    const count = resent.get(mapping.connectionId) ?? 0;
    if (state === "WAIT" || count >= RESENDS_PER_STORE_PER_RUN) return undefined;
    // Staff may have switched this kind of update off while the resend was waiting.
    const config = parseMarketplaceConnectionConfig(
      this.requireTenantConnection(mapping.tenantId, mapping.connectionId).configuration,
    );
    if (!(kind === "price" ? config.priceSyncEnabled : config.availabilitySyncEnabled))
      return undefined;
    const next = startDishResend(mapping, kind, version, at);
    if (!(await this.dependencies.repository.replaceMapping(mapping, next))) return undefined;
    resent.set(mapping.connectionId, count + 1);
    return { mapping: next, suffix: dishResendSuffix(next, kind, version) };
  }

  /** What the restaurant itself says about a dish now: its own switch, and its stock. */
  private async dishAvailableNow(
    tenantId: string,
    mapping: ExternalResourceMapping,
    contexts: Map<string, ReturnType<IntegrationRuntime["marketplaceContext"]>>,
  ) {
    const connection = this.requireTenantConnection(tenantId, mapping.connectionId);
    const loading = contexts.get(connection.id) ?? this.marketplaceContext(tenantId, connection);
    contexts.set(connection.id, loading);
    const context = await loading;
    const product = context.catalog.find((item) => item.id === mapping.internalId);
    if (mapping.resourceType === "MODIFIER") return { available: true };
    if (!product) return undefined;
    const stock = TransactionEngine.getProductAvailability(
      context.state,
      context.branch.name,
      product.id,
    );
    return {
      available:
        product.branchAvailability?.[context.branch.name] !== false &&
        !product.out &&
        stock.available,
      ...(stock.portions === undefined
        ? {}
        : { quantityAvailable: Math.max(0, Math.floor(stock.portions)) }),
    };
  }

  async recoverMarketplaceAvailability(tenantId: string, at = new Date()) {
    const mappings = await this.dependencies.repository.listMappings(tenantId);
    const recovered: string[] = [];
    const resent = new Map<string, number>();
    const contexts = new Map<string, ReturnType<IntegrationRuntime["marketplaceContext"]>>();
    for (let mapping of mappings) {
      if (
        !["ITEM", "MODIFIER"].includes(mapping.resourceType) ||
        !["MAPPED", "AUTO_MATCHED"].includes(mapping.status) ||
        !mapping.branchId
      )
        continue;
      let override = mapping.metadata["availabilityOverride"] as
        { version: string; available: boolean; restoreAt?: string } | undefined;
      const followsStock = !override?.version;
      // A dish that follows stock is only looked at again when its last update failed.
      if (followsStock && dishResendState(mapping, "availability", "", at.getTime()) !== "DUE")
        continue;
      const connection = this.requireTenantConnection(tenantId, mapping.connectionId);
      if (
        !this.marketplaceConnections(tenantId, mapping.branchId).some(
          (item) => item.id === connection.id,
        )
      )
        continue;
      if (!override?.version) {
        const config = parseMarketplaceConnectionConfig(connection.configuration);
        if (!config.availabilitySyncEnabled || !config.auto86Enabled) continue;
        const now = await this.dishAvailableNow(tenantId, mapping, contexts);
        if (!now) continue;
        if ((resent.get(connection.id) ?? 0) >= RESENDS_PER_STORE_PER_RUN) continue;
        await this.enqueueOutbound({
          tenantId,
          branchId: mapping.branchId,
          connectionId: connection.id,
          eventType: "ITEM_AVAILABILITY",
          resourceType: mapping.resourceType,
          resourceId: mapping.externalId,
          payload: {
            externalItemId: mapping.externalId,
            internalItemId: mapping.internalId,
            ...now,
          },
          idempotencyKey: `availability:${connection.id}:${mapping.resourceType}:${mapping.internalId}:${crypto.randomUUID()}`,
          coalescingKey: `availability:${connection.id}:${mapping.internalId}`,
        });
        // Marked after queueing: a stop in between sends it once more instead of never.
        await this.dishChangeToSend(mapping, "availability", "", at, resent);
        recovered.push(mapping.internalId);
        continue;
      }
      if (override.restoreAt && Date.parse(override.restoreAt) <= at.getTime()) {
        const now = await this.dishAvailableNow(tenantId, mapping, contexts);
        if (!now) continue;
        override = { version: crypto.randomUUID(), available: now.available };
        const next = {
          ...mapping,
          syncStatus: "PENDING" as const,
          updatedAt: at.toISOString(),
          metadata: {
            ...mapping.metadata,
            availabilityOverride: {
              ...override,
              actorId: "system:scheduled-restoration",
              changedAt: at.toISOString(),
            },
          },
        };
        if (!(await this.dependencies.repository.replaceMapping(mapping, next))) continue;
        mapping = next;
      }
      const lastAvailability = (mapping.metadata["lastAvailabilitySync"] ??
        mapping.metadata["lastIncrementalSync"]) as { availabilityVersion?: string } | undefined;
      if (lastAvailability?.availabilityVersion === override.version) continue;
      const sending = await this.dishChangeToSend(
        mapping,
        "availability",
        override.version,
        at,
        resent,
      );
      if (!sending) continue;
      await this.enqueueOutbound({
        tenantId,
        branchId: mapping.branchId,
        connectionId: connection.id,
        eventType: "ITEM_AVAILABILITY",
        resourceType: mapping.resourceType,
        resourceId: mapping.externalId,
        payload: {
          externalItemId: mapping.externalId,
          internalItemId: mapping.internalId,
          available: override.available,
          availabilityVersion: override.version,
        },
        idempotencyKey: `availability:${connection.id}:${mapping.resourceType}:${mapping.internalId}:${override.version}${sending.suffix}`,
      });
      recovered.push(mapping.internalId);
    }
    return { recovered };
  }

  async queuePriceSync(input: {
    tenantId: string;
    connectionId: string;
    internalItemId: string;
    price: number;
    currency: string;
    actorId?: string;
  }) {
    const connection = this.requireTenantConnection(input.tenantId, input.connectionId);
    this.assertConnectionEnabled(connection);
    const config = parseMarketplaceConnectionConfig(connection.configuration);
    if (!config.priceSyncEnabled)
      throw new IntegrationValidationError("Price synchronization is disabled");
    this.dependencies.registry.resolve(connection, "SYNC_PRICES");
    const tenantCurrency = this.dependencies.configuration.getTenant(
      input.tenantId,
    ).defaultCurrency;
    if (!Number.isFinite(input.price) || input.price < 0 || input.currency !== tenantCurrency)
      throw new IntegrationValidationError(
        "Price must be non-negative and use the business currency",
      );
    parseMajorAmount(input.price, input.currency);
    const mapping = (
      await this.dependencies.repository.listMappings(input.tenantId, input.connectionId)
    ).find(
      (row) =>
        row.resourceType === "ITEM" &&
        row.internalId === input.internalItemId &&
        ["MAPPED", "AUTO_MATCHED"].includes(row.status),
    );
    const externalItemId = mapping?.externalId;
    if (!externalItemId) throw new MappingError("Item is not mapped for this provider");
    const version = crypto.randomUUID();
    if (
      !(await this.dependencies.repository.replaceMapping(mapping!, {
        ...mapping!,
        syncStatus: "PENDING",
        updatedAt: new Date().toISOString(),
        metadata: {
          ...mapping!.metadata,
          priceOverride: {
            version,
            price: input.price,
            currency: input.currency,
            actorId: input.actorId,
            changedAt: new Date().toISOString(),
          },
        },
      }))
    )
      throw new IntegrationValidationError(
        "Price changed on another terminal; refresh before retrying",
      );
    return this.enqueueOutbound({
      tenantId: input.tenantId,
      ...(connection.branchId ? { branchId: connection.branchId } : {}),
      connectionId: input.connectionId,
      eventType: "ITEM_PRICE",
      resourceType: "ITEM",
      resourceId: externalItemId,
      payload: {
        externalItemId,
        internalItemId: input.internalItemId,
        price: input.price,
        currency: input.currency,
        priceVersion: version,
      },
      idempotencyKey: `price:${input.connectionId}:${input.internalItemId}:${version}`,
    });
  }

  async queueReadyTime(input: {
    tenantId: string;
    branchId: string;
    orderId: string;
    readyAt: string;
    actorId: string;
  }) {
    const state = await this.dependencies.transactions.loadState(input.tenantId);
    const order = state.orders.find(
      (row) => row.id === input.orderId && row.branchId === input.branchId,
    );
    if (
      !order?.externalSource?.metadata["acceptanceConfirmedAt"] ||
      order.externalSource.pickedUpAt ||
      order.externalSource.completedAt ||
      ["CANCELLED", "READY"].includes(order.status)
    )
      throw new IntegrationValidationError(
        "Only accepted orders still being prepared can change preparation time",
      );
    const connection = this.requireTenantConnection(
      input.tenantId,
      order.externalSource.connectionId,
    );
    this.dependencies.registry.resolve(connection, "UPDATE_READY_TIME");
    this.assertConnectionEnabled(connection);
    const readyAt = Date.parse(input.readyAt);
    const max =
      parseMarketplaceConnectionConfig(connection.configuration).maximumPrepMinutes * 60_000;
    if (!Number.isFinite(readyAt) || readyAt <= Date.now() || readyAt > Date.now() + max)
      throw new IntegrationValidationError(
        "Choose a future ready time within the preparation limit",
      );
    const mapping = await this.dependencies.repository.getMapping(
      input.tenantId,
      connection.id,
      "ORDER",
      order.externalSource.externalOrderId,
    );
    if (!mapping) throw new MappingError("Order mapping is missing");
    const version = crypto.randomUUID();
    if (
      !(await this.dependencies.repository.replaceMapping(mapping, {
        ...mapping,
        metadata: {
          ...mapping.metadata,
          readyTimeOverride: {
            version,
            readyAt: new Date(readyAt).toISOString(),
            actorId: input.actorId,
          },
        },
      }))
    )
      throw new IntegrationValidationError("Preparation time changed on another terminal; refresh");
    return this.enqueueOutbound({
      tenantId: input.tenantId,
      branchId: input.branchId,
      connectionId: connection.id,
      eventType: "ORDER_READY_TIME",
      resourceType: "ORDER",
      resourceId: order.externalSource.externalOrderId,
      payload: {
        readyAt: new Date(readyAt).toISOString(),
        actorId: input.actorId,
        readyVersion: version,
      },
      idempotencyKey: `ready-time:${connection.id}:${mapping.internalId}:${version}`,
    });
  }

  async queueStoreStatus(
    tenantId: string,
    connectionId: string,
    status: MarketplaceStoreStatus,
    options: {
      startsAt?: string;
      resumeAt?: string;
      actorId?: string;
      expectedVersion?: string;
      idempotencyKey?: string;
    } = {},
  ) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    this.assertConnectionEnabled(connection);
    const config = parseMarketplaceConnectionConfig(connection.configuration);
    if (!config.storeStatusSyncEnabled)
      throw new IntegrationValidationError("Store status synchronization is disabled");
    this.assertMarketplaceProviderEnabled(connection);
    this.dependencies.registry.resolve(connection, "UPDATE_STORE_STATUS");
    const context = await this.marketplaceContext(tenantId, connection);
    const startsAt = options.startsAt ? Date.parse(options.startsAt) : Date.now();
    if (
      !Number.isFinite(startsAt) ||
      startsAt > Date.now() + MAX_MARKETPLACE_DURATION_MINUTES * 60_000 ||
      (options.startsAt && (status === "OPEN" || startsAt <= Date.now()))
    )
      throw new IntegrationValidationError("Choose a future start time for a scheduled pause");
    if (
      options.resumeAt &&
      (status === "OPEN" ||
        !Number.isFinite(Date.parse(options.resumeAt)) ||
        Date.parse(options.resumeAt) > startsAt + MAX_MARKETPLACE_DURATION_MINUTES * 60_000 ||
        Date.parse(options.resumeAt) <= startsAt)
    )
      throw new IntegrationValidationError("Choose a future reopening time for a paused store");
    const mapping = (await this.dependencies.repository.listMappings(tenantId, connectionId)).find(
      (row) =>
        row.resourceType === "STORE" &&
        row.externalId === context.externalStoreId &&
        row.branchId === context.branch.id,
    );
    if (!mapping) throw new MappingError("Store mapping is required");
    const previous = mapping.metadata["storeOverride"] as { version?: string } | undefined;
    if (options.expectedVersion && options.expectedVersion !== previous?.version)
      throw new IntegrationValidationError("Store settings changed; refresh before retrying");
    const version = await this.overrideVersion(mapping, options.idempotencyKey, previous?.version, {
      kind: "store",
      status,
      actorId: options.actorId,
      startsAt: options.startsAt,
      resumeAt: options.resumeAt,
    });
    const changedAt = new Date().toISOString();
    // The menu lock lives on the same row, so a save can miss while dishes are being updated.
    // It is repeated as long as nobody else has changed the store itself.
    let saved = previous?.version === version;
    for (let tries = 0, latest = mapping; !saved && tries < 8; tries += 1) {
      saved = await this.dependencies.repository.replaceMapping(latest, {
        ...latest,
        syncStatus: "PENDING",
        updatedAt: changedAt,
        metadata: {
          ...latest.metadata,
          storeOverride: {
            version,
            status,
            startsAt: options.startsAt,
            resumeAt: options.resumeAt,
            actorId: options.actorId,
            changedAt,
          },
        },
      });
      if (saved) break;
      const current = (
        await this.dependencies.repository.listMappings(tenantId, connectionId)
      ).find((row) => row.id === mapping.id);
      const store = current?.metadata["storeOverride"] as { version?: string } | undefined;
      if (!current || store?.version !== previous?.version) break;
      latest = current;
    }
    if (!saved)
      throw new IntegrationValidationError("Store settings changed; refresh before retrying");
    return this.enqueueOutbound({
      tenantId,
      branchId: context.branch.id,
      connectionId,
      eventType: "STORE_STATUS",
      resourceType: "STORE",
      resourceId: context.externalStoreId,
      payload: {
        status,
        storeVersion: version,
        startsAt: options.startsAt,
        resumeAt: options.resumeAt,
      },
      ...(options.startsAt ? { nextAttemptAt: options.startsAt } : {}),
      idempotencyKey: `store:${connectionId}:${version}`,
    });
  }

  /**
   * Busy mode: asks the app to add preparation time for a while, keeping the store online.
   * It is sent at once so staff see the app's answer; the app ends it by itself when the time is
   * up, and `delay: null` ends it early.
   */
  async setMarketplaceStoreBusy(
    tenantId: string,
    connectionId: string,
    delay: StorePrepDelay | null,
    actorId: string,
    actionKey: string,
    at = new Date(),
  ) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    this.assertConnectionEnabled(connection);
    this.assertMarketplaceProviderEnabled(connection);
    const adapter = this.dependencies.registry.resolve(connection, "UPDATE_STORE_STATUS");
    if (!adapter.setStorePrepDelay)
      throw new UnsupportedCapabilityError(
        `${adapter.definition.displayName} busy mode is not available from Seramet`,
      );
    if (!validActionKey(actionKey))
      throw new IntegrationValidationError("A valid busy mode action key is required");
    if (
      delay &&
      (!Number.isInteger(delay.extraMinutes) ||
        delay.extraMinutes < 1 ||
        delay.extraMinutes > BUSY_MODE_MAX_EXTRA_MINUTES ||
        !Number.isInteger(delay.durationMinutes) ||
        delay.durationMinutes < 1 ||
        delay.durationMinutes > BUSY_MODE_MAX_DURATION_MINUTES)
    )
      throw new IntegrationValidationError(
        `Choose up to ${BUSY_MODE_MAX_EXTRA_MINUTES} extra minutes for up to ${BUSY_MODE_MAX_DURATION_MINUTES} minutes`,
      );
    const findMapping = async () =>
      (await this.dependencies.repository.listMappings(tenantId, connectionId)).find(
        (row) =>
          row.resourceType === "STORE" &&
          row.status === "MAPPED" &&
          (!connection.branchId || row.branchId === connection.branchId),
      );
    const stamp = at.toISOString();
    const credentials = await this.resolveCredentials(connection);
    // Claim the store before calling the app, so a retried press is answered from the record
    // and two terminals cannot send busy mode changes to the app at the same time.
    let claimed: ExternalResourceMapping | undefined;
    for (let tries = 0; tries < 8 && !claimed; tries += 1) {
      const current = await findMapping();
      if (!current) throw new MappingError("Store mapping is required");
      const done = current.metadata["busyModeKeys"];
      if (Array.isArray(done) && done.includes(actionKey))
        return { busyMode: (current.metadata["busyMode"] as BusyModeRecord | undefined) ?? null };
      const pending = current.metadata["busyModeRequest"] as BusyModeRequest | undefined;
      if (pending && at.getTime() - Date.parse(pending.at) < BUSY_MODE_REQUEST_HOLD_MS)
        throw new IntegrationError(
          pending.key === actionKey
            ? "This busy mode change is still being sent. Check again in a moment."
            : "Another busy mode change is being sent. Try again in a moment.",
          "CONFLICT",
          true,
          409,
        );
      const next = {
        ...current,
        metadata: { ...current.metadata, busyModeRequest: { key: actionKey, at: stamp } },
        updatedAt: stamp,
      };
      if (await this.dependencies.repository.replaceMapping(current, next)) claimed = next;
    }
    if (!claimed) throw new IntegrationError("The store record is busy", "CONFLICT", true, 409);
    const sent = await adapter
      .setStorePrepDelay(claimed.externalId, delay, {
        connection: {
          ...connection,
          configuration: { ...connection.configuration, externalStoreId: claimed.externalId },
        },
        credentials,
        correlationId: crypto.randomUUID(),
      })
      .catch((error: unknown) => ({ error }));
    const busyMode: BusyModeRecord | undefined =
      "ok" in sent && sent.ok && delay
        ? {
            extraMinutes: delay.extraMinutes,
            until: new Date(at.getTime() + delay.durationMinutes * 60_000).toISOString(),
            actorId,
            setAt: stamp,
          }
        : undefined;
    const succeeded = "ok" in sent && sent.ok;
    // Release the claim; on success also record the new state, even if the row moved meanwhile.
    for (let tries = 0; tries < 8; tries += 1) {
      const latest = await findMapping();
      if (!latest) break;
      const request = latest.metadata["busyModeRequest"] as BusyModeRequest | undefined;
      if (request?.key !== actionKey) break;
      const { busyModeRequest: _claim, busyMode: previous, ...rest } = latest.metadata;
      const done = Array.isArray(latest.metadata["busyModeKeys"])
        ? (latest.metadata["busyModeKeys"] as string[])
        : [];
      const metadata = succeeded
        ? {
            ...rest,
            ...(busyMode ? { busyMode } : {}),
            busyModeKeys: [actionKey, ...done].slice(0, BUSY_MODE_KEYS_KEPT),
            lastBusyModeChange: { on: Boolean(delay), actorId, at: stamp },
          }
        : { ...rest, ...(previous ? { busyMode: previous } : {}) };
      if (
        await this.dependencies.repository.replaceMapping(latest, {
          ...latest,
          metadata,
          updatedAt: stamp,
        })
      )
        break;
    }
    if ("error" in sent) throw sent.error;
    if (!sent.ok) throw resultToError(sent);
    return { busyMode: busyMode ?? null };
  }

  async recoverMarketplaceStores(tenantId: string, at = new Date()) {
    for (const mapping of await this.dependencies.repository.listMappings(tenantId)) {
      if (mapping.resourceType !== "STORE" || mapping.status !== "MAPPED") continue;
      const desired = mapping.metadata["storeOverride"] as
        | { version: string; status: MarketplaceStoreStatus; startsAt?: string; resumeAt?: string }
        | undefined;
      if (!desired?.version) continue;
      const connection = this.requireTenantConnection(tenantId, mapping.connectionId);
      if (["DISABLED", "UNCONFIGURED", "CREDENTIALS_REQUIRED"].includes(connection.status))
        continue;
      if (desired.resumeAt && Date.parse(desired.resumeAt) <= at.getTime()) {
        await this.queueStoreStatus(tenantId, mapping.connectionId, "OPEN", {
          actorId: "system:scheduled-reopening",
          expectedVersion: desired.version,
        });
      } else if (mapping.syncStatus === "PENDING") {
        await this.enqueueOutbound({
          tenantId,
          branchId: mapping.branchId,
          connectionId: mapping.connectionId,
          eventType: "STORE_STATUS",
          resourceType: "STORE",
          resourceId: mapping.externalId,
          payload: {
            status: desired.status,
            storeVersion: desired.version,
            startsAt: desired.startsAt,
            resumeAt: desired.resumeAt,
          },
          ...(desired.startsAt ? { nextAttemptAt: desired.startsAt } : {}),
          idempotencyKey: `store:${mapping.connectionId}:${desired.version}`,
        });
      }
    }
  }

  /**
   * Runs every few minutes for each linked marketplace store. It imports orders the app is
   * holding whose notice never reached Seramet, before the app cancels them for want of an
   * answer, and reads the app's own status for the store. A store that fails is recorded on its
   * mapping and never stops the others.
   */
  async sweepMarketplaceStores(tenantId: string, at = new Date()) {
    const results: Array<{
      connectionId: string;
      externalStoreId: string;
      imported: number;
      online?: boolean;
      errors: string[];
      /** Reading or importing orders failed for a passing reason, so the sweep runs again soon. */
      retryOrders: boolean;
    }> = [];
    for (const mapping of await this.dependencies.repository.listMappings(tenantId)) {
      if (mapping.resourceType !== "STORE" || mapping.status !== "MAPPED") continue;
      const connection = this.dependencies.configuration
        .listConnections(tenantId)
        .find((row) => row.id === mapping.connectionId);
      if (
        !connection ||
        ["DISABLED", "UNCONFIGURED", "CREDENTIALS_REQUIRED"].includes(connection.status) ||
        (connection.branchId && mapping.branchId && connection.branchId !== mapping.branchId)
      )
        continue;
      const adapter = this.dependencies.registry.resolve(connection);
      const canRecover =
        adapter.definition.capabilities.includes("RECOVER_ACTIVE_ORDERS") &&
        Boolean(adapter.recoverActiveOrders);
      const canRead =
        adapter.definition.capabilities.includes("READ_STORE_STATUS") &&
        Boolean(adapter.getStoreAvailability);
      if (!canRecover && !canRead) continue;
      const result: (typeof results)[number] = {
        connectionId: connection.id,
        externalStoreId: mapping.externalId,
        imported: 0,
        errors: [],
        retryOrders: false,
      };
      results.push(result);
      let credentials: Record<string, string>;
      try {
        credentials = await this.resolveCredentials(connection);
      } catch (error) {
        result.errors.push(normalizeIntegrationError(error).message);
        continue;
      }
      const context = storeExecutionContext(connection, mapping.externalId, credentials);
      if (canRecover) {
        const found = await adapter.recoverActiveOrders!(mapping.externalId, context);
        if (!found.ok) {
          result.errors.push(found.message);
          if (found.retryable) result.retryOrders = true;
        } else
          for (const candidate of found.value) {
            const placedAt = candidate.placedAt ? Date.parse(candidate.placedAt) : Number.NaN;
            // A new order's own notice is usually moments away: it gets the first chance.
            if (placedAt > at.getTime() - MARKETPLACE_SWEEP_GRACE_MS) continue;
            try {
              const ingested = await this.ingestRecoveredOrder(
                tenantId,
                connection,
                adapter,
                credentials,
                candidate,
              );
              if (ingested.orderId && !ingested.duplicate) result.imported += 1;
            } catch (error) {
              const failure = normalizeIntegrationError(error);
              result.errors.push(failure.message);
              if (failure.retryable) result.retryOrders = true;
            }
          }
      }
      if (canRead) {
        const read = await this.refreshStoreAvailability(tenantId, mapping, adapter, context, at);
        if (read.ok) result.online = read.value.online;
        else result.errors.push(read.message);
      }
    }
    return results;
  }

  /** Reads the app's own status for a store and keeps it on the store mapping for staff. */
  private async refreshStoreAvailability(
    tenantId: string,
    mapping: ExternalResourceMapping,
    adapter: ProviderAdapter,
    context: ProviderExecutionContext,
    at = new Date(),
  ): Promise<ProviderOperationResult<ProviderStoreAvailability>> {
    const read = await adapter.getStoreAvailability!(mapping.externalId, context);
    const current =
      (await this.dependencies.repository.listMappings(tenantId, mapping.connectionId)).find(
        (row) => row.id === mapping.id,
      ) ?? mapping;
    const checkedAt = at.toISOString();
    const previous = current.metadata["providerStoreStatus"] as
      (ProviderStoreAvailability & { since?: string; checkedAt?: string }) | undefined;
    const providerStoreStatus = read.ok
      ? {
          ...read.value,
          checkedAt,
          // When the app last changed it, as far as Seramet has seen.
          since:
            previous?.online === read.value.online && previous.since ? previous.since : checkedAt,
        }
      : { ...previous, lastCheckError: read.message, lastCheckFailedAt: checkedAt };
    // Another writer may have changed the mapping meanwhile; the next check writes again.
    await this.dependencies.repository.replaceMapping(current, {
      ...current,
      metadata: { ...current.metadata, providerStoreStatus },
      updatedAt: checkedAt,
    });
    return read;
  }

  /** The app says a store's status changed: read what it is now. */
  private async processStoreStatusNotice(
    event: IntegrationEvent,
    parsed: ParsedProviderEvent,
    connection: IntegrationConnection,
    adapter: ProviderAdapter,
    credentials: Record<string, string>,
  ) {
    const storeId = parsed.externalStoreId ?? parsed.externalResourceId;
    const mapping = (
      await this.dependencies.repository.listMappings(event.tenantId, connection.id)
    ).find(
      (row) =>
        row.resourceType === "STORE" &&
        row.status === "MAPPED" &&
        row.externalId.toLowerCase() === storeId?.toLowerCase(),
    );
    if (!mapping || !adapter.getStoreAvailability)
      return { ignored: true, reason: mapping ? "status not readable" : "store not mapped" };
    const read = await this.refreshStoreAvailability(
      event.tenantId,
      mapping,
      adapter,
      storeExecutionContext(connection, mapping.externalId, credentials),
    );
    // A failed read is kept on the mapping, and the next sweep reads it again.
    return read.ok
      ? { online: read.value.online, reason: read.value.reasonCode }
      : { readFailed: read.message };
  }

  async recoverMarketplaceEdits(tenantId: string, at = new Date()) {
    const resent = new Map<string, number>();
    for (const mapping of await this.dependencies.repository.listMappings(tenantId)) {
      if (!mapping.branchId || !["MAPPED", "AUTO_MATCHED"].includes(mapping.status)) continue;
      const connection = this.requireTenantConnection(tenantId, mapping.connectionId);
      if (["DISABLED", "UNCONFIGURED", "CREDENTIALS_REQUIRED"].includes(connection.status))
        continue;
      const price = mapping.metadata["priceOverride"] as
        { version: string; price: number; currency: string } | undefined;
      const ready = mapping.metadata["readyTimeOverride"] as
        { version: string; readyAt: string; actorId: string } | undefined;
      if (
        mapping.resourceType === "ITEM" &&
        price &&
        mapping.metadata["confirmedPriceVersion"] !== price.version
      ) {
        const sending = await this.dishChangeToSend(mapping, "price", price.version, at, resent);
        if (!sending) continue;
        await this.enqueueOutbound({
          tenantId,
          branchId: mapping.branchId,
          connectionId: mapping.connectionId,
          eventType: "ITEM_PRICE",
          resourceType: "ITEM",
          resourceId: mapping.externalId,
          payload: {
            externalItemId: mapping.externalId,
            internalItemId: mapping.internalId,
            price: price.price,
            currency: price.currency,
            priceVersion: price.version,
          },
          idempotencyKey: `price:${mapping.connectionId}:${mapping.internalId}:${price.version}${sending.suffix}`,
        });
      }
      if (
        mapping.resourceType === "ORDER" &&
        ready &&
        mapping.metadata["confirmedReadyVersion"] !== ready.version
      ) {
        await this.enqueueOutbound({
          tenantId,
          branchId: mapping.branchId,
          connectionId: mapping.connectionId,
          eventType: "ORDER_READY_TIME",
          resourceType: "ORDER",
          resourceId: mapping.externalId,
          payload: { readyAt: ready.readyAt, actorId: ready.actorId, readyVersion: ready.version },
          idempotencyKey: `ready-time:${mapping.connectionId}:${mapping.internalId}:${ready.version}`,
        });
      }
    }
  }

  async processOutboxRecord(tenantId: string, recordId: string) {
    const record = await this.dependencies.repository.getOutbox(tenantId, recordId);
    if (!record) throw new IntegrationValidationError("Outbox record was not found");
    const connection = this.requireTenantConnection(tenantId, record.connectionId);
    if (record.status === "PROCESSED") return record;
    this.assertConnectionEnabled(connection);
    if (
      isOrderFollowUp(record) &&
      cancelledByApp(
        await this.dependencies.repository.getMapping(
          tenantId,
          connection.id,
          "ORDER",
          record.resourceId,
        ),
      )
    )
      // The app cancelled the order itself, so it would refuse this as a bad request.
      return this.dependencies.repository.updateOutbox(tenantId, record.id, {
        status: "PROCESSED",
        processedAt: new Date().toISOString(),
        lastError: undefined,
        nextAttemptAt: undefined,
      });
    if (record.eventType === "ITEM_AVAILABILITY" || record.eventType === "STORE_STATUS")
      this.assertMarketplaceProviderEnabled(connection);
    const scheduledStart = (record.payload as { startsAt?: string }).startsAt;
    if (
      record.eventType === "STORE_STATUS" &&
      scheduledStart &&
      Date.parse(scheduledStart) > Date.now()
    )
      return record;
    const adapter = this.dependencies.registry.resolve(connection);
    const [credentials, mappings] = await Promise.all([
      this.resolveCredentials(connection),
      this.dependencies.repository.listMappings(tenantId, connection.id),
    ]);
    const storeMapping = mappings.find(
      (mapping) =>
        mapping.resourceType === "STORE" &&
        mapping.status === "MAPPED" &&
        (!record.branchId || mapping.branchId === record.branchId),
    );
    const executionConnection = storeMapping
      ? {
          ...connection,
          configuration: {
            ...connection.configuration,
            externalStoreId: storeMapping.externalId,
          },
        }
      : connection;
    const context: ProviderExecutionContext = {
      connection: executionConnection,
      credentials,
      correlationId: record.correlationId,
    };
    const decisionOperation =
      ["ORDER_ACCEPTED", "ORDER_REJECTED"].includes(record.eventType) &&
      Boolean((record.payload as Record<string, unknown>)?.["decisionKey"]);
    const executionKey = `outbound-confirmation:${record.id}`;
    let alreadyConfirmed = false;
    let attempted = false;
    if (decisionOperation) {
      const claim = await this.dependencies.repository.claimIdempotency({
        id: crypto.randomUUID(),
        tenantId,
        connectionId: connection.id,
        key: executionKey,
        eventId: record.id,
        status: "PROCESSING",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      alreadyConfirmed = claim.record.status === "COMPLETED";
      if (!claim.claimed && !alreadyConfirmed) {
        if (record.status === "DEAD_LETTER") return record;
        // Whoever was sending it stopped part-way. The app may have heard it, so it is not sent
        // again by itself: staff answer again, and the app is first asked what it knows.
        if (Date.now() - Date.parse(claim.record.createdAt) > ABANDONED_ANSWER_MS)
          return this.dependencies.repository.updateOutbox(tenantId, record.id, {
            status: "DEAD_LETTER",
            lastError: "The app's confirmation never arrived",
            nextAttemptAt: undefined,
          });
        return { ...record, status: "PROCESSING" as const };
      }
    }
    // Serialize menu and item writes for one store across workers, not just one browser.
    const catalogWrite = [
      "MENU_SYNC",
      "ITEM_AVAILABILITY",
      "ITEM_PRICE",
      "STORE_STATUS",
      "ORDER_READY_TIME",
    ].includes(record.eventType);
    const leaseToken = crypto.randomUUID();
    const urgent = (URGENT_OUTBOX_EVENTS as readonly string[]).includes(record.eventType);
    let pausedUntil: string | undefined;
    if (catalogWrite) {
      if (!storeMapping)
        throw new MappingError("Store mapping is required before catalog synchronization");
      // The provider asked this store to slow down: every dish update waits, not just one.
      const paused = storeMapping.metadata["dishUpdatesPausedUntil"] as string | undefined;
      if (isDishUpdate(record.eventType) && paused && Date.parse(paused) > Date.now())
        return this.dependencies.repository.updateOutbox(tenantId, record.id, {
          status: "RETRY_PENDING",
          nextAttemptAt: paused,
        });
      const lease = storeMapping.metadata["catalogWriteLease"] as { expiresAt: string } | undefined;
      const acquired =
        (!lease || Date.parse(lease.expiresAt) <= Date.now()) &&
        (await this.dependencies.repository.replaceMapping(storeMapping, {
          ...storeMapping,
          metadata: {
            ...storeMapping.metadata,
            catalogWriteLease: {
              token: leaseToken,
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            },
          },
        }));
      if (!acquired)
        return this.dependencies.repository.updateOutbox(tenantId, record.id, {
          status: "RETRY_PENDING",
          // Opening a store or changing a ready time does not queue behind a long menu update.
          nextAttemptAt: new Date(Date.now() + (urgent ? 3_000 : 30_000)).toISOString(),
        });
    }
    try {
      const dispatch = async () => {
        if (catalogWrite && storeMapping) {
          const current = (
            await this.dependencies.repository.listMappings(tenantId, connection.id)
          ).find((mapping) => mapping.id === storeMapping.id);
          const lease = current?.metadata["catalogWriteLease"] as { token?: string } | undefined;
          if (
            !current ||
            lease?.token !== leaseToken ||
            !(await this.dependencies.repository.replaceMapping(current, {
              ...current,
              metadata: {
                ...current.metadata,
                catalogWriteLease: {
                  token: leaseToken,
                  expiresAt: new Date(Date.now() + 300_000).toISOString(),
                },
              },
            }))
          )
            throw new IntegrationValidationError(
              "Catalog synchronization ownership changed. Refresh before retrying.",
            );
        }
        if (record.eventType === "STORE_STATUS") {
          const current = (
            await this.dependencies.repository.listMappings(tenantId, connection.id)
          ).find((row) => row.resourceType === "STORE" && row.externalId === record.resourceId);
          const desired = current?.metadata["storeOverride"] as { version?: string } | undefined;
          if (desired?.version !== (record.payload as { storeVersion?: string }).storeVersion)
            return { superseded: true };
        }
        if (record.eventType === "ORDER_READY_TIME") {
          const mapping = await this.dependencies.repository.getMapping(
            tenantId,
            connection.id,
            "ORDER",
            record.resourceId,
          );
          if (
            (mapping?.metadata["readyTimeOverride"] as { version?: string } | undefined)
              ?.version !== (record.payload as { readyVersion?: string }).readyVersion
          )
            return { superseded: true };
          const state = await this.dependencies.transactions.loadState(tenantId);
          const order = state.orders.find(
            (row) =>
              row.externalSource?.connectionId === connection.id &&
              row.externalSource.externalOrderId === record.resourceId,
          );
          if (
            !order ||
            ["CANCELLED", "READY"].includes(order.status) ||
            order.externalSource?.pickedUpAt ||
            order.externalSource?.completedAt
          )
            return { superseded: true };
        }
        if (record.eventType === "ITEM_AVAILABILITY") {
          const payload = record.payload as { availabilityVersion?: string };
          const mapping = (
            await this.dependencies.repository.listMappings(tenantId, connection.id)
          ).find(
            (item) =>
              item.resourceType === record.resourceType && item.externalId === record.resourceId,
          );
          const desired = mapping?.metadata["availabilityOverride"] as
            { version?: string } | undefined;
          if (
            (desired?.version || payload.availabilityVersion) &&
            desired?.version !== payload.availabilityVersion
          )
            return { superseded: true };
        }
        if (record.eventType === "ITEM_PRICE") {
          const mapping = (
            await this.dependencies.repository.listMappings(tenantId, connection.id)
          ).find((row) => row.resourceType === "ITEM" && row.externalId === record.resourceId);
          if (
            (mapping?.metadata["priceOverride"] as { version?: string } | undefined)?.version !==
            (record.payload as { priceVersion?: string }).priceVersion
          )
            return { superseded: true };
        }
        if (record.eventType === "MENU_SYNC") {
          const menu = (
            record.payload as {
              menu: import("@/integrations/marketplace/types").NormalizedMarketplaceMenu;
            }
          ).menu;
          const mappings = await this.dependencies.repository.listMappings(tenantId, connection.id);
          for (const item of menu.items) {
            const price = mappings.find(
              (row) => row.resourceType === "ITEM" && row.internalId === item.internalId,
            )?.metadata["priceOverride"] as { price?: number } | undefined;
            if (price && price.price !== item.price)
              throw new IntegrationValidationError(
                "Price changed after preview; review the menu again",
              );
            const override = mappings.find(
              (mapping) =>
                mapping.resourceType === "ITEM" && mapping.internalId === item.internalId,
            )?.metadata["availabilityOverride"] as { available: boolean } | undefined;
            if (override && override.available !== item.available)
              throw new IntegrationValidationError(
                "Availability changed after menu preview. Review the menu again before publishing.",
              );
          }
        }
        if (record.eventType === "ORDER_ACCEPTED" && !alreadyConfirmed) {
          const orderId = (record.payload as { orderId?: unknown }).orderId;
          const state =
            typeof orderId === "string"
              ? await loadStateRecords(this.dependencies.transactions, tenantId, [
                  { collection: "orders", id: orderId },
                ])
              : await this.dependencies.transactions.loadState(tenantId);
          const order = state.orders.find(
            (row) =>
              row.externalSource?.connectionId === connection.id &&
              row.externalSource.externalOrderId === record.resourceId,
          );
          if (order?.status === "CANCELLED")
            throw new IntegrationValidationError(
              "Order was cancelled before acceptance; do not replay acceptance",
            );
        }
        const circuitOpenFor = await this.dependencies.health.assertCircuitClosed(
          tenantId,
          connection.id,
        );
        if (circuitOpenFor) throw new CircuitOpenError(circuitOpenFor);
        if (decisionOperation && attempted && !alreadyConfirmed)
          throw new IntegrationValidationError(
            "Provider decision outcome is uncertain. Verify it with the provider before recovery.",
          );
        attempted = true;
        const result = alreadyConfirmed
          ? { ok: true as const, value: null }
          : await this.dispatchOutbound(
              adapter,
              context,
              record.eventType,
              record.resourceId,
              record.payload,
            ).catch((error: unknown) => {
              const spaced = catalogWrite ? undefined : spacedRateLimit(error);
              if (!spaced) throw error;
              // A refused request was never carried out, so a decision may safely be sent again.
              attempted = false;
              throw spaced;
            });
        if (decisionOperation && !alreadyConfirmed) {
          await this.dependencies.repository.completeIdempotency(
            tenantId,
            connection.id,
            executionKey,
            { confirmedAt: new Date().toISOString() },
          );
          alreadyConfirmed = true;
        }
        await this.recordOutboundSuccess(record);
        return result;
      };
      const processed = await this.dependencies.outbox.process(
        record,
        dispatch,
        catalogWrite
          ? (error) => {
              const until = slowDownUntil(record, error);
              if (until && isDishUpdate(record.eventType)) pausedUntil = until;
              return until;
            }
          : undefined,
      );
      if (
        processed?.status === "DEAD_LETTER" &&
        ["MENU_SYNC", "ITEM_AVAILABILITY", "ITEM_PRICE", "STORE_STATUS"].includes(record.eventType)
      ) {
        await this.recordOutboundFailure(
          record,
          processed.lastError ?? "Provider synchronization failed",
          processed.lastErrorTemporary === true,
        );
      }
      return processed;
    } finally {
      if (catalogWrite && storeMapping) {
        const current = (
          await this.dependencies.repository.listMappings(tenantId, connection.id)
        ).find((mapping) => mapping.id === storeMapping.id);
        if (
          (current?.metadata["catalogWriteLease"] as { token?: string } | undefined)?.token ===
          leaseToken
        ) {
          const metadata = { ...current!.metadata };
          delete metadata["catalogWriteLease"];
          if (pausedUntil) metadata["dishUpdatesPausedUntil"] = pausedUntil;
          await this.dependencies.repository.replaceMapping(current!, { ...current!, metadata });
        }
      }
    }
  }

  async processDueOutbox(tenantId: string, limit = 100) {
    const now = Date.now();
    const due = (await this.dependencies.repository.listOutbox(tenantId))
      .filter(
        (record) =>
          ["PENDING", "RETRY_PENDING"].includes(record.status) &&
          (!record.nextAttemptAt || new Date(record.nextAttemptAt).getTime() <= now),
      )
      .slice(0, Math.max(1, Math.min(500, limit)));
    const results = [];
    for (const record of due) {
      results.push(await this.processOutboxRecord(tenantId, record.id));
    }
    return { processed: results.length, records: results };
  }

  async replayEvent(tenantId: string, eventId: string, actorId: string) {
    const original = await this.events.get(tenantId, eventId);
    if (!original) throw new IntegrationValidationError("Integration event was not found");
    const connection = this.requireTenantConnection(tenantId, original.connectionId);
    const adapter = this.dependencies.registry.resolve(connection);
    const replayId = crypto.randomUUID();
    const now = new Date().toISOString();
    const replayEvent: IntegrationEvent = {
      ...original,
      id: replayId,
      correlationId: crypto.randomUUID(),
      status: "QUEUED",
      attemptCount: 0,
      receivedAt: now,
      createdAt: now,
      processedAt: undefined,
      lastError: undefined,
      responseMetadata: { replayOf: original.id, actorId },
    };
    await this.events.append(replayEvent);
    let resultStatus: IntegrationEvent["status"] = "IGNORED";
    const existingMapping = original.externalResourceId
      ? await this.mappings.resolveExternal(
          tenantId,
          connection.id,
          original.eventType.startsWith("ORDER") ? "ORDER" : "PAYMENT",
          original.externalResourceId,
        )
      : null;
    // An update or cancellation applies to an order that is already imported, so it always runs.
    const alreadyApplied =
      existingMapping && !["ORDER_UPDATED", "ORDER_CANCELLED"].includes(original.eventType);
    if (!alreadyApplied) {
      // Order webhooks usually only name the order, so a replay fetches it again.
      const parsed: ParsedProviderEvent = managedInboundEvent(connection, original.eventType)
        ? await storedInboundEvent(
            original,
            adapter,
            connection,
            await this.resolveCredentials(connection),
          )
        : {
            eventType: original.eventType as ParsedProviderEvent["eventType"],
            ...(original.providerEventId ? { providerEventId: original.providerEventId } : {}),
            ...(original.externalResourceId
              ? { externalResourceId: original.externalResourceId }
              : {}),
            payload: original.payload,
          };
      try {
        await this.processEvent(
          replayEvent,
          parsed,
          connection,
          adapter,
          await this.resolveCredentials(connection),
        );
        resultStatus = "PROCESSED";
        await this.resolveDeadLettersFor(
          tenantId,
          connection.id,
          original.id,
          actorId,
          `Replayed successfully as event ${replayId}`,
        );
      } catch (error) {
        resultStatus = normalizeIntegrationError(error).retryable ? "RETRY_PENDING" : "FAILED";
        await this.events.updateStatus(tenantId, replayId, {
          status: resultStatus,
          lastError: normalizeIntegrationError(error).message,
        });
      }
    } else {
      await this.events.updateStatus(tenantId, replayId, {
        status: "IGNORED",
        processedAt: now,
        responseMetadata: { replayOf: original.id, reason: "Resource was already processed" },
      });
      await this.resolveDeadLettersFor(
        tenantId,
        connection.id,
        original.id,
        actorId,
        "The order was already imported",
      );
    }
    const replay: IntegrationReplay = {
      id: crypto.randomUUID(),
      tenantId,
      originalEventId: original.id,
      replayEventId: replayId,
      actorId,
      createdAt: now,
      resultStatus,
    };
    await this.events.recordReplay(replay);
    return replay;
  }

  async diagnostics(tenantId: string) {
    const [events, mappings, outbox, deadLetters, health] = await Promise.all([
      this.dependencies.repository.listEvents(tenantId),
      this.dependencies.repository.listMappings(tenantId),
      this.dependencies.repository.listOutbox(tenantId),
      this.dependencies.repository.listDeadLetters(tenantId),
      this.dependencies.repository.listHealth(tenantId),
    ]);
    return { events, mappings, outbox, deadLetters, health };
  }

  /** What the header notifications need: counts and unhealthy connections only. */
  async alertSummary(tenantId: string) {
    const [counts, health] = await Promise.all([
      this.dependencies.repository.alertCounts(tenantId),
      this.dependencies.repository.listHealth(tenantId),
    ]);
    const unhealthy = health.filter((record) => record.status !== "HEALTHY");
    return {
      deadLetters: counts.openDeadLetters,
      mappingIssues: counts.mappingRequired,
      unhealthy: unhealthy.length,
      unhealthyMessage: unhealthy[0]?.message ?? null,
    };
  }

  async testConnection(tenantId: string, connectionId: string) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    const providerHealth = await this.dependencies.health.calculate(
      connection,
      this.dependencies.registry.resolve(connection),
    );
    const validation = await this.validateConnection(tenantId, connectionId);
    const health = validation.valid
      ? providerHealth
      : {
          ...providerHealth,
          status: "CONFIG_REQUIRED" as const,
          message: validation.issues.join("; "),
          mappingIssueCount: Math.max(providerHealth.mappingIssueCount, validation.issues.length),
          metadata: { ...providerHealth.metadata, validationIssues: validation.issues },
        };
    if (!validation.valid) await this.dependencies.repository.upsertHealth(health);
    const nextStatus =
      health.status === "HEALTHY"
        ? connection.environment === "SANDBOX"
          ? ("SANDBOX" as const)
          : ("ACTIVE" as const)
        : health.status === "AUTH_ERROR"
          ? ("AUTH_ERROR" as const)
          : health.status === "CONFIG_REQUIRED"
            ? health.credentialValid
              ? ("CONFIGURED" as const)
              : ("CREDENTIALS_REQUIRED" as const)
            : health.status === "OFFLINE"
              ? ("ERROR" as const)
              : ("DEGRADED" as const);
    this.dependencies.configuration.upsertConnection(tenantId, {
      ...connection,
      status: connection.status === "DISABLED" ? "DISABLED" : nextStatus,
      statusMessage: health.message,
      consecutiveFailures: health.consecutiveFailures,
      lastHealthCheckAt: health.checkedAt,
      ...(health.lastSuccessfulRequestAt
        ? { lastSuccessfulRequestAt: health.lastSuccessfulRequestAt }
        : {}),
      ...(health.lastFailedRequestAt ? { lastFailedRequestAt: health.lastFailedRequestAt } : {}),
      updatedAt: new Date().toISOString(),
    });
    return health;
  }

  async validateConnection(tenantId: string, connectionId: string) {
    const connection = this.requireTenantConnection(tenantId, connectionId);
    const adapter = this.dependencies.registry.resolve(connection);
    const issues: string[] = [];
    if (!connection.secretReference) issues.push("Secure credential reference is required");
    else if (!(await this.dependencies.credentials.hasSecret(connection.secretReference)))
      issues.push("Referenced server credentials were not found");
    if (!connection.branchId) issues.push("A branch must be assigned to the connection");
    else if (!this.dependencies.configuration.getBranch(tenantId, connection.branchId))
      issues.push("The assigned branch does not exist");
    if (adapter.definition.capabilities.includes("RECEIVE_ORDERS")) {
      const channelId = String(
        connection.configuration["orderChannelId"] ?? connection.configuration["channelId"] ?? "",
      );
      const channel = this.dependencies.configuration
        .listOrderChannels(tenantId)
        .find(
          (item) =>
            item.enabled &&
            (item.id === channelId || item.deliveryProviderConnectionId === connection.id),
        );
      if (!channel) issues.push("An active order channel must be assigned");
      const mappings = await this.dependencies.repository.listMappings(tenantId, connection.id);
      const storeMapping = mappings.find(
        (mapping) =>
          mapping.resourceType === "STORE" &&
          mapping.status === "MAPPED" &&
          mapping.branchId === connection.branchId,
      );
      if (!storeMapping) issues.push("A mapped provider store is required for the assigned branch");
    }
    return { valid: issues.length === 0, issues };
  }

  async upsertMapping(
    tenantId: string,
    input: Omit<
      import("@/integrations/runtime/models").ExternalResourceMapping,
      "id" | "tenantId" | "providerId" | "createdAt" | "updatedAt"
    > & { id?: string },
  ) {
    const connection = this.requireTenantConnection(tenantId, input.connectionId);
    const now = new Date().toISOString();
    const mapping = {
      ...input,
      id: input.id ?? crypto.randomUUID(),
      tenantId,
      providerId: connection.providerId,
      createdAt: now,
      updatedAt: now,
    };
    await this.mappings.upsert(mapping);
    return mapping;
  }

  unmap(tenantId: string, mappingId: string) {
    return this.mappings.unmap(tenantId, mappingId);
  }

  resolveDeadLetter(
    tenantId: string,
    id: string,
    actorId: string,
    status: "RESOLVED" | "IGNORED",
    reason: string,
  ) {
    return this.dependencies.repository.updateDeadLetter(tenantId, id, {
      status,
      resolvedAt: new Date().toISOString(),
      resolvedBy: actorId,
      resolutionReason: reason,
    });
  }

  planTransactionDomainEvents(
    previous: TransactionState,
    next: TransactionState,
  ): TransactionDomainPlan {
    const plan: TransactionDomainPlan = { orderEvents: [], availability: [] };
    const tenantId = next.tenantId ?? previous.tenantId;
    if (!tenantId) return plan;
    const beforeById = new Map(previous.orders.map((order) => [order.id, order]));
    for (const order of next.orders) {
      const before = beforeById.get(order.id);
      const source = order.externalSource;
      if (!source || !order.branchId) continue;
      const event = {
        orderId: order.id,
        branchId: order.branchId,
        connectionId: source.connectionId,
        externalOrderId: source.externalOrderId,
        changedAt: order.updatedAt,
      };
      if (order.status === "CANCELLED" && before?.status !== "CANCELLED") {
        plan.orderEvents.push({ ...event, kind: "CANCELLED" });
      } else if (
        order.status !== "CANCELLED" &&
        order.status !== "REFUNDED" &&
        ((order.status === "READY" && before?.status !== "READY") ||
          (source.readyAt !== undefined && !before?.externalSource?.readyAt))
      ) {
        plan.orderEvents.push({ ...event, kind: "READY" });
      }
    }
    const recipeProductIds = [...new Set(next.recipes.map((recipe) => recipe.productId))];
    for (const branch of this.dependencies.configuration.listBranches(tenantId)) {
      for (const productId of recipeProductIds) {
        const before = TransactionEngine.getProductAvailability(previous, branch.name, productId);
        const after = TransactionEngine.getProductAvailability(next, branch.name, productId);
        if (before.available !== after.available || before.portions !== after.portions)
          plan.availability.push({ branchId: branch.id, productId });
      }
    }
    return plan;
  }

  async dispatchTransactionDomainEvents(
    tenantId: string,
    plan: TransactionDomainPlan,
    state: TransactionState,
  ) {
    let readyQueued = 0;
    let availabilityQueued = 0;
    let cancellationsQueued = 0;
    for (const event of plan.orderEvents) {
      const order = state.orders.find(
        (candidate) => candidate.id === event.orderId && candidate.branchId === event.branchId,
      );
      const source = order?.externalSource;
      if (
        !order ||
        !source ||
        source.connectionId !== event.connectionId ||
        source.externalOrderId !== event.externalOrderId
      )
        continue;
      // A delayed/retried ready job must not overwrite a later cancellation.
      if (event.kind === "READY" && (order.status === "CANCELLED" || order.status === "REFUNDED"))
        continue;
      if (event.kind === "CANCELLED" && order.status !== "CANCELLED") continue;
      // An app order typed in by hand belongs to a channel, not to a connected app: there is
      // nobody to tell, and failing here would also lose the stock changes below.
      const connection = this.dependencies.configuration
        .listConnections(tenantId)
        .find((item) => item.id === source.connectionId);
      if (!connection) continue;
      const adapter = this.dependencies.registry.resolve(connection);
      if (event.kind === "READY" && adapter.definition.capabilities.includes("MARK_ORDER_READY")) {
        const orderMapping = await this.mappings.resolveExternal(
          tenantId,
          source.connectionId,
          "ORDER",
          source.externalOrderId,
        );
        await this.enqueueOutbound({
          tenantId,
          branchId: event.branchId,
          connectionId: source.connectionId,
          eventType: "ORDER_READY",
          resourceType: "ORDER",
          resourceId: source.externalOrderId,
          payload: {
            readyAt: source.readyAt ?? event.changedAt,
            items: Array.isArray(orderMapping?.metadata["externalItems"])
              ? orderMapping.metadata["externalItems"]
              : [],
          },
          idempotencyKey: `ready:${source.connectionId}:${source.externalOrderId}`,
        });
        readyQueued += 1;
      }
      if (event.kind === "CANCELLED" && adapter.definition.capabilities.includes("CANCEL_ORDER")) {
        await this.enqueueOutbound({
          tenantId,
          branchId: event.branchId,
          connectionId: source.connectionId,
          eventType: "ORDER_CANCELLED",
          resourceType: "ORDER",
          resourceId: source.externalOrderId,
          payload: { reason: order.cancellation?.reason ?? "Restaurant cancellation" },
          idempotencyKey: `cancel:${source.connectionId}:${source.externalOrderId}:${event.changedAt}`,
        });
        cancellationsQueued += 1;
      }
    }
    const branches = this.dependencies.configuration.listBranches(tenantId);
    for (const item of plan.availability) {
      const branch = branches.find((candidate) => candidate.id === item.branchId);
      if (!branch) continue;
      // Recalculate availability at delivery time rather than publishing a stale stock quantity.
      const after = TransactionEngine.getProductAvailability(state, branch.name, item.productId);
      const queued = await this.queueAvailabilitySync({
        tenantId,
        branchId: branch.id,
        internalItemId: item.productId,
        available: after.available,
        ...(after.portions === undefined
          ? {}
          : { quantityAvailable: Math.max(0, Math.floor(after.portions)) }),
      });
      availabilityQueued += queued.length;
    }
    return { readyQueued, availabilityQueued, cancellationsQueued };
  }

  async captureTransactionDomainEvents(previous: TransactionState, next: TransactionState) {
    const tenantId = next.tenantId ?? previous.tenantId;
    if (!tenantId) return { readyQueued: 0, availabilityQueued: 0, cancellationsQueued: 0 };
    return this.dispatchTransactionDomainEvents(
      tenantId,
      this.planTransactionDomainEvents(previous, next),
      next,
    );
  }

  /** Ready and kitchen times for a scheduled app order; pickup and dine-in need no rider trip. */
  private orderSchedule(
    order: NormalizedExternalOrder,
    channel: OrderChannelDefinition | undefined,
    prepMinutes: number,
    config: ReturnType<typeof parseMarketplaceConnectionConfig>,
  ) {
    return scheduledOrderTimes({
      ...(order.scheduledFor ? { scheduledFor: order.scheduledFor } : {}),
      ...(order.scheduledReadyAt ? { scheduledReadyAt: order.scheduledReadyAt } : {}),
      pickup:
        order.orderType === "PICKUP" ||
        order.orderType === "DINE_IN" ||
        order.delivery.type === "PICKUP" ||
        order.delivery.type === "NONE",
      travelMinutes: deliverySettings(channel)?.scheduledTravelMinutes ?? 15,
      prepMinutes,
      bufferMinutes: config.scheduledOrderBufferMinutes,
    });
  }

  async releaseDueScheduledOrders(tenantId: string, at = new Date()) {
    // Saved against the revision it was loaded at, so an order a till saves meanwhile is never
    // overwritten: on a clash it reloads and tries again.
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.releaseDueScheduledOrdersOnce(tenantId, at);
      } catch (error) {
        if (!isRevisionConflict(error) || attempt >= 8) throw error;
      }
    }
  }

  private async releaseDueScheduledOrdersOnce(tenantId: string, at: Date) {
    const transactions = this.dependencies.transactions;
    const loaded = transactions.loadStateWithRevision
      ? await transactions.loadStateWithRevision(tenantId)
      : { state: await transactions.loadState(tenantId), revision: undefined };
    const state = loaded.state;
    let next = state;
    const released: string[] = [];
    for (const order of state.orders) {
      if (
        order.status !== "HELD" ||
        !order.externalSource?.metadata["acceptanceConfirmedAt"] ||
        !order.externalSource?.scheduledReleaseAt ||
        new Date(order.externalSource.scheduledReleaseAt).getTime() > at.getTime()
      )
        continue;
      // Into the till's cart at prep time; staff send it to the kitchen from there.
      next = TransactionEngine.releaseHeldOrder(next, order.id, "Scheduled Order Release");
      released.push(order.id);
    }
    if (released.length) {
      const first = next.orders.find((order) => released.includes(order.id));
      await this.dependencies.transactions.saveState(
        next,
        systemActor(
          tenantId,
          first?.branchId ?? this.dependencies.configuration.listBranches(tenantId)[0]!.id,
          first?.branch ?? "Scheduled Orders",
        ),
        `Released ${released.length} scheduled marketplace order(s)`,
        loaded.revision === undefined ? undefined : { expectedRevision: loaded.revision },
      );
    }
    return { released };
  }

  private assertMarketplaceProviderEnabled(connection: IntegrationConnection) {
    if (
      !this.dependencies.configuration
        .listProviders()
        .some(
          (provider) =>
            provider.id === connection.providerId &&
            provider.category === "DELIVERY" &&
            provider.enabled,
        ) ||
      !this.dependencies.registry.resolve(connection).definition.enabled
    )
      throw new IntegrationValidationError("Marketplace provider is disabled");
  }

  private marketplaceConnections(tenantId: string, branchId: string) {
    const registeredProviders = new Set(
      this.dependencies.registry
        .list()
        .filter((adapter) => adapter.definition.enabled)
        .map((adapter) => adapter.definition.id),
    );
    return this.dependencies.configuration
      .listConnections(tenantId, branchId)
      .filter((connection) => {
        const provider = this.dependencies.configuration
          .listProviders()
          .find((candidate) => candidate.id === connection.providerId);
        return (
          provider?.category === "DELIVERY" &&
          provider.enabled &&
          registeredProviders.has(connection.providerId) &&
          connection.branchId === branchId &&
          !["DISABLED", "UNCONFIGURED", "CREDENTIALS_REQUIRED"].includes(connection.status)
        );
      });
  }

  private async marketplaceContext(tenantId: string, connection: IntegrationConnection) {
    if (!connection.branchId) throw new MappingError("Connection has no branch assignment");
    const mappings = await this.dependencies.repository.listMappings(tenantId, connection.id);
    const store = mappings.find(
      (mapping) =>
        mapping.resourceType === "STORE" &&
        mapping.branchId === connection.branchId &&
        mapping.status === "MAPPED",
    );
    if (!store) throw new MappingError("Link this store to the delivery app in Settings first");
    return {
      tenant: this.dependencies.configuration.getTenant(tenantId),
      branch: this.dependencies.configuration.getBranch(tenantId, connection.branchId),
      connection,
      state: await this.dependencies.transactions.loadState(tenantId),
      mappings,
      externalStoreId: store.externalId,
      // A store sells only the items chosen for it (one branch can run several storefronts).
      catalog: storeMenuCatalog(
        await this.dependencies.catalog(tenantId, connection.branchId),
        connection.configuration,
      ),
      facts: await this.dependencies.storeFacts(tenantId, connection.branchId),
      channel: this.dependencies.configuration
        .listOrderChannels(tenantId)
        .find(
          (item) =>
            item.id === connection.configuration["orderChannelId"] ||
            item.id === connection.configuration["channelId"] ||
            item.deliveryProviderConnectionId === connection.id,
        ),
    };
  }

  private resolveConnection(envelope: WebhookEnvelope) {
    const definition = this.dependencies.configuration
      .listProviders()
      .find((provider) => provider.code.toLowerCase() === envelope.providerCode.toLowerCase());
    if (!definition) throw new IntegrationValidationError("Unknown provider");
    const connection = this.requireTenantConnection(envelope.tenantId, envelope.connectionId);
    if (connection.providerId !== definition.id)
      throw new IntegrationValidationError("Provider and connection do not match");
    if (connection.status === "DISABLED")
      throw new IntegrationValidationError("Provider connection is disabled");
    if (connection.status === "CREDENTIALS_REQUIRED" || connection.status === "UNCONFIGURED")
      throw new IntegrationValidationError("Provider connection is not configured");
    return {
      connection,
      adapter: this.dependencies.registry.resolve(connection, "WEBHOOK_CONFIRMATION"),
    };
  }

  private requireTenantConnection(tenantId: string, connectionId: string) {
    const connection = this.dependencies.configuration
      .listConnections(tenantId)
      .find((item) => item.id === connectionId);
    if (!connection) throw new IntegrationValidationError("Unknown integration connection");
    return connection;
  }

  private async resolveCredentials(connection: IntegrationConnection) {
    if (!connection.secretReference)
      throw new IntegrationValidationError("Provider secret reference is required");
    return this.dependencies.credentials.getSecret(connection.secretReference);
  }

  private assertConnectionEnabled(connection: IntegrationConnection) {
    if (["DISABLED", "UNCONFIGURED", "CREDENTIALS_REQUIRED"].includes(connection.status))
      throw new IntegrationValidationError("Marketplace connection is disabled or not configured");
  }

  /**
   * The marketplace confirmed or withdrew Seramet as the store's integration (Uber's
   * store.provisioned / store.deprovisioned). Withdrawal retires the store mapping so the branch
   * shows as unlinked instead of silently waiting for orders that will no longer come.
   */
  private async processStoreLifecycle(
    event: IntegrationEvent,
    parsed: ParsedProviderEvent,
    connection: IntegrationConnection,
  ) {
    const storeId = parsed.externalStoreId ?? parsed.externalResourceId;
    const mapping = (
      await this.dependencies.repository.listMappings(event.tenantId, connection.id)
    ).find(
      (row) =>
        row.resourceType === "STORE" && row.externalId.toLowerCase() === storeId?.toLowerCase(),
    );
    if (!mapping) return { ignored: true, reason: "store not mapped" };
    const connected = parsed.eventType === "STORE_CONNECTED";
    const at = parsed.occurredAt ?? new Date().toISOString();
    await this.dependencies.repository.upsertMapping({
      ...mapping,
      ...(connected ? {} : { status: "DISABLED" as const }),
      metadata: {
        ...mapping.metadata,
        providerLink: { state: connected ? "PROVISIONED" : "DEPROVISIONED", at, eventId: event.id },
      },
      updatedAt: new Date().toISOString(),
    });
    return { store: connected ? "PROVISIONED" : "DEPROVISIONED", mappingId: mapping.id };
  }

  private async processEvent(
    event: IntegrationEvent,
    parsed: ParsedProviderEvent,
    connection: IntegrationConnection,
    adapter: ProviderAdapter,
    credentials: Record<string, string>,
  ) {
    await this.events.updateStatus(event.tenantId, event.id, {
      status: "PROCESSING",
      attemptCount: event.attemptCount + 1,
    });
    const startedAt = Date.now();
    let result: unknown = { ignored: true };
    if (parsed.eventType === "ORDER_CREATED") {
      result = await this.processIncomingOrder(event, parsed, connection, adapter, credentials);
    } else if (parsed.eventType === "ORDER_UPDATED") {
      result = await this.processIncomingOrderUpdate(
        event,
        parsed,
        connection,
        adapter,
        credentials,
      );
    } else if (parsed.eventType === "ORDER_CANCELLED") {
      result = await this.processIncomingOrderCancellation(event, parsed, connection);
    } else if (
      parsed.eventType === "ACCOUNT_BALANCE_RESULT" ||
      parsed.eventType === "MPESA_ORGANIZATION_RESULT"
    ) {
      result = await this.processMpesaOrganizationResult(event, parsed, connection);
    } else if (parsed.eventType === "PAYMENT_CONFIRMED" || parsed.eventType === "PAYMENT_FAILED") {
      result = await this.processPaymentEvent(event, parsed, connection, adapter, credentials);
    } else if (
      parsed.eventType === "STORE_CONNECTED" ||
      parsed.eventType === "STORE_DISCONNECTED"
    ) {
      result = await this.processStoreLifecycle(event, parsed, connection);
    } else if (parsed.eventType === "STORE_STATUS_CHANGED") {
      result = await this.processStoreStatusNotice(event, parsed, connection, adapter, credentials);
    }
    await this.events.updateStatus(event.tenantId, event.id, {
      status: "PROCESSED",
      processedAt: new Date().toISOString(),
      responseMetadata: redactSensitive({ result }) as Record<string, unknown>,
    });
    this.dependencies.logger.write({
      tenantId: event.tenantId,
      ...(event.branchId ? { branchId: event.branchId } : {}),
      connectionId: connection.id,
      providerId: connection.providerId,
      operation: `webhook:${parsed.eventType}`,
      correlationId: event.correlationId,
      status: "PROCESSED",
      durationMs: Date.now() - startedAt,
    });
    return result;
  }

  /**
   * Keeps money a customer sent straight to the till or Paybill as a confirmed, unallocated
   * collection. Reconciliation matches it to a bill later; nothing is applied to a bill by guess.
   */
  private async recordDirectPayment(
    event: IntegrationEvent,
    parsed: ParsedProviderEvent,
    connection: IntegrationConnection,
    state: TransactionState,
    direct: NonNullable<ParsedProviderEvent["directPayment"]>,
    expectedRevision?: number,
  ) {
    if (parsed.eventType !== "PAYMENT_CONFIRMED")
      return { status: "IGNORED", reason: "Direct payment was not completed" };
    if (!parsed.providerTransactionId || parsed.amountMinor === undefined || !parsed.currency)
      throw new IntegrationValidationError("Direct payment is missing its receipt or amount");
    // Prefer the plain method over prompt- or QR-specific ones on the same connection.
    const linked = this.dependencies.configuration
      .listPaymentMethods(event.tenantId, true)
      .filter((candidate) => candidate.providerConnectionId === connection.id);
    const method =
      linked.find((candidate) => !candidate.metadata["providerOperation"]) ?? linked[0];
    if (!method) throw new MappingError("No payment method is linked to this payment connection");
    const branchId =
      connection.branchId ??
      (() => {
        const branches = this.dependencies.configuration.listBranches(event.tenantId);
        return branches.length === 1 ? branches[0]!.id : undefined;
      })();
    if (!branchId)
      throw new MappingError(
        "Assign this payment connection to a branch to receive direct payments",
      );
    const branch = this.dependencies.configuration.getBranch(event.tenantId, branchId);
    const existing = state.paymentOperations?.transactions.find(
      (item) =>
        item.providerConnectionId === connection.id &&
        item.providerTransactionId === parsed.providerTransactionId,
    );
    if (existing) {
      if (
        existing.branchId !== branchId ||
        existing.amountMinor !== parsed.amountMinor ||
        existing.currency !== parsed.currency ||
        existing.direction !== "COLLECTION"
      )
        throw new IntegrationValidationError("Conflicting M-Pesa receipt evidence");
      return { paymentTransactionId: existing.id, status: "DUPLICATE" };
    }
    const orchestrator = new PaymentOrchestrator(this.dependencies.configuration);
    const actor = `${connection.displayName} notification`;
    // A cashier already typed this receipt code for a bill: the notification verifies it.
    const typed = unverifiedByReceipt(
      state,
      event.tenantId,
      connection.id,
      parsed.providerTransactionId,
    );
    if (typed && typed.branchId === branchId) {
      const verified = orchestrator.verifyPendingCollection(state, {
        tenantId: event.tenantId,
        transactionId: typed.id,
        providerTransactionId: parsed.providerTransactionId,
        amountMinor: parsed.amountMinor,
        currency: parsed.currency,
        actor,
        verified: true,
      });
      await this.dependencies.transactions.saveState(
        verified,
        systemActor(event.tenantId, typed.branchId, branch.name),
        `${connection.displayName} verified typed receipt ${parsed.providerTransactionId}`,
        expectedRevision === undefined ? undefined : { expectedRevision },
      );
      const outcome = verified.paymentOperations?.transactions.find(
        (item) => item.providerTransactionId === parsed.providerTransactionId,
      );
      return {
        paymentTransactionId: outcome?.id ?? typed.id,
        status: outcome?.status === "CONFIRMED" ? "VERIFIED_TYPED_CODE" : "AMOUNT_MISMATCH",
      };
    }
    let next = orchestrator.confirmProviderCollection(state, {
      tenantId: event.tenantId,
      branchId,
      paymentMethodId: method.id,
      providerConnectionId: connection.id,
      providerTransactionId: parsed.providerTransactionId,
      ...(direct.customerReference ? { customerReference: direct.customerReference } : {}),
      merchantReference: parsed.merchantReference ?? parsed.providerTransactionId,
      amountMinor: parsed.amountMinor,
      currency: parsed.currency,
      allocations: [],
      actor,
      ...(parsed.occurredAt ? { occurredAt: parsed.occurredAt } : {}),
      metadata: {
        directPayment: true,
        integrationEventId: event.id,
        ...(direct.payerName ? { payerName: direct.payerName } : {}),
      },
    });
    let transaction = next.paymentOperations?.transactions.find(
      (item) =>
        item.providerConnectionId === connection.id &&
        item.providerTransactionId === parsed.providerTransactionId,
    );
    // A Paybill account number that names one open bill with exactly this balance is proof.
    const named = transaction ? billNamedByReference(next, transaction) : undefined;
    if (transaction && named) {
      next = orchestrator.applyUnallocatedCollection(next, {
        tenantId: event.tenantId,
        transactionId: transaction.id,
        allocations: [{ invoiceId: named.id, amountMinor: transaction.unallocatedAmountMinor }],
        actor,
        matchedBy: "ACCOUNT_REFERENCE",
      });
      transaction = next.paymentOperations?.transactions.find(
        (item) => item.id === transaction!.id,
      );
    }
    await this.dependencies.transactions.saveState(
      next,
      systemActor(event.tenantId, branch.id, branch.name),
      `${connection.displayName} direct payment ${parsed.providerTransactionId}`,
      expectedRevision === undefined ? undefined : { expectedRevision },
    );
    return {
      paymentTransactionId: transaction?.id,
      status: named ? "APPLIED_BY_ACCOUNT_REFERENCE" : "UNALLOCATED",
      ...(named ? { invoiceId: named.id } : {}),
    };
  }

  private async processPaymentEvent(
    event: IntegrationEvent,
    parsed: ParsedProviderEvent,
    connection: IntegrationConnection,
    adapter: ProviderAdapter,
    credentials: Record<string, string>,
  ) {
    if (!parsed.externalResourceId)
      throw new IntegrationValidationError("Payment callback is missing its intent reference");
    const repository = this.dependencies.transactions;
    const latest = repository.loadStateWithRevision
      ? await repository.loadStateWithRevision(event.tenantId)
      : { state: await repository.loadState(event.tenantId), revision: undefined };
    const { state, revision } = latest;
    const guard = revision === undefined ? undefined : { expectedRevision: revision };
    const daraja = connection.providerId === "provider-daraja";
    const operationIntent = parsed.directPayment
      ? openIntentForReference(state, event.tenantId, connection, parsed)
      : state.paymentOperations?.intents.find(
          (item) =>
            item.tenantId === event.tenantId &&
            (!connection.branchId || item.branchId === connection.branchId) &&
            item.providerConnectionId === connection.id &&
            (item.providerReference === parsed.externalResourceId ||
              (!daraja &&
                (item.id === parsed.externalResourceId ||
                  item.externalReference === parsed.externalResourceId))),
        );
    const legacyIntent =
      daraja || operationIntent
        ? undefined
        : state.paymentIntents.find(
            (item) =>
              (!connection.branchId || item.branchId === connection.branchId) &&
              (item.id === parsed.externalResourceId ||
                item.externalReference === parsed.externalResourceId),
          );
    if (!operationIntent && !legacyIntent && parsed.directPayment) {
      return this.recordDirectPayment(
        event,
        parsed,
        connection,
        state,
        parsed.directPayment,
        revision,
      );
    }
    if (!operationIntent && !legacyIntent) {
      throw new MappingError("Payment callback does not match a Seramet payment intent");
    }
    const branchId = operationIntent?.branchId ?? legacyIntent?.branchId ?? connection.branchId;
    if (!branchId) throw new MappingError("Payment intent has no branch assignment");
    const branch = this.dependencies.configuration.getBranch(event.tenantId, branchId);
    let providerStatus = parsed.eventType === "PAYMENT_CONFIRMED" ? "CONFIRMED" : "FAILED";
    let providerReference =
      parsed.providerTransactionId ?? parsed.providerEventId ?? parsed.externalResourceId;
    let amountMinor = parsed.amountMinor;
    let currency = parsed.currency;
    let merchantReference = parsed.merchantReference;
    if (parsed.requiresPaymentFetch) {
      if (!adapter.queryPayment) {
        throw new UnsupportedCapabilityError(
          "Provider IPN requires authoritative transaction status resolution",
        );
      }
      const queried = await adapter.queryPayment(parsed.externalResourceId, {
        connection,
        credentials,
        correlationId: event.correlationId,
      });
      if (!queried.ok) throw resultToError(queried);
      providerStatus = queried.value.status;
      providerReference = queried.value.providerTransactionId;
      amountMinor = queried.value.amountMinor;
      currency = queried.value.currency;
      merchantReference = queried.value.merchantReference;
    }
    const reference = providerReference;
    // The same M-Pesa receipt can arrive as a prompt result and as a till notification; it is
    // recorded once. A receipt already kept as a direct payment is left for reconciliation.
    const recorded = state.paymentOperations?.transactions.find(
      (item) =>
        item.providerConnectionId === connection.id && item.providerTransactionId === reference,
    );
    if (recorded && providerStatus === "CONFIRMED") {
      if (
        daraja &&
        !parsed.directPayment &&
        operationIntent &&
        !recorded.intentId &&
        operationIntent.metadata["matchedReceiptId"] !== recorded.id
      ) {
        if (!currency || !amountMinor)
          throw new IntegrationValidationError("Incomplete STK confirmation");
        const reconciled = new PaymentOrchestrator(
          this.dependencies.configuration,
        ).reconcilePromptReceipt(state, {
          tenantId: event.tenantId,
          branchId,
          connectionId: connection.id,
          transactionId: recorded.id,
          checkoutId: parsed.externalResourceId,
          receipt: reference,
          amountMinor,
          currency,
          actor: `${connection.displayName} callback`,
        });
        await this.dependencies.transactions.saveState(
          reconciled,
          systemActor(event.tenantId, branch.id, branch.name),
          "Matched M-Pesa prompt to existing receipt",
          guard,
        );
        return {
          paymentIntentId: operationIntent.id,
          paymentTransactionId: recorded.id,
          status: "CONFIRMED",
        };
      }
      return {
        paymentIntentId: operationIntent?.id ?? legacyIntent!.id,
        paymentTransactionId: recorded.id,
        status: recorded.intentId ? "DUPLICATE" : "RECORDED_AS_DIRECT_PAYMENT",
      };
    }
    let next = state;
    if (operationIntent && providerStatus === "CONFIRMED") {
      if (amountMinor === undefined || !currency) {
        throw new IntegrationValidationError(
          "Confirmed provider payment is missing amount or currency",
        );
      }
      const allocations: Array<{ invoiceId: string; amountMinor: number }> = [];
      let remaining = amountMinor;
      for (const invoiceId of operationIntent.invoiceIds) {
        const invoice = state.bills.find(
          (candidate) =>
            candidate.id === invoiceId &&
            candidate.tenantId === event.tenantId &&
            candidate.branchId === branchId,
        );
        if (!invoice) throw new MappingError(`Payment invoice ${invoiceId} was not found`);
        const due = invoiceBalanceMinor(invoice, currency);
        const allocated = Math.min(remaining, due);
        if (allocated > 0) allocations.push({ invoiceId, amountMinor: allocated });
        remaining -= allocated;
      }
      const intentMerchantReference = operationIntent.metadata["merchantReference"];
      next = new PaymentOrchestrator(this.dependencies.configuration).confirmProviderCollection(
        state,
        {
          tenantId: event.tenantId,
          branchId,
          intentId: operationIntent.id,
          paymentMethodId: operationIntent.paymentMethodId,
          providerConnectionId: connection.id,
          providerTransactionId: reference,
          merchantReference:
            merchantReference ??
            (typeof intentMerchantReference === "string" && intentMerchantReference
              ? intentMerchantReference
              : (operationIntent.invoiceIds[0] ?? operationIntent.id)),
          amountMinor,
          currency,
          allocations,
          actor: `${connection.displayName} callback`,
          ...(parsed.occurredAt ? { occurredAt: parsed.occurredAt } : {}),
          metadata: { ...operationIntent.metadata, integrationEventId: event.id },
        },
      );
    } else if (legacyIntent && providerStatus === "CONFIRMED") {
      next = TransactionEngine.confirmPaymentIntent(state, legacyIntent.id, reference);
    } else {
      if (operationIntent) {
        next = new PaymentOrchestrator(this.dependencies.configuration).failIntent(state, {
          tenantId: event.tenantId,
          intentId: operationIntent.id,
          actor: `${connection.displayName} callback`,
          reason: parsed.failureReason ?? `Provider status ${providerStatus}`,
        });
      }
      const failedIntent = legacyIntent
        ? next.paymentIntents.find((item) => item.id === legacyIntent.id)
        : undefined;
      if (failedIntent && failedIntent.status !== "SUCCEEDED") {
        failedIntent.status = "FAILED";
        failedIntent.externalReference = reference;
      }
    }
    await this.dependencies.transactions.saveState(
      next,
      systemActor(event.tenantId, branch.id, branch.name),
      `${connection.displayName} ${providerStatus.toLowerCase()} for ${operationIntent?.id ?? legacyIntent!.id}`,
      guard,
    );
    const now = new Date().toISOString();
    await this.mappings.upsert({
      id: crypto.randomUUID(),
      tenantId: event.tenantId,
      branchId: branch.id,
      connectionId: connection.id,
      providerId: connection.providerId,
      resourceType: "PAYMENT",
      internalId: operationIntent?.id ?? legacyIntent!.id,
      externalId: reference,
      status: "MAPPED",
      metadata: { eventType: parsed.eventType },
      createdAt: now,
      updatedAt: now,
    });
    return {
      paymentIntentId: operationIntent?.id ?? legacyIntent!.id,
      status:
        legacyIntent && !operationIntent && providerStatus === "CONFIRMED"
          ? "SUCCEEDED"
          : providerStatus,
      providerReference: reference,
    };
  }

  /**
   * Notes that the app sent a scheduled order for cooking, and gives it the second acceptance
   * the app expects once the first one is confirmed. Repeats of the notice change nothing.
   */
  private async notePreparationNotice(tenantId: string, connectionId: string, orderId: string) {
    const state = await this.dependencies.transactions.loadState(tenantId);
    const found = state.orders.find((row) => row.id === orderId);
    if (!found?.branchId || !found.externalSource || found.status === "CANCELLED") return;
    const order = await commitOnLatest(
      this.dependencies.transactions,
      tenantId,
      (latest) => {
        const current = latest.orders.find((row) => row.id === orderId);
        const source = current?.externalSource;
        if (!current || !source || current.status === "CANCELLED") return { value: undefined };
        if (source.metadata["preparationNoticeAt"]) return { value: current };
        source.metadata["preparationNoticeAt"] = new Date().toISOString();
        return { state: latest, value: current };
      },
      systemActor(tenantId, found.branchId, found.branch),
      "The app sent a scheduled order for cooking",
    );
    if (order?.externalSource?.metadata["acceptanceConfirmedAt"])
      await this.queuePreparationAcceptance(tenantId, connectionId, order);
  }

  private async queuePreparationAcceptance(
    tenantId: string,
    connectionId: string,
    order: TransactionOrder,
  ) {
    const source = order.externalSource;
    if (
      !order.branchId ||
      !source?.externalOrderId ||
      source.metadata["preparationAcceptanceConfirmedAt"]
    )
      return;
    const key = `marketplace-preparation-acceptance:${connectionId}:${source.externalOrderId}`;
    const readyAt = source.scheduledReadyAt ?? source.estimatedReadyAt;
    return this.enqueueOutbound({
      tenantId,
      branchId: order.branchId,
      connectionId,
      eventType: "ORDER_ACCEPTED",
      resourceType: "ORDER",
      resourceId: source.externalOrderId,
      payload: {
        orderId: order.id,
        actorId: "system:scheduled-order-due",
        decisionKey: key,
        repeatAcceptance: true,
        ...(readyAt ? { estimatedReadyAt: readyAt } : {}),
      },
      idempotencyKey: key,
    });
  }

  private async processIncomingOrder(
    event: IntegrationEvent,
    parsed: ParsedProviderEvent,
    connection: IntegrationConnection,
    adapter: ProviderAdapter,
    credentials: Record<string, string>,
  ) {
    if (!adapter.normalizeIncomingOrder)
      throw new UnsupportedCapabilityError("Provider cannot normalize incoming orders");
    let rawOrder = parsed.payload;
    const context: ProviderExecutionContext = {
      connection,
      credentials,
      correlationId: event.correlationId,
    };
    if (parsed.requiresOrderFetch) {
      if (!adapter.getOrder || !parsed.externalResourceId)
        throw new UnsupportedCapabilityError("Provider order retrieval is unavailable");
      const fetched = await adapter.getOrder(parsed.externalResourceId, context);
      if (!fetched.ok) throw resultToError(fetched);
      rawOrder = fetched.value;
    }
    const normalized = await adapter.normalizeIncomingOrder(rawOrder, connection, {
      ...context,
      tenantCurrency: this.dependencies.configuration.getTenant(event.tenantId).defaultCurrency,
    });
    if (!normalized.ok) throw resultToError(normalized);
    const order = normalized.value;
    if (parsed.externalResourceId && order.providerOrderId !== parsed.externalResourceId)
      throw new IntegrationValidationError("Provider returned another order");
    let existingOrder = await this.mappings.resolveExternal(
      event.tenantId,
      connection.id,
      "ORDER",
      order.providerOrderId,
    );
    if (!existingOrder) {
      // A previous attempt may have committed the order before its mapping write failed.
      const saved = await this.dependencies.transactions.loadState(event.tenantId);
      const imported = saved.orders.find(
        (row) =>
          row.externalSource?.connectionId === connection.id &&
          row.externalSource.externalOrderId === order.providerOrderId,
      );
      if (imported) {
        const stamp = new Date().toISOString();
        await this.mappings.upsert({
          id: crypto.randomUUID(),
          tenantId: event.tenantId,
          branchId: imported.branchId,
          connectionId: connection.id,
          providerId: connection.providerId,
          resourceType: "ORDER",
          internalId: imported.id,
          externalId: order.providerOrderId,
          status: "MAPPED",
          metadata: {
            externalItems: order.items.map((item) => ({
              externalItemId: item.externalItemId,
              quantity: item.quantity,
            })),
            providerStatus: order.providerStatus ?? "RECEIVED",
            recoveredAfterInterruptedImport: true,
          },
          createdAt: stamp,
          updatedAt: stamp,
        });
        existingOrder = await this.mappings.resolveExternal(
          event.tenantId,
          connection.id,
          "ORDER",
          order.providerOrderId,
        );
      }
    }
    if (existingOrder) {
      const cancelledBeforeCreate =
        existingOrder.metadata["providerStatus"] === "CANCELLED" &&
        existingOrder.metadata["outOfOrder"] === true;
      const state = await this.dependencies.transactions.loadState(event.tenantId);
      const local = state.orders.find((row) => row.id === existingOrder.internalId);
      if (
        local?.status === "HELD" &&
        !local.externalSource?.metadata["acceptanceConfirmedAt"] &&
        local.externalSource?.metadata["automaticAcceptance"] === true &&
        local.branchId
      ) {
        await this.decideMarketplaceOrder({
          tenantId: event.tenantId,
          branchId: local.branchId,
          orderId: local.id,
          actorId: "system:automatic-acceptance",
          decision: "ACCEPT",
          prepMinutes:
            minutesUntilReady(appReceiptOf(local)?.readyBy) ??
            Number(local.externalSource.metadata["estimatedPrepMinutes"]),
        });
      }
      if (local?.externalSource?.isScheduled && adapter.isScheduledOrderDueNotice?.(parsed.payload))
        await this.notePreparationNotice(event.tenantId, connection.id, local.id);
      return {
        ...(cancelledBeforeCreate ? {} : { orderId: existingOrder.internalId }),
        accepted: Boolean(local?.externalSource?.metadata["acceptanceConfirmedAt"]),
        duplicate: true,
        ...(cancelledBeforeCreate ? { cancelled: true } : {}),
        branchId: existingOrder.branchId,
      };
    }
    const store = await this.mappings.resolveStore(
      event.tenantId,
      connection.id,
      order.externalStoreId,
    );
    if (connection.branchId && connection.branchId !== store.branchId)
      throw new MappingError("Store mapping does not belong to this connection branch");
    order.branchId = store.branchId;
    const marketplaceConfig = parseMarketplaceConnectionConfig(connection.configuration);
    const configuredPolicy = asUnmappedPolicy(marketplaceConfig.unmappedItemPolicy);
    const unmappedPolicy =
      configuredPolicy === "AUTO_REJECT" &&
      !adapter.definition.capabilities.includes("REJECT_ORDER")
        ? "MANAGER_REVIEW"
        : configuredPolicy;
    const mappedItems = await this.mapItems(event.tenantId, connection.id, order, store.branchId);
    const acceptancePolicy = asAcceptancePolicy(marketplaceConfig.acceptancePolicy);
    const channel = this.resolveChannel(event.tenantId, connection, order.channelId);
    const branch = this.dependencies.configuration.getBranch(event.tenantId, store.branchId);
    const tenant = this.dependencies.configuration.getTenant(event.tenantId);
    if (order.currency.toUpperCase() !== tenant.defaultCurrency.toUpperCase()) {
      await this.queueRejection(event, connection, order.providerOrderId, "INVALID_ORDER");
      throw new IntegrationValidationError(
        `Order currency ${order.currency} does not match ${tenant.defaultCurrency}`,
      );
    }
    validateOrderTotals(order);
    const missingRequired = mappedItems.some(
      (item) =>
        !item.internalItemId || item.modifiers.some((modifier) => !modifier.internalModifierId),
    );
    if (missingRequired && unmappedPolicy === "AUTO_REJECT") {
      await this.queueRejection(event, connection, order.providerOrderId, "ITEM_MAPPING_ERROR");
      throw new MappingError("Order contains unmapped items or modifiers; rejection queued");
    }
    const validForAcceptance =
      (!missingRequired || unmappedPolicy === "USE_EXTERNAL_DESCRIPTION") &&
      branch.active &&
      connection.status !== "DEGRADED" &&
      connection.status !== "RATE_LIMITED";
    // An order that cannot be accepted automatically is held for staff to decide, never dropped.
    const automaticAcceptanceBlocked = acceptancePolicy !== "MANUAL" && !validForAcceptance;
    const menu = await this.menuRouting(event.tenantId, store.branchId);
    const lines: TransactionLine[] = mappedItems.map((item, index) => {
      const routing = marketplaceLineRouting(
        item.internalItemId ? menu.get(item.internalItemId) : undefined,
        marketplaceConfig.fallbackStationId,
      );
      const itemNote = [
        item.notes,
        ...item.modifiers.map((modifier) =>
          modifier.internalModifierId ? modifier.name : `[UNMAPPED MODIFIER] ${modifier.name}`,
        ),
      ]
        .filter(Boolean)
        .join("; ");
      return {
        id: `EXT-${event.id}-${index + 1}`,
        ...(item.internalItemId ? { productId: item.internalItemId } : {}),
        name: item.name,
        category: routing.category,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        productionStation: routing.productionStation,
        ...(itemNote ? { itemNote } : {}),
      };
    });
    // The app already told the customer when the food will be ready; only an app that doesn't
    // say leaves it to the restaurant's own settings.
    const estimatedPrepMinutes =
      minutesUntilReady(order.estimatedReadyAt) ??
      estimatePrepMinutes(
        lines,
        marketplaceConfig,
        mappedItems.map((item) => ({
          ...(item.internalItemId ? { internalItemId: item.internalItemId } : {}),
          quantity: item.quantity,
        })),
      );
    // An unreadable scheduled time is held for staff to review, never cooked straight away.
    let invalidScheduledTime = false;
    let schedule: ReturnType<typeof scheduledOrderTimes>;
    try {
      schedule = this.orderSchedule(order, channel, estimatedPrepMinutes, marketplaceConfig);
    } catch (error) {
      if (!(error instanceof InvalidScheduledTimeError)) throw error;
      invalidScheduledTime = true;
      schedule = undefined;
    }
    const scheduledReleaseAt = schedule?.scheduledReleaseAt;
    // A scheduled order is ready at its scheduled time, not prep minutes from now.
    const estimatedReadyAt =
      schedule?.scheduledReadyAt ??
      new Date(Date.now() + estimatedPrepMinutes * 60_000).toISOString();
    if (schedule && !marketplaceConfig.allowScheduledOrders) {
      await this.queueRejection(event, connection, order.providerOrderId, "INVALID_ORDER");
      throw new IntegrationValidationError("Scheduled marketplace orders are disabled");
    }
    const requiresReview =
      (missingRequired && unmappedPolicy === "MANAGER_REVIEW") ||
      invalidScheduledTime ||
      automaticAcceptanceBlocked;
    const shouldAutoAccept = acceptancePolicy !== "MANUAL" && !requiresReview;
    const holdForSchedule = Boolean(schedule?.hold);
    const fulfilmentType =
      order.delivery.type === "PICKUP"
        ? "PICKUP"
        : order.delivery.type === "RESTAURANT" && !order.delivery.providerManaged
          ? "OWN_DELIVERY"
          : "PROVIDER_DELIVERY";
    const charge: DeliveryCharge | undefined =
      (order.pricing.deliveryFee ?? 0) > 0
        ? {
            amountMinor: parseMajorAmount(order.pricing.deliveryFee!, order.currency),
            source: "PROVIDER",
            beneficiary:
              fulfilmentType === "OWN_DELIVERY" &&
              deliverySettings(channel)?.beneficiary === "RIDER"
                ? "RIDER"
                : "BUSINESS",
          }
        : undefined;
    const financials = marketplaceFinancials(order, charge);
    const cashAmountDue = Math.max(0, order.payment.cashAmountDue ?? 0);
    const marketplaceFeeDue = Math.max(0, order.payment.marketplaceFeeDueToProvider ?? 0);
    const merchantCashPortion = Math.min(
      financials.total,
      Math.max(0, cashAmountDue - marketplaceFeeDue),
    );
    const platformExpectedAmount = order.payment.externallyPaid
      ? (order.payment.platformCollectedAmount ?? order.payment.amountPaid ?? financials.total)
      : Math.max(0, financials.total - merchantCashPortion);
    const unclassifiedCashDue = Math.max(
      0,
      cashAmountDue - merchantCashPortion - marketplaceFeeDue,
    );
    const created = await commitOnLatest(
      this.dependencies.transactions,
      event.tenantId,
      (latest) => {
        // Another delivery of the same order may have saved it meanwhile.
        const imported = latest.orders.find(
          (row) =>
            row.externalSource?.connectionId === connection.id &&
            row.externalSource.externalOrderId === order.providerOrderId,
        );
        if (imported) return { value: imported };
        const next = TransactionEngine.createOrder(
          latest,
          {
            tenantId: event.tenantId,
            branchId: branch.id,
            branch: branch.name,
            customer: order.customer.name ?? "External customer",
            channel: channel.displayName,
            cashier: adapter.definition.displayName,
            ...(order.specialInstructions ? { kitchenNote: order.specialInstructions } : {}),
            financialOverride: financials,
            lines,
            externalSource: {
              connectionId: connection.id,
              providerId: connection.providerId,
              externalStoreId: order.externalStoreId,
              externalOrderId: order.providerOrderId,
              ...(order.rawExternalReference
                ? { providerDisplayReference: order.rawExternalReference }
                : {}),
              ...(order.providerStatus ? { providerStatus: order.providerStatus } : {}),
              externallyPaid: order.payment.externallyPaid,
              ...(order.payment.amountPaid === undefined
                ? {}
                : { externallyCollectedAmount: order.payment.amountPaid }),
              ...(order.payment.platformCollectedAmount === undefined
                ? {}
                : { platformCollectedAmount: order.payment.platformCollectedAmount }),
              ...(order.payment.collectionMode
                ? { collectionMode: order.payment.collectionMode }
                : {}),
              ...(order.payment.cashAmountDue === undefined
                ? {}
                : { cashAmountDue: order.payment.cashAmountDue }),
              ...(order.payment.marketplaceFeeDueToProvider === undefined
                ? {}
                : { marketplaceFeeDueToProvider: order.payment.marketplaceFeeDueToProvider }),
              fulfilmentType,
              isScheduled: Boolean(schedule),
              ...(order.scheduledFor ? { scheduledFor: order.scheduledFor } : {}),
              ...(schedule ? { scheduledReadyAt: schedule.scheduledReadyAt } : {}),
              ...(scheduledReleaseAt ? { scheduledReleaseAt } : {}),
              estimatedReadyAt,
              receivedAt: order.createdAt,
              metadata: {
                ...(order.fulfilmentMetadata ?? {}),
                automaticAcceptance: shouldAutoAccept,
                estimatedPrepMinutes,
                // A business can have several stores on one channel, which links to only one.
                orderChannelId: channel.id,
                [APP_RECEIPT_KEY]: buildAppReceipt(order, adapter.definition.displayName),
                ...(invalidScheduledTime
                  ? {
                      invalidScheduledTime: order.scheduledFor ?? order.scheduledReadyAt ?? "",
                    }
                  : {}),
                ...{
                  pendingMarketplaceFinancials: {
                    platformExpectedAmount,
                    cashAmountDue,
                    merchantCashPortion,
                    marketplaceFeeDue,
                    unclassifiedCashDue,
                    collectionMode: order.payment.collectionMode ?? "PLATFORM_PREPAID",
                    providerPaymentReference: order.payment.providerPaymentReference,
                    externallyPaid: order.payment.externallyPaid,
                    charges: order.charges ?? [],
                  },
                },
                externalCustomerId: order.customer.externalCustomerId,
                deliveryAddress: order.delivery.address,
                deliveryInstructions: order.delivery.instructions,
                rider: order.delivery.rider,
              },
            },
            delivery: {
              status: "UNASSIGNED",
              recipientName: order.customer.name ?? "External customer",
              ...(order.customer.phone ? { phone: order.customer.phone } : {}),
              ...(order.customer.phoneCode ? { phoneCode: order.customer.phoneCode } : {}),
              ...(order.delivery.doorNumber ? { doorNumber: order.delivery.doorNumber } : {}),
              ...(charge ? { charge } : {}),
              ...(order.delivery.address ? { address: order.delivery.address } : {}),
              ...(fulfilmentType === "PROVIDER_DELIVERY" && order.delivery.rider?.name
                ? { rider: order.delivery.rider.name }
                : {}),
            },
          },
          "HELD",
        );
        return { state: next, value: next.orders[0]! };
      },
      systemActor(event.tenantId, branch.id, branch.name),
      `Imported ${adapter.definition.displayName} order ${order.providerOrderId}`,
    );
    const now = new Date().toISOString();
    await this.mappings.upsert({
      id: crypto.randomUUID(),
      tenantId: event.tenantId,
      branchId: branch.id,
      connectionId: connection.id,
      providerId: connection.providerId,
      resourceType: "ORDER",
      internalId: created.id,
      externalId: order.providerOrderId,
      status: "MAPPED",
      metadata: {
        externalItems: order.items.map((item) => ({
          externalItemId: item.externalItemId,
          quantity: item.quantity,
        })),
        providerStatus: order.providerStatus ?? "RECEIVED",
      },
      createdAt: now,
      updatedAt: now,
    });
    if (shouldAutoAccept && adapter.definition.capabilities.includes("ACCEPT_ORDER")) {
      await this.decideMarketplaceOrder({
        tenantId: event.tenantId,
        branchId: branch.id,
        orderId: created.id,
        actorId: "system:automatic-acceptance",
        decision: "ACCEPT",
        prepMinutes: estimatedPrepMinutes,
      });
    }
    return {
      orderId: created.id,
      accepted: false,
      acceptanceQueued: shouldAutoAccept,
      branchId: branch.id,
      scheduled: holdForSchedule,
      paymentStatus:
        order.payment.externallyPaid || cashAmountDue > 0 ? "PROVIDER_RECEIVABLE" : "UNPAID",
    };
  }

  /**
   * Where each menu item is made (its station on this branch) and its category, so a
   * marketplace order reaches the same kitchen or bar screen as the same item sold at the till.
   */
  private async menuRouting(tenantId: string, branchId: string) {
    const routing = new Map<string, MenuRouting>();
    for (const product of await this.dependencies.catalog(tenantId, branchId))
      routing.set(product.id, {
        productionStation: product.productionStation ?? "NONE",
        category: product.category,
      });
    return routing;
  }

  private async mapItems(
    tenantId: string,
    connectionId: string,
    order: NormalizedExternalOrder,
    branchId?: string,
  ) {
    // Items Seramet published carry their Seramet product id back (Uber `external_data`). It is
    // used only when no mapping exists and the id names a live product of this branch.
    let catalog: { products: Set<string>; choices: Set<string> } | undefined;
    const published = async (kind: "products" | "choices", id: string | undefined) => {
      if (!id || !branchId) return undefined;
      // A failed lookup throws (and is retried) rather than reading as an empty catalog,
      // which would reject a valid order as unmapped.
      if (!catalog) {
        const products = await this.dependencies.catalog(tenantId, branchId);
        catalog = {
          products: new Set(products.map((product) => product.id)),
          // Publishing keeps choice ids unique across the menu.
          choices: new Set(
            products.flatMap((product) =>
              (product.modifierGroups ?? []).flatMap((group) => group.options.map(({ id }) => id)),
            ),
          ),
        };
      }
      return catalog[kind].has(id) ? id : undefined;
    };
    return Promise.all(
      order.items.map(async (item) => ({
        ...item,
        internalItemId:
          item.internalItemId ??
          (await this.mappings.resolveInternalItem(tenantId, connectionId, item.externalItemId)) ??
          (await published("products", item.publishedInternalId)),
        modifiers: await Promise.all(
          item.modifiers.map(async (modifier) => ({
            ...modifier,
            internalModifierId:
              modifier.internalModifierId ??
              (await this.mappings.resolveInternalModifier(
                tenantId,
                connectionId,
                modifier.externalModifierId,
              )) ??
              (await published("choices", modifier.publishedInternalId)),
          })),
        ),
      })),
    );
  }

  private async processIncomingOrderUpdate(
    event: IntegrationEvent,
    parsed: ParsedProviderEvent,
    connection: IntegrationConnection,
    adapter: ProviderAdapter,
    credentials: Record<string, string>,
  ) {
    if (!adapter.definition.capabilities.includes("ORDER_MODIFICATIONS"))
      throw new UnsupportedCapabilityError(
        `${adapter.definition.displayName} order modifications are not enabled by its official adapter`,
      );
    if (!adapter.normalizeIncomingOrder)
      throw new UnsupportedCapabilityError("Provider cannot normalize order updates");
    let payload = parsed.payload;
    const context: ProviderExecutionContext = {
      connection,
      credentials,
      correlationId: event.correlationId,
    };
    if (parsed.requiresOrderFetch) {
      if (!adapter.getOrder || !parsed.externalResourceId)
        throw new UnsupportedCapabilityError("Provider order retrieval is unavailable");
      const response = await adapter.getOrder(parsed.externalResourceId, context);
      if (!response.ok) throw resultToError(response);
      payload = response.value;
    }
    const tenantCurrency = this.dependencies.configuration.getTenant(
      event.tenantId,
    ).defaultCurrency;
    const normalized = await adapter.normalizeIncomingOrder(payload, connection, {
      ...context,
      tenantCurrency,
    });
    if (!normalized.ok) throw resultToError(normalized);
    if (
      (parsed.externalResourceId &&
        normalized.value.providerOrderId !== parsed.externalResourceId) ||
      normalized.value.currency.toUpperCase() !== tenantCurrency.toUpperCase()
    )
      throw new IntegrationValidationError("Order update has a different order ID or currency");
    const mapping = await this.mappings.resolveExternal(
      event.tenantId,
      connection.id,
      "ORDER",
      normalized.value.providerOrderId,
    );
    if (!mapping) throw new MappingError("Updated provider order is not mapped to Seramet");
    const store = await this.mappings.resolveStore(
      event.tenantId,
      connection.id,
      normalized.value.externalStoreId,
    );
    if (
      (mapping.branchId && mapping.branchId !== store.branchId) ||
      (connection.branchId && connection.branchId !== store.branchId)
    )
      throw new MappingError("Order update belongs to a different branch");
    const mappedItems = await this.mapItems(
      event.tenantId,
      connection.id,
      normalized.value,
      mapping.branchId,
    );
    if (
      mappedItems.some(
        (item) =>
          !item.internalItemId || item.modifiers.some((modifier) => !modifier.internalModifierId),
      )
    ) {
      throw new MappingError("Updated order contains unmapped items or modifiers");
    }
    validateOrderTotals(normalized.value);
    const menuBranchId = mapping.branchId ?? connection.branchId ?? store.branchId;
    const menu = menuBranchId
      ? await this.menuRouting(event.tenantId, menuBranchId)
      : new Map<string, MenuRouting>();
    const fallbackStationId = parseMarketplaceConnectionConfig(
      connection.configuration,
    ).fallbackStationId;
    const branchId = mapping.branchId ?? connection.branchId;
    if (!branchId) throw new MappingError("Mapped provider order has no branch assignment");
    const next = await commitOnLatest(
      this.dependencies.transactions,
      event.tenantId,
      (latest) => {
        const localOrder = latest.orders.find((order) => order.id === mapping.internalId);
        const lines: TransactionLine[] = mappedItems.map((item, index) => {
          const existing = localOrder?.lines.find(
            (line) => line.productId === item.internalItemId && line.name === item.name,
          );
          // A line added by the update goes where the menu sends that item, like a new order's.
          const routing = marketplaceLineRouting(menu.get(item.internalItemId!), fallbackStationId);
          return {
            id: existing?.id ?? `EXT-${event.id}-${index + 1}`,
            productId: item.internalItemId!,
            name: item.name,
            category: existing?.category ?? routing.category,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            productionStation: existing?.productionStation ?? routing.productionStation,
            ...(existing?.productionStatus ? { productionStatus: existing.productionStatus } : {}),
            ...([item.notes, ...item.modifiers.map((modifier) => modifier.name)].filter(Boolean)
              .length
              ? {
                  itemNote: [item.notes, ...item.modifiers.map((modifier) => modifier.name)]
                    .filter(Boolean)
                    .join("; "),
                }
              : {}),
          };
        });
        const next = TransactionEngine.applyMarketplaceOrderModification(
          latest,
          mapping.internalId,
          {
            lines,
            reason: "Provider order update",
            requestedBy: adapter.definition.displayName,
            financialOverride: marketplaceFinancials(normalized.value),
            ...(normalized.value.providerStatus
              ? { providerStatus: normalized.value.providerStatus }
              : {}),
          },
        );
        const changedOrder = next.orders.find((row) => row.id === mapping.internalId);
        if (changedOrder?.externalSource)
          changedOrder.externalSource.metadata[APP_RECEIPT_KEY] = buildAppReceipt(
            normalized.value,
            adapter.definition.displayName,
          );
        // An app that moves a still-held scheduled order moves its ready and kitchen times too.
        if (changedOrder?.externalSource && isScheduledHold(changedOrder)) {
          const prep = Number(changedOrder.externalSource.metadata["estimatedPrepMinutes"]);
          const updated = this.orderSchedule(
            normalized.value,
            this.resolveChannel(event.tenantId, connection, normalized.value.channelId),
            Number.isFinite(prep) && prep > 0
              ? prep
              : parseMarketplaceConnectionConfig(connection.configuration).defaultPrepMinutes,
            parseMarketplaceConnectionConfig(connection.configuration),
          );
          if (updated) {
            const source = changedOrder.externalSource;
            if (normalized.value.scheduledFor) source.scheduledFor = normalized.value.scheduledFor;
            source.scheduledReadyAt = updated.scheduledReadyAt;
            source.scheduledReleaseAt = updated.scheduledReleaseAt;
            source.estimatedReadyAt = updated.scheduledReadyAt;
          }
        }
        if (changedOrder?.externalSource?.metadata["pendingMarketplaceFinancials"]) {
          const incoming = normalized.value;
          const cashAmountDue = Math.max(0, incoming.payment.cashAmountDue ?? 0);
          const marketplaceFeeDue = Math.max(0, incoming.payment.marketplaceFeeDueToProvider ?? 0);
          const merchantCashPortion = Math.min(
            changedOrder.total,
            Math.max(0, cashAmountDue - marketplaceFeeDue),
          );
          changedOrder.externalSource.metadata["pendingMarketplaceFinancials"] = {
            platformExpectedAmount: incoming.payment.externallyPaid
              ? (incoming.payment.platformCollectedAmount ??
                incoming.payment.amountPaid ??
                changedOrder.total)
              : Math.max(0, changedOrder.total - merchantCashPortion),
            cashAmountDue,
            marketplaceFeeDue,
            merchantCashPortion,
            unclassifiedCashDue: Math.max(
              0,
              cashAmountDue - merchantCashPortion - marketplaceFeeDue,
            ),
            collectionMode: incoming.payment.collectionMode ?? "PLATFORM_PREPAID",
            providerPaymentReference: incoming.payment.providerPaymentReference,
            externallyPaid: incoming.payment.externallyPaid,
            charges: incoming.charges ?? [],
          };
        }
        return { state: next, value: next };
      },
      systemActor(event.tenantId, branchId, adapter.definition.displayName),
      `Applied ${adapter.definition.displayName} order update ${normalized.value.providerOrderId}`,
    );
    return {
      orderId: mapping.internalId,
      additions: next.productionAmendments.filter(
        (amendment) => amendment.orderId === mapping.internalId && amendment.type === "ADDITION",
      ).length,
      cancellations: next.productionAmendments.filter(
        (amendment) => amendment.orderId === mapping.internalId && amendment.type === "CANCEL_ITEM",
      ).length,
    };
  }

  private async ingestRecoveredOrder(
    tenantId: string,
    connection: IntegrationConnection,
    adapter: ProviderAdapter,
    credentials: Record<string, string>,
    candidate: import("@/integrations/types").RecoverableExternalOrder,
  ) {
    const eventId = crypto.randomUUID();
    const idempotencyKey = `recovery:${connection.id}:${candidate.externalOrderId}`;
    const claimed = await this.idempotency.claim(tenantId, connection.id, idempotencyKey, eventId);
    if (!claimed.claimed) {
      const previous = claimed.record.result as { orderId?: string } | undefined;
      return { ...(previous?.orderId ? { orderId: previous.orderId } : {}), duplicate: true };
    }
    const payload = candidate.payload ?? {
      id: candidate.externalOrderId,
      current_state: "CREATED",
      ...(candidate.placedAt ? { placed_at: candidate.placedAt } : {}),
    };
    const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
    const now = new Date().toISOString();
    const event: IntegrationEvent = {
      id: eventId,
      tenantId,
      ...(connection.branchId ? { branchId: connection.branchId } : {}),
      connectionId: connection.id,
      providerId: connection.providerId,
      direction: "INBOUND",
      eventType: "ORDER_CREATED",
      providerEventId: candidate.providerEventId ?? idempotencyKey,
      externalResourceId: candidate.externalOrderId,
      correlationId: crypto.randomUUID(),
      idempotencyKey,
      payload: redactSensitive(payload),
      payloadHash: await stableHash(payloadBytes),
      receivedAt: now,
      status: "RECEIVED",
      attemptCount: 0,
      createdAt: now,
    };
    await this.events.append(event);
    const parsed: ParsedProviderEvent = {
      providerEventId: event.providerEventId,
      eventType: "ORDER_CREATED",
      externalResourceId: candidate.externalOrderId,
      ...(candidate.placedAt ? { occurredAt: candidate.placedAt } : {}),
      payload,
      requiresOrderFetch: true,
    };
    try {
      const result = (await this.processEvent(event, parsed, connection, adapter, credentials)) as {
        orderId?: string;
        duplicate?: boolean;
      };
      await this.idempotency.complete(tenantId, connection.id, idempotencyKey, result);
      await this.dependencies.health.recordSuccess(connection, true);
      return {
        ...(result.orderId ? { orderId: result.orderId } : {}),
        duplicate: result.duplicate ?? false,
      };
    } catch (error) {
      const normalized = normalizeIntegrationError(error);
      await this.events.updateStatus(tenantId, event.id, {
        status: normalized.retryable ? "RETRY_PENDING" : "FAILED",
        lastError: normalized.message,
        attemptCount: 1,
      });
      await this.dependencies.health.recordFailure(connection, normalized.message);
      if (!normalized.retryable) await this.deadLetterEvent(event, normalized.message, 1);
      throw normalized;
    }
  }

  private async processIncomingOrderCancellation(
    event: IntegrationEvent,
    parsed: ParsedProviderEvent,
    connection: IntegrationConnection,
  ) {
    const externalOrderId = parsed.externalResourceId;
    if (!externalOrderId)
      throw new IntegrationValidationError("Provider cancellation has no order identifier");
    const mapping = await this.mappings.resolveExternal(
      event.tenantId,
      connection.id,
      "ORDER",
      externalOrderId,
    );
    if (!mapping) {
      const reason = extractCancellationReason(parsed.payload);
      const now = new Date().toISOString();
      await this.dependencies.repository.upsertMapping({
        id: crypto.randomUUID(),
        tenantId: event.tenantId,
        ...(connection.branchId ? { branchId: connection.branchId } : {}),
        connectionId: connection.id,
        providerId: connection.providerId,
        resourceType: "ORDER",
        internalId: `CANCELLED:${externalOrderId}`,
        externalId: externalOrderId,
        status: "CONFLICT",
        metadata: { providerStatus: "CANCELLED", cancellationReason: reason, outOfOrder: true },
        createdAt: now,
        updatedAt: now,
      });
      return { orderId: null, status: "CANCELLED", outOfOrder: true, cancellationTicket: false };
    }
    const reason = extractCancellationReason(parsed.payload);
    const branchId = mapping.branchId ?? connection.branchId;
    if (!branchId) throw new MappingError("Mapped provider order has no branch assignment");
    await commitOnLatest(
      this.dependencies.transactions,
      event.tenantId,
      (latest) => ({
        state: TransactionEngine.cancelOrder(latest, mapping.internalId, {
          user: connection.displayName,
          reason,
          affectedItems:
            latest.orders
              .find((order) => order.id === mapping.internalId)
              ?.lines.map((line) => line.id) ?? [],
        }),
        value: undefined,
      }),
      systemActor(event.tenantId, branchId, connection.displayName),
      `Applied provider cancellation ${externalOrderId}`,
    );
    await this.dependencies.repository.upsertMapping({
      ...mapping,
      metadata: { ...mapping.metadata, providerStatus: "CANCELLED", cancellationReason: reason },
      updatedAt: new Date().toISOString(),
    });
    return { orderId: mapping.internalId, status: "CANCELLED", cancellationTicket: true };
  }

  private async queueRejection(
    event: IntegrationEvent,
    connection: IntegrationConnection,
    externalOrderId: string,
    reason: import("@/integrations/marketplace/types").MarketplaceRejectionReason,
  ) {
    const adapter = this.dependencies.registry.resolve(connection);
    if (!adapter.definition.capabilities.includes("REJECT_ORDER")) return null;
    return this.enqueueOutbound({
      tenantId: event.tenantId,
      ...(connection.branchId ? { branchId: connection.branchId } : {}),
      connectionId: connection.id,
      eventType: "ORDER_REJECTED",
      resourceType: "ORDER",
      resourceId: externalOrderId,
      payload: { reason },
      idempotencyKey: `reject:${connection.id}:${externalOrderId}:${reason}`,
    });
  }

  /**
   * The ledger account for money a delivery app owes: the one chosen on the connection, else
   * the receivable of its payment method, else the restaurant's customer receivables account
   * that every payment method posts to. Collections and payouts post journal lines against it,
   * so it must be a real account, never a display name.
   */
  private marketplaceReceivableAccount(
    tenantId: string,
    chosen: string | undefined,
    paymentMethodId: string | undefined,
  ) {
    if (chosen) return chosen;
    const methods = this.dependencies.configuration.listPaymentMethods(tenantId, false);
    const account =
      methods.find((method) => method.id === paymentMethodId || method.code === paymentMethodId)
        ?.receivableAccountId ??
      methods.find((method) => method.enabled && method.receivableAccountId)?.receivableAccountId;
    if (!account)
      throw new IntegrationValidationError(
        "Choose the account for money owed by delivery apps before accepting their orders",
      );
    return account;
  }

  private resolveChannel(tenantId: string, connection: IntegrationConnection, requested?: string) {
    const channels = this.dependencies.configuration.listOrderChannels(tenantId);
    const configured = String(
      connection.configuration["orderChannelId"] ??
        connection.configuration["channelId"] ??
        requested ??
        "",
    );
    const channel = channels.find(
      (item) =>
        item.id === configured ||
        item.code === configured ||
        item.deliveryProviderConnectionId === connection.id,
    );
    if (!channel) throw new MappingError("Connection has no active Seramet order channel");
    return channel;
  }

  private async dispatchOutbound(
    adapter: ProviderAdapter,
    context: ProviderExecutionContext,
    eventType: string,
    resourceId: string,
    payload: unknown,
  ) {
    const capabilityMap: Record<
      string,
      { capability: ProviderCapability; run: (() => Promise<ProviderOperationResult>) | undefined }
    > = {
      ORDER_ACCEPTED: {
        capability: "ACCEPT_ORDER",
        run: adapter.acceptOrder
          ? () => {
              const input = payload as Record<string, unknown>;
              const estimatedReadyAt =
                typeof input["estimatedReadyAt"] === "string"
                  ? input["estimatedReadyAt"]
                  : undefined;
              const estimatedPrepMinutes = Number(input["estimatedPrepMinutes"]);
              const items = asExternalOrderItems(input["items"]);
              return adapter.acceptOrder!(resourceId, context.connection, context, {
                ...(estimatedReadyAt ? { estimatedReadyAt } : {}),
                ...(Number.isFinite(estimatedPrepMinutes) ? { estimatedPrepMinutes } : {}),
                ...(items.length ? { items } : {}),
                acceptedBy: "Seramet Integration Runtime",
              });
            }
          : undefined,
      },
      ORDER_REJECTED: {
        capability: "REJECT_ORDER",
        run: adapter.rejectOrder
          ? () =>
              adapter.rejectOrder!(
                resourceId,
                asRejectionReason((payload as Record<string, unknown>)?.["reason"]),
                context.connection,
                context,
              )
          : undefined,
      },
      ORDER_READY: {
        capability: "MARK_ORDER_READY",
        run: adapter.markOrderReady
          ? () => {
              const items = asExternalOrderItems((payload as Record<string, unknown>)?.["items"]);
              return adapter.markOrderReady!(resourceId, context, items.length ? { items } : {});
            }
          : undefined,
      },
      ORDER_CANCELLED: {
        capability: "CANCEL_ORDER",
        run: adapter.cancelOrder
          ? () =>
              adapter.cancelOrder!(
                resourceId,
                String((payload as Record<string, unknown>)?.["reason"] ?? "Cancelled"),
                context,
              )
          : undefined,
      },
      ITEM_AVAILABILITY: {
        capability: "SYNC_AVAILABILITY",
        run: adapter.syncAvailability
          ? () =>
              adapter.syncAvailability!(
                payload as Parameters<NonNullable<ProviderAdapter["syncAvailability"]>>[0],
                context.connection,
                context,
              )
          : undefined,
      },
      ITEM_PRICE: {
        capability: "SYNC_PRICES",
        run: adapter.updateItemPrice
          ? () =>
              adapter.updateItemPrice!(
                payload as Parameters<NonNullable<ProviderAdapter["updateItemPrice"]>>[0],
                context,
              )
          : undefined,
      },
      MENU_SYNC: {
        capability: "SYNC_MENU",
        run: adapter.syncMenu
          ? () =>
              adapter.syncMenu!(
                (payload as { menu: Parameters<NonNullable<ProviderAdapter["syncMenu"]>>[0] }).menu,
                context.connection,
                context,
              )
          : undefined,
      },
      ORDER_READY_TIME: {
        capability: "UPDATE_READY_TIME",
        run: adapter.updateReadyTime
          ? () =>
              adapter.updateReadyTime!(
                resourceId,
                (payload as { readyAt: string }).readyAt,
                context,
              )
          : undefined,
      },
      STORE_STATUS: {
        capability: "UPDATE_STORE_STATUS",
        run: adapter.setStoreStatus
          ? () =>
              adapter.setStoreStatus!(
                resourceId,
                (payload as { status: MarketplaceStoreStatus }).status,
                context,
                { resumeAt: (payload as { resumeAt?: string }).resumeAt },
              )
          : undefined,
      },
    };
    const operation = capabilityMap[eventType];
    if (
      !operation ||
      !adapter.definition.capabilities.includes(operation.capability) ||
      !operation.run
    )
      throw new UnsupportedCapabilityError(`Provider does not support outbound ${eventType}`);
    const result = await operation.run();
    if (!result.ok) throw resultToError(result);
    return result.value;
  }

  private async recordOutboundSuccess(
    record: import("@/integrations/runtime/models").IntegrationOutbox,
  ) {
    const stamp = new Date().toISOString();
    if (record.eventType === "ORDER_READY_TIME") {
      const mapping = await this.dependencies.repository.getMapping(
        record.tenantId,
        record.connectionId,
        "ORDER",
        record.resourceId,
      );
      const version = (record.payload as { readyVersion?: string }).readyVersion;
      if (
        !mapping ||
        (mapping.metadata["readyTimeOverride"] as { version?: string } | undefined)?.version !==
          version
      )
        return;
      const state = await this.dependencies.transactions.loadState(record.tenantId);
      const order = state.orders.find(
        (row) =>
          row.externalSource?.connectionId === record.connectionId &&
          row.externalSource.externalOrderId === record.resourceId,
      );
      if (order?.externalSource) {
        const readyAt = (record.payload as { readyAt: string }).readyAt;
        order.externalSource.estimatedReadyAt = readyAt;
        // A held scheduled order keeps the same prep gap before its new ready time.
        if (isScheduledHold(order)) shiftScheduledRelease(order.externalSource, readyAt);
        await this.dependencies.transactions.saveState(
          state,
          systemActor(record.tenantId, order.branchId!, order.branch),
          "Confirmed preparation time",
        );
        await this.dependencies.repository.replaceMapping(mapping, {
          ...mapping,
          metadata: { ...mapping.metadata, confirmedReadyVersion: version },
        });
      }
      return;
    }
    if (record.eventType === "STORE_STATUS") {
      const mapping = (
        await this.dependencies.repository.listMappings(record.tenantId, record.connectionId)
      ).find((row) => row.resourceType === "STORE" && row.externalId === record.resourceId);
      if (
        !mapping ||
        (mapping.metadata["storeOverride"] as { version?: string } | undefined)?.version !==
          (record.payload as { storeVersion?: string }).storeVersion
      )
        return;
      await this.dependencies.repository.replaceMapping(mapping, {
        ...mapping,
        syncStatus: "SYNCED",
        lastSyncedAt: stamp,
        lastError: undefined,
        metadata: {
          ...mapping.metadata,
          confirmedStoreStatus: (record.payload as { status: string }).status,
        },
      });
      return;
    }
    if (["ORDER_ACCEPTED", "ORDER_REJECTED"].includes(record.eventType)) {
      const branchId =
        record.branchId ??
        this.requireTenantConnection(record.tenantId, record.connectionId).branchId;
      if (!branchId) throw new MappingError("Confirmed marketplace order has no branch");
      // A till may save while the app answers, so the answer goes onto the newest records.
      const answered = await commitOnLatest(
        this.dependencies.transactions,
        record.tenantId,
        (state) => {
          const next = this.withConfirmedDecision(state, record, stamp);
          return next
            ? { state: next, value: next.orders.find((row) => answers(row, record)) }
            : { value: undefined };
        },
        systemActor(
          record.tenantId,
          branchId,
          this.dependencies.configuration.getBranch(record.tenantId, branchId).name,
        ),
        `Confirmed marketplace ${record.eventType}`,
      );
      // The app's "cook it now" notice came before staff accepted, so it is answered now.
      const source = answered?.externalSource;
      if (
        record.eventType === "ORDER_ACCEPTED" &&
        !repeatsAcceptance(record) &&
        source?.isScheduled &&
        source.metadata["preparationNoticeAt"]
      )
        await this.queuePreparationAcceptance(record.tenantId, record.connectionId, answered!);
      return;
    }
    if (record.eventType === "MENU_SYNC") {
      const menu = (
        record.payload as {
          menu?: import("@/integrations/marketplace/types").NormalizedMarketplaceMenu;
        }
      ).menu;
      if (!menu) return;
      const mappings = await this.dependencies.repository.listMappings(
        record.tenantId,
        record.connectionId,
      );
      const confirmed = new Map<string, Set<DishChange>>();
      for (const item of menu.items) {
        const mapping = mappings.find(
          (candidate) =>
            candidate.resourceType === "ITEM" && candidate.internalId === item.internalId,
        );
        if (!mapping) continue;
        const hash = await itemSyncHash(item);
        const availability = mapping.metadata["availabilityOverride"] as
          { available: boolean; version: string } | undefined;
        const price = mapping.metadata["priceOverride"] as
          { price: number; version: string } | undefined;
        const availabilityMatches = !availability || availability.available === item.available;
        const priceMatches = !price || price.price === item.price;
        const sent = new Set<DishChange>();
        if (availabilityMatches) sent.add("availability");
        if (priceMatches) sent.add("price");
        if (sent.size) confirmed.set(mapping.externalId, sent);
        const { lastError: _lastError, ...mappingWithoutError } = mapping;
        await this.dependencies.repository.replaceMapping(mapping, {
          ...mappingWithoutError,
          syncStatus: availabilityMatches && priceMatches ? "SYNCED" : "PENDING",
          lastSyncedAt: stamp,
          lastInternalHash: hash,
          lastExternalHash: hash,
          lastSyncedHash: hash,
          metadata: {
            ...mapping.metadata,
            lastSyncedSnapshot: marketplaceItemSnapshot(item),
            lastAvailabilitySync: {
              available: item.available,
              quantityAvailable: item.quantityAvailable,
              availabilityVersion: availabilityMatches ? availability?.version : undefined,
            },
            confirmedPriceVersion: priceMatches
              ? price?.version
              : mapping.metadata["confirmedPriceVersion"],
            pendingSnapshot: undefined,
          },
          updatedAt: stamp,
        });
      }
      await this.closeAnsweredDishLetters(record, confirmed, "The published menu carried it");
      return;
    }
    if (record.eventType === "ITEM_AVAILABILITY" || record.eventType === "ITEM_PRICE") {
      const mapping = (
        await this.dependencies.repository.listMappings(record.tenantId, record.connectionId)
      ).find(
        (candidate) =>
          candidate.resourceType === record.resourceType &&
          candidate.externalId === record.resourceId,
      );
      if (!mapping) return;
      const payloadVersion = (record.payload as { availabilityVersion?: string })
        .availabilityVersion;
      const currentVersion = (
        mapping.metadata["availabilityOverride"] as { version?: string } | undefined
      )?.version;
      if (record.eventType === "ITEM_AVAILABILITY" && currentVersion !== payloadVersion) return;
      if (
        record.eventType === "ITEM_PRICE" &&
        (mapping.metadata["priceOverride"] as { version?: string } | undefined)?.version !==
          (record.payload as { priceVersion?: string }).priceVersion
      )
        return;
      const { lastError: _lastError, ...mappingWithoutError } = mapping;
      await this.dependencies.repository.replaceMapping(mapping, {
        ...mappingWithoutError,
        syncStatus: "SYNCED",
        lastSyncedAt: stamp,
        metadata: {
          ...mapping.metadata,
          ...(record.eventType === "ITEM_AVAILABILITY"
            ? { lastAvailabilitySync: record.payload, ...withoutDishResend("availability") }
            : {
                lastPriceSync: record.payload,
                confirmedPriceVersion: (record.payload as { priceVersion?: string }).priceVersion,
                ...withoutDishResend("price"),
              }),
          lastIncrementalSync: record.payload,
        },
        updatedAt: stamp,
      });
      await this.closeAnsweredDishLetters(
        record,
        new Map([[record.resourceId, new Set([dishChangeOf(record.eventType)])]]),
        "Sent again and confirmed by the app",
      );
    }
  }

  /**
   * Closes "the app did not take an update" warnings that a later confirmed send has answered:
   * the app now holds that dish's current stock or price. Bookkeeping only, so a failure here
   * never turns the confirmed send into a retry.
   */
  private async closeAnsweredDishLetters(
    record: IntegrationOutbox,
    confirmed: ReadonlyMap<string, ReadonlySet<DishChange>>,
    reason: string,
  ) {
    if (!confirmed.size) return;
    try {
      const letters = answeredDishLetters(
        await this.dependencies.repository.listOpenOutboxDeadLetters(
          record.tenantId,
          record.connectionId,
        ),
        confirmed,
      );
      const stamp = new Date().toISOString();
      for (const letter of letters)
        await this.dependencies.repository.updateDeadLetter(record.tenantId, letter.id, {
          status: "RESOLVED",
          resolvedAt: stamp,
          resolvedBy: "system:integration-sync",
          resolutionReason: reason,
        });
    } catch {
      // The warning stays open; the next confirmed send of the dish closes it.
    }
  }

  /** The order once its app has confirmed the restaurant's answer; nothing when it isn't here. */
  private withConfirmedDecision(
    state: TransactionState,
    record: IntegrationOutbox,
    stamp: string,
  ): TransactionState | undefined {
    const order = state.orders.find((row) => answers(row, record));
    if (!order?.externalSource) {
      if (
        record.eventType === "ORDER_REJECTED" ||
        !(record.payload as Record<string, unknown>)?.["decisionKey"]
      )
        return undefined;
      throw new IntegrationValidationError("Confirmed marketplace order is missing locally");
    }
    if (record.eventType === "ORDER_ACCEPTED" && repeatsAcceptance(record)) {
      // The second acceptance of a scheduled order: the order itself was settled by the first.
      if (order.externalSource.metadata["preparationAcceptanceConfirmedAt"]) return undefined;
      order.externalSource.metadata["preparationAcceptanceConfirmedAt"] = stamp;
      return state;
    }
    const payload = record.payload as Record<string, unknown>;
    let next = state;
    if (record.eventType === "ORDER_ACCEPTED") {
      if (order.status === "CANCELLED")
        throw new IntegrationValidationError(
          "Provider accepted an order cancelled locally. Resolve the conflict without replaying acceptance.",
        );
      order.externalSource.metadata["acceptanceConfirmedAt"] ??= stamp;
      order.externalSource.acceptedAt ??= stamp;
      if (typeof payload["estimatedReadyAt"] === "string")
        order.externalSource.estimatedReadyAt = payload["estimatedReadyAt"];
      const pending = order.externalSource.metadata["pendingMarketplaceFinancials"] as
        | {
            platformExpectedAmount: number;
            cashAmountDue: number;
            merchantCashPortion: number;
            marketplaceFeeDue: number;
            unclassifiedCashDue: number;
            collectionMode: string;
            externallyPaid: boolean;
            providerPaymentReference?: string;
            charges: NonNullable<NormalizedExternalOrder["charges"]>;
          }
        | undefined;
      if (pending) {
        // Booked when staff send the order from the cart to the kitchen (see
        // accepted-order-booking), so they can still change its items first.
        const connection = this.requireTenantConnection(record.tenantId, record.connectionId);
        const config = parseMarketplaceConnectionConfig(connection.configuration);
        const booking: MarketplaceBooking = {
          connectionId: record.connectionId,
          providerId: record.providerId,
          externalOrderId: record.resourceId,
          currency: this.dependencies.configuration.getTenant(record.tenantId).defaultCurrency,
          receivableAccount:
            pending.externallyPaid || pending.cashAmountDue > 0
              ? this.marketplaceReceivableAccount(
                  record.tenantId,
                  config.settlementAccountId,
                  config.externalPaymentMethodId,
                )
              : "",
          cashDueAccounts: (connection.configuration["cashDueAccounts"] ?? {}) as Record<
            string,
            string
          >,
        };
        const waiting = next.orders.find((row) => row.id === order.id);
        if (waiting?.externalSource) waiting.externalSource.metadata[BOOKING_KEY] = booking;
      }
      if (
        order.status === "HELD" &&
        (!order.externalSource.scheduledReleaseAt ||
          Date.parse(order.externalSource.scheduledReleaseAt) <= Date.now())
      ) {
        // Into the till's cart, not the kitchen: staff send it once any change is made.
        next = TransactionEngine.releaseHeldOrder(
          next,
          order.id,
          String(payload["actorId"] ?? "Marketplace"),
        );
      }
    } else if (order.status !== "CANCELLED") {
      next = TransactionEngine.cancelOrder(next, order.id, {
        user: String(payload["actorId"] ?? "Marketplace"),
        reason: String(payload["reasonDetail"] ?? payload["reason"] ?? "Rejected by marketplace"),
        affectedItems: order.lines.map((line) => line.id),
      });
    }
    return next;
  }

  private async recordOutboundFailure(
    record: import("@/integrations/runtime/models").IntegrationOutbox,
    error: string,
    temporary: boolean,
  ) {
    const mappings = await this.dependencies.repository.listMappings(
      record.tenantId,
      record.connectionId,
    );
    const affected =
      record.eventType === "MENU_SYNC"
        ? mappings.filter((mapping) => mapping.resourceType === "ITEM")
        : mappings.filter(
            (mapping) =>
              mapping.resourceType === record.resourceType &&
              mapping.externalId === record.resourceId,
          );
    for (const mapping of affected) {
      if (
        record.eventType === "ITEM_PRICE" &&
        (mapping.metadata["priceOverride"] as { version?: string } | undefined)?.version !==
          (record.payload as { priceVersion?: string }).priceVersion
      )
        continue;
      if (
        record.eventType === "STORE_STATUS" &&
        (mapping.metadata["storeOverride"] as { version?: string } | undefined)?.version !==
          (record.payload as { storeVersion?: string }).storeVersion
      )
        continue;
      if (record.eventType === "ITEM_AVAILABILITY") {
        const expected = (record.payload as { availabilityVersion?: string }).availabilityVersion;
        const current = (
          mapping.metadata["availabilityOverride"] as { version?: string } | undefined
        )?.version;
        if (expected !== current) continue;
      }
      await this.dependencies.repository.replaceMapping(mapping, {
        ...mapping,
        syncStatus: "FAILED",
        lastError: error,
        updatedAt: new Date().toISOString(),
        metadata: {
          ...mapping.metadata,
          ...(record.eventType === "ITEM_AVAILABILITY"
            ? afterFailedDish(
                mapping,
                "availability",
                (record.payload as { availabilityVersion?: string }).availabilityVersion ?? "",
                temporary,
              )
            : record.eventType === "ITEM_PRICE"
              ? afterFailedDish(
                  mapping,
                  "price",
                  (record.payload as { priceVersion?: string }).priceVersion ?? "",
                  temporary,
                )
              : {}),
        },
      });
    }
  }

  private async deadLetterEvent(event: IntegrationEvent, error: string, attemptCount: number) {
    // The letter is written first: if the status write then fails, the event is still
    // recoverable and staff can already see the failure.
    const letter: IntegrationDeadLetter = {
      id: crypto.randomUUID(),
      tenantId: event.tenantId,
      ...(event.branchId ? { branchId: event.branchId } : {}),
      connectionId: event.connectionId,
      providerId: event.providerId,
      sourceType: "EVENT",
      sourceId: event.id,
      originalPayload: event.payload,
      error,
      attemptCount,
      correlationId: event.correlationId,
      status: "OPEN",
      createdAt: new Date().toISOString(),
    };
    await this.dependencies.repository.appendDeadLetter(letter);
    await this.events.updateStatus(event.tenantId, event.id, {
      status: "DEAD_LETTER",
      lastError: error,
      attemptCount,
    });
  }
}

/** Longer than every attempt at sending one answer takes, with its pauses. */
const ABANDONED_ANSWER_MS = 3 * 60_000;
/** Attempts for one inbound event before a temporary failure is dead-lettered. */
export const INBOUND_MAX_ATTEMPTS = 5;
/**
 * A claim not finished within this time is treated as abandoned (worker stopped mid-attempt).
 * It is far longer than one attempt can run in a Worker. If an attempt ever did outlive it, the
 * database's unique index on (connection, external order id) still stops a second POS order,
 * and the stale attempt's failure handling is fenced by its claim token.
 */
export const INBOUND_CLAIM_LEASE_MS = 5 * 60_000;
/** The recovery sweep leaves inbound events older than this to staff replay. */
export const INBOUND_RECOVERY_WINDOW_MS = 24 * 60 * 60_000;

/** An order the app lists this soon after it was placed is left for its own notice. */
export const MARKETPLACE_SWEEP_GRACE_MS = 2 * 60_000;

function storeExecutionContext(
  connection: IntegrationConnection,
  externalStoreId: string,
  credentials: Record<string, string>,
): ProviderExecutionContext {
  return {
    connection: {
      ...connection,
      configuration: { ...connection.configuration, externalStoreId },
    },
    credentials,
    correlationId: crypto.randomUUID(),
  };
}
const inboundOrderEventTypes: string[] = ["ORDER_CREATED", "ORDER_UPDATED", "ORDER_CANCELLED"];

function managedInboundEvent(connection: IntegrationConnection, eventType: string) {
  return (
    inboundOrderEventTypes.includes(eventType) ||
    (connection.providerId === "provider-daraja" &&
      [
        "PAYMENT_CONFIRMED",
        "PAYMENT_FAILED",
        "ACCOUNT_BALANCE_RESULT",
        "MPESA_ORGANIZATION_RESULT",
      ].includes(eventType))
  );
}

/** Re-parse the previously authenticated durable callback. Recheck its identity to avoid
 * replaying a different payment or a corrupted payload. Never initiate a new STK request. */
async function storedInboundEvent(
  event: IntegrationEvent,
  adapter: ProviderAdapter,
  connection: IntegrationConnection,
  credentials: Record<string, string>,
): Promise<ParsedProviderEvent> {
  if (inboundOrderEventTypes.includes(event.eventType)) return storedOrderEvent(event, adapter);
  if (!adapter.parseWebhook)
    throw new IntegrationValidationError("Stored M-Pesa callback cannot be parsed");
  const parsed = await adapter.parseWebhook({
    rawBody: new TextEncoder().encode(JSON.stringify(event.payload)),
    headers: {},
    connection,
    credentials,
    payload: event.payload,
  });
  if (!parsed.ok) throw resultToError(parsed);
  if (
    parsed.value.eventType !== event.eventType ||
    parsed.value.providerEventId !== event.providerEventId ||
    parsed.value.externalResourceId !== event.externalResourceId
  )
    throw new IntegrationValidationError("Stored M-Pesa callback identity changed");
  return parsed.value;
}

/**
 * Backoff for inbound retries: 30 s, 1, 2 and 4 minutes. Marketplaces cancel an order nobody
 * accepts within minutes, so every retry lands well inside that window. A provider's
 * Retry-After is always honoured in full.
 */
export function inboundRetryDelayMs(attempt: number, retryAfterMs?: number) {
  const backoff = Math.min(4 * 60_000, 30_000 * 2 ** Math.max(0, attempt - 1));
  return Math.max(backoff, retryAfterMs ?? 0);
}

/** Rebuilds a stored order event so a retry or replay runs exactly as the webhook did. */
function storedOrderEvent(event: IntegrationEvent, adapter: ProviderAdapter): ParsedProviderEvent {
  const payload =
    event.payload && typeof event.payload === "object"
      ? (event.payload as Record<string, unknown>)
      : {};
  const carriesOrder =
    (typeof payload["order"] === "object" && payload["order"] !== null) ||
    Array.isArray(payload["items"]) ||
    Array.isArray(payload["cart"]);
  const requiresOrderFetch =
    event.requiresOrderFetch ??
    (["ORDER_CREATED", "ORDER_UPDATED"].includes(event.eventType) &&
      Boolean(adapter.getOrder) &&
      Boolean(event.externalResourceId) &&
      !carriesOrder);
  return {
    eventType: event.eventType as ParsedProviderEvent["eventType"],
    ...(event.providerEventId ? { providerEventId: event.providerEventId } : {}),
    ...(event.externalResourceId ? { externalResourceId: event.externalResourceId } : {}),
    payload: event.payload,
    ...(requiresOrderFetch ? { requiresOrderFetch: true } : {}),
  };
}

/** Limits on a busy-mode request Seramet sends; the app may allow less. */
export const BUSY_MODE_MAX_EXTRA_MINUTES = 120;
export const BUSY_MODE_MAX_DURATION_MINUTES = 12 * 60;
/** How long a busy mode change holds the store before another may be sent. */
const BUSY_MODE_REQUEST_HOLD_MS = 60_000;
/** How many finished busy mode presses are remembered, so a retried press is not sent twice. */
const BUSY_MODE_KEYS_KEPT = 10;
type BusyModeRecord = { extraMinutes: number; until: string; actorId: string; setAt: string };
type BusyModeRequest = { key: string; at: string };

/** Order states that mean no food is wanted. Uber spells it with one L. */
const DECLINED = ["REJECTED", "DENIED", "CANCELLED", "CANCELED"];

function resultToError(result: Exclude<ProviderOperationResult, { ok: true }>) {
  return new IntegrationError(
    result.message,
    result.code,
    result.retryable ?? ["RATE_LIMITED", "TIMEOUT", "PROVIDER_UNAVAILABLE"].includes(result.code),
    result.code === "RATE_LIMITED"
      ? 429
      : result.code === "AUTHENTICATION"
        ? 401
        : result.code === "AUTHORIZATION"
          ? 403
          : 424,
    result.retryAfterMs,
  );
}
function lowerCaseHeaders(headers: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
}
function asUnmappedPolicy(value: unknown): UnmappedItemPolicy {
  return value === "MANAGER_REVIEW" || value === "USE_EXTERNAL_DESCRIPTION" ? value : "AUTO_REJECT";
}
function asAcceptancePolicy(value: unknown): OrderAcceptancePolicy {
  return value === "AUTO_ACCEPT_VALID" || value === "AUTO_ACCEPT_ALL_MAPPED" ? value : "MANUAL";
}
function asRejectionReason(value: unknown) {
  const allowed = [
    "ITEM_UNAVAILABLE",
    "STORE_CLOSED",
    "ITEM_MAPPING_ERROR",
    "PRICE_MISMATCH",
    "INVALID_ORDER",
    "CAPACITY",
    "TECHNICAL_FAILURE",
    "OTHER",
  ] as const;
  return typeof value === "string" && allowed.includes(value as (typeof allowed)[number])
    ? (value as (typeof allowed)[number])
    : ("OTHER" as const);
}
export function validateOrderTotals(order: NormalizedExternalOrder) {
  if (!order.items.length) throw new IntegrationValidationError("Order contains no items");
  if (
    order.items.some(
      (item) =>
        !Number.isFinite(item.quantity) ||
        item.quantity <= 0 ||
        !Number.isFinite(item.unitPrice) ||
        item.unitPrice < 0 ||
        !Number.isFinite(item.total),
    )
  )
    throw new IntegrationValidationError("Order contains invalid quantities or prices");
  const itemTotal = order.items.reduce((sum, item) => sum + item.total, 0);
  if (Math.abs(itemTotal - order.pricing.subtotal) > 1)
    throw new IntegrationValidationError("Provider order subtotal does not match its items");
  const expectedTotal =
    order.pricing.subtotal -
    order.pricing.discounts +
    order.pricing.taxes +
    (order.pricing.deliveryFee ?? 0) +
    (order.pricing.serviceFee ?? 0) +
    (order.pricing.tip ?? 0);
  if (Math.abs(expectedTotal - order.pricing.total) > 1) {
    // Amounts only, so the failed event shows which provider charge was not accounted for.
    const providerCharges = order.fulfilmentMetadata?.["providerCharges"];
    throw new IntegrationValidationError(
      `Provider order total is inconsistent: expected ${expectedTotal} from ${JSON.stringify(
        order.pricing,
      )}, provider total ${order.pricing.total}` +
        (providerCharges ? `; provider charges ${JSON.stringify(providerCharges)}` : ""),
    );
  }
}
function marketplaceFinancials(order: NormalizedExternalOrder, charge?: DeliveryCharge) {
  // Fees are not the restaurant's food sales, whether or not one is for the delivery.
  const feesApart = Boolean(charge) || Boolean(order.pricing.fees && order.pricing.serviceFee);
  const nonTaxRevenue =
    order.pricing.subtotal +
    (order.pricing.deliveryFee ?? 0) +
    (order.pricing.serviceFee ?? 0) +
    (order.pricing.tip ?? 0);
  return {
    subtotal: nonTaxRevenue,
    tax: order.pricing.taxes,
    total: nonTaxRevenue + order.pricing.taxes,
    ...(feesApart
      ? {
          financialComponents: {
            version: 1 as const,
            currency: order.currency,
            grossSalesMinor: parseMajorAmount(
              order.pricing.subtotal + (order.pricing.tip ?? 0),
              order.currency,
            ),
            discountsMinor: 0,
            netSalesMinor: parseMajorAmount(
              order.pricing.subtotal + (order.pricing.tip ?? 0),
              order.currency,
            ),
            serviceChargeMinor: parseMajorAmount(order.pricing.serviceFee ?? 0, order.currency),
            deliveryChargeMinor: charge?.amountMinor ?? 0,
            deliveryPayableMinor: charge?.beneficiary === "RIDER" ? charge.amountMinor : 0,
            taxMinor: parseMajorAmount(order.pricing.taxes, order.currency),
            totalMinor: parseMajorAmount(nonTaxRevenue + order.pricing.taxes, order.currency),
          },
        }
      : {}),
  };
}
function estimatePrepMinutes(
  lines: TransactionLine[],
  config: ReturnType<typeof parseMarketplaceConnectionConfig>,
  mappedItems: Array<{ internalItemId?: string; quantity: number }>,
) {
  const configuredItemMinutes = mappedItems.map(
    (item) => config.defaultPrepMinutes + Math.max(0, item.quantity - 1) * 2,
  );
  const stationCount = new Set(lines.map((line) => line.productionStation).filter(Boolean)).size;
  return Math.min(
    config.maximumPrepMinutes,
    Math.max(config.defaultPrepMinutes, ...configuredItemMinutes) +
      Math.max(0, stationCount - 1) * 2,
  );
}
function extractCancellationReason(payload: unknown) {
  if (!payload || typeof payload !== "object") return "Provider cancellation";
  const record = payload as Record<string, unknown>;
  const direct = record["reason"] ?? record["cancellation_reason"] ?? record["message"];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  if (direct && typeof direct === "object") {
    const info = (direct as Record<string, unknown>)["info"];
    if (typeof info === "string" && info.trim()) return info.trim();
  }
  return "Provider cancellation";
}
function contextMapping(
  preview: import("@/integrations/marketplace/types").MarketplaceSyncPreview,
  internalId: string,
) {
  return preview.operations.find((operation) => operation.internalId === internalId);
}
function asExternalOrderItems(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const externalItemId = row["externalItemId"];
    const quantity = Number(row["quantity"]);
    return typeof externalItemId === "string" && Number.isFinite(quantity) && quantity > 0
      ? [{ externalItemId, quantity }]
      : [];
  });
}
const answers = (order: TransactionOrder, record: IntegrationOutbox) =>
  order.externalSource?.connectionId === record.connectionId &&
  order.externalSource.externalOrderId === record.resourceId;
const repeatsAcceptance = (record: IntegrationOutbox) =>
  (record.payload as { repeatAcceptance?: unknown } | undefined)?.repeatAcceptance === true;

function systemActor(tenantId: string, branchId: string, branch: string) {
  return {
    id: "integration-runtime",
    name: "Integration Runtime",
    tenantId,
    roleIds: ["system-integration"],
    permissions: allPermissionCodes,
    assignedBranchIds: [branchId],
    assignedBranches: [{ id: branchId, name: branch }],
    branchScope: { type: "BRANCH" as const, branchId },
    branchId,
    role: "Integration Runtime",
    branch,
  };
}

/**
 * A Paybill account number or QR reference names the bill being paid. Link it to that bill's open
 * request only when the reference and the exact amount both agree.
 */
function openIntentForReference(
  state: TransactionState,
  tenantId: string,
  connection: IntegrationConnection,
  parsed: ParsedProviderEvent,
) {
  const typed = normalizedReference(parsed.merchantReference);
  if (typed.length < 4 || parsed.amountMinor === undefined) return undefined;
  const candidates = (state.paymentOperations?.intents ?? []).filter((intent) => {
    if (
      intent.tenantId !== tenantId ||
      intent.providerConnectionId !== connection.id ||
      (connection.branchId && intent.branchId !== connection.branchId) ||
      intent.currency !== parsed.currency
    )
      return false;
    if (!["CREATED", "PENDING", "AWAITING_CUSTOMER", "PROCESSING"].includes(intent.status))
      return false;
    if (intent.amountRequestedMinor !== parsed.amountMinor) return false;
    const merchantReference = intent.metadata["merchantReference"];
    return [
      typeof merchantReference === "string" ? merchantReference : "",
      intent.invoiceIds[0] ?? "",
      intent.id,
    ].some((reference) => {
      const known = normalizedReference(reference);
      return known.length >= typed.length && known.endsWith(typed);
    });
  });
  return candidates.length === 1 ? candidates[0] : undefined;
}

function normalizedReference(value: string | undefined) {
  return (value ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

type MenuRouting = { productionStation: string; category: string };

/**
 * A marketplace line follows its menu item's station and category. An item the menu does not
 * know goes to the connection's chosen station, else the branch kitchen.
 */
export function marketplaceLineRouting(
  menuItem: MenuRouting | undefined,
  fallbackStationId: string | undefined,
): MenuRouting {
  const fallback = fallbackStationId?.trim() || "KITCHEN";
  if (!menuItem) return { productionStation: fallback, category: "External order" };
  return {
    productionStation: menuItem.productionStation.trim() || fallback,
    category: menuItem.category.trim() || "External order",
  };
}
