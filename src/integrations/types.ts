import type {
  IntegrationConnection,
  ProviderCapability,
  ProviderDefinition,
} from "@/platform/types";
import type {
  MarketplaceRejectionReason,
  MarketplaceStoreStatus,
  NormalizedMarketplaceMenu,
} from "@/integrations/marketplace/types";
import type { MarketplaceChargeType } from "@/lib/transaction-engine";

export type IntegrationEnvironment = "SANDBOX" | "PRODUCTION";
export type IntegrationDirection = "INBOUND" | "OUTBOUND";
export type IntegrationEventStatus =
  | "RECEIVED"
  | "QUEUED"
  | "PROCESSING"
  | "PROCESSED"
  | "IGNORED"
  | "MAPPING_REQUIRED"
  | "RETRY_PENDING"
  | "FAILED"
  | "DEAD_LETTER";

export type NormalizedProviderEventType =
  | "ORDER_CREATED"
  | "ORDER_UPDATED"
  | "ORDER_CANCELLED"
  | "ORDER_RELEASED"
  | "ORDER_READY_REQUESTED"
  | "STORE_CONNECTED"
  | "STORE_DISCONNECTED"
  | "STORE_STATUS_CHANGED"
  | "MENU_SYNC_REQUESTED"
  | "MENU_SYNC_COMPLETED"
  | "MENU_SYNC_FAILED"
  | "PAYMENT_CONFIRMED"
  | "PAYMENT_FAILED"
  | "REFUND_CONFIRMED"
  | "ACCOUNT_BALANCE_RESULT"
  | "MPESA_ORGANIZATION_RESULT"
  | "UNKNOWN";

export type ProviderHealth = {
  status: "HEALTHY" | "DEGRADED" | "OFFLINE" | "AUTH_ERROR" | "CONFIG_REQUIRED";
  checkedAt: string;
  message: string;
  metadata?: Record<string, unknown>;
};

export type ProviderCredentials = Record<string, string>;

export type ProviderWebhookRequest = {
  rawBody: Uint8Array;
  headers: Record<string, string>;
  connection: IntegrationConnection;
  credentials: ProviderCredentials;
  payload?: unknown;
  providedSecret?: string;
};

export type ParsedProviderEvent = {
  providerEventId?: string | undefined;
  eventType: NormalizedProviderEventType;
  externalResourceId?: string | undefined;
  externalStoreId?: string | undefined;
  occurredAt?: string | undefined;
  payload: unknown;
  requiresOrderFetch?: boolean;
  requiresPaymentFetch?: boolean;
  amountMinor?: number;
  currency?: string;
  providerTransactionId?: string;
  merchantReference?: string;
  // Money the customer sent without a Seramet request (e.g. typed a till number). It is kept as
  // an unallocated collection for reconciliation instead of being rejected.
  directPayment?: { customerReference?: string; payerName?: string };
  failureReason?: string;
};

export type NormalizedPaymentProviderStatus = {
  providerTransactionId: string;
  merchantReference: string;
  status: "PENDING" | "CONFIRMED" | "FAILED" | "REVERSED" | "INVALID";
  amountMinor: number;
  currency: string;
  paymentMethodDescription?: string;
  confirmationCode?: string;
  // Plain-language reason a payment did not complete, for the cashier.
  failureReason?: string;
  occurredAt?: string;
  raw: unknown;
};

export type NormalizedExternalOrder = {
  providerOrderId: string;
  connectionId: string;
  externalStoreId: string;
  branchId?: string;
  channelId?: string;
  orderType: "DELIVERY" | "PICKUP" | "DINE_IN" | "OTHER";
  createdAt: string;
  /** When the customer wants it: the delivery time, or the pickup time for pickup orders. */
  scheduledFor?: string;
  /** The end of the time slot the customer chose, where the app gives one. */
  scheduledUntil?: string;
  /** When the app wants the food ready for its rider, where the app says so. */
  scheduledReadyAt?: string;
  /** When the app expects an order that isn't scheduled to be ready. */
  estimatedReadyAt?: string;
  /** When the app expects it at the customer's door, where the app says so. */
  deliverBy?: string;
  /** Whether the customer wants cutlery and the like; absent when the app doesn't say. */
  disposableItems?: boolean;
  currency: string;
  customer: {
    externalCustomerId?: string;
    name?: string;
    phone?: string;
    phoneCode?: string;
    /** Their first order, where the app says so. */
    isNew?: boolean;
    notes?: string;
  };
  delivery: {
    type: "PROVIDER" | "RESTAURANT" | "PICKUP" | "NONE";
    address?: string;
    /** Separate provider-supplied lines, including the building and street. */
    addressLines?: string[];
    /** False when only a place ID or partial address was supplied. */
    addressIsComplete?: boolean;
    doorNumber?: string;
    /** Opens the address on a map, where the app sends a place instead of a written address. */
    mapUrl?: string;
    /** How the customer wants to receive it, such as "Deliver to door". */
    handover?: string;
    instructions?: string;
    /** Opens this delivery in the app on the restaurant's rider's phone. */
    trackingUrl?: string;
    coordinates?: { latitude: number; longitude: number };
    providerManaged: boolean;
    rider?: { externalId?: string; name?: string; phone?: string };
  };
  items: Array<{
    externalItemId: string;
    internalItemId?: string;
    /**
     * The Seramet product id the provider echoes back for items Seramet published (Uber
     * `external_data`). A hint only: used when no item mapping exists and the id names a live
     * product of the order's branch.
     */
    publishedInternalId?: string;
    name: string;
    quantity: number;
    unitPrice: number;
    total: number;
    modifiers: Array<{
      externalModifierId: string;
      internalModifierId?: string;
      /** The choice's Seramet id, echoed back like the item's. */
      publishedInternalId?: string;
      /** What was being chosen, such as "Side choice". */
      groupName?: string;
      name: string;
      quantity: number;
      unitPrice: number;
    }>;
    notes?: string;
  }>;
  pricing: {
    subtotal: number;
    discounts: number;
    taxes: number;
    deliveryFee?: number;
    /** Every fee that isn't for the delivery, added up. */
    serviceFee?: number;
    /** Each fee the customer was charged, by the app's own name for it. */
    fees?: Array<{ label: string; amount: number }>;
    /** Everything the customer paid, with fees the app keeps for itself. */
    customerPaid?: number;
    tip?: number;
    total: number;
  };
  payment: {
    externallyPaid: boolean;
    providerPaymentReference?: string;
    amountPaid?: number;
    collectionMode?: "PLATFORM_PREPAID" | "CASH_DUE" | "DIGITAL_DUE" | "MIXED";
    collector?: "MARKETPLACE" | "RESTAURANT" | "RIDER" | "CUSTOMER_DIRECT";
    platformCollectedAmount?: number;
    cashAmountDue?: number;
    marketplaceFeeDueToProvider?: number;
  };
  charges?: Array<{
    type: MarketplaceChargeType;
    description: string;
    amount: number;
    taxAmount?: number;
    currency: string;
    source: "PROVIDER_ORDER";
    externalReference?: string;
    metadata: Record<string, unknown>;
  }>;
  providerStatus?: string;
  fulfilmentMetadata?: Record<string, unknown>;
  specialInstructions?: string;
  rawExternalReference?: string;
};

export type ProviderOperationResult<T = unknown> =
  | { ok: true; value: T; providerReference?: string; responseMetadata?: Record<string, unknown> }
  | {
      ok: false;
      code:
        | "NOT_CONFIGURED"
        | "UNSUPPORTED"
        | "SPEC_REQUIRED"
        | "AUTHENTICATION"
        | "AUTHORIZATION"
        | "VALIDATION"
        | "MAPPING"
        | "RATE_LIMITED"
        | "TIMEOUT"
        | "PROVIDER_UNAVAILABLE"
        | "PROVIDER_ERROR";
      message: string;
      retryable?: boolean;
      retryAfterMs?: number;
    };

export type ProviderExecutionContext = {
  tenantCurrency?: string;
  connection: IntegrationConnection;
  credentials: ProviderCredentials;
  correlationId: string;
  signal?: AbortSignal;
};

export type RecoverableExternalOrder = {
  externalOrderId: string;
  providerEventId?: string;
  placedAt?: string;
  payload?: unknown;
};

/** Busy mode: this much extra preparation time, for this long. */
export type StorePrepDelay = { extraMinutes: number; durationMinutes: number };

/** A marketplace's own view of whether a store takes orders, in words staff can act on. */
export type ProviderStoreAvailability = {
  online: boolean;
  /** The app's own reason code, kept for support. Staff see `reason`. */
  reasonCode?: string;
  reason?: string;
  /** When the app expects the store back online. */
  offlineUntil?: string;
};

export type ProviderAdapter = {
  definition: ProviderDefinition;
  healthCheck: (
    connection: IntegrationConnection,
    context?: ProviderExecutionContext,
  ) => Promise<ProviderHealth>;
  verifyWebhook?: (request: ProviderWebhookRequest) => Promise<boolean> | boolean;
  parseWebhook?: (
    request: ProviderWebhookRequest,
  ) => Promise<ProviderOperationResult<ParsedProviderEvent>>;
  normalizeIncomingOrder?: (
    payload: unknown,
    connection: IntegrationConnection,
    context?: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult<NormalizedExternalOrder>>;
  getOrder?: (
    externalOrderId: string,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult<unknown>>;
  /**
   * True when this order webhook is the provider's "now cook it" notice for an order that was
   * first sent as a scheduled order. Uber wants such an order accepted on both notices.
   */
  isScheduledOrderDueNotice?: (webhookPayload: unknown) => boolean;
  recoverActiveOrders?: (
    externalStoreId: string,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult<RecoverableExternalOrder[]>>;
  acceptOrder?: (
    externalOrderId: string,
    connection: IntegrationConnection,
    context?: ProviderExecutionContext,
    input?: {
      estimatedReadyAt?: string;
      estimatedPrepMinutes?: number;
      acceptedBy?: string;
      items?: Array<{ externalItemId: string; quantity: number }>;
    },
  ) => Promise<ProviderOperationResult>;
  rejectOrder?: (
    externalOrderId: string,
    reason: MarketplaceRejectionReason,
    connection: IntegrationConnection,
    context?: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  cancelOrder?: (
    externalOrderId: string,
    reason: string,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  markOrderReady?: (
    externalOrderId: string,
    context: ProviderExecutionContext,
    input?: { items?: Array<{ externalItemId: string; quantity: number }> },
  ) => Promise<ProviderOperationResult>;
  updateReadyTime?: (
    externalOrderId: string,
    readyAt: string,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  updateStatus?: (
    externalOrderId: string,
    status: string,
    connection: IntegrationConnection,
    context?: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  getStores?: (context: ProviderExecutionContext) => Promise<ProviderOperationResult<unknown[]>>;
  getStoreStatus?: (
    externalStoreId: string,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  /**
   * Busy mode: extra preparation time on the app for a while, without taking the store offline.
   * `null` ends it early.
   */
  setStorePrepDelay?: (
    externalStoreId: string,
    delay: StorePrepDelay | null,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  /** The store's status as the app itself sees it, whoever changed it. */
  getStoreAvailability?: (
    externalStoreId: string,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult<ProviderStoreAvailability>>;
  setStoreStatus?: (
    externalStoreId: string,
    status: MarketplaceStoreStatus,
    context: ProviderExecutionContext,
    options?: { resumeAt?: string | undefined },
  ) => Promise<ProviderOperationResult>;
  getMenu?: (context: ProviderExecutionContext) => Promise<ProviderOperationResult>;
  /** Why this app would refuse the menu, in words staff can act on. Called before sending. */
  menuProblem?: (menu: NormalizedMarketplaceMenu) => string | undefined;
  syncMenu?: (
    menu: NormalizedMarketplaceMenu,
    connection: IntegrationConnection,
    context?: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  syncAvailability?: (
    availability: {
      externalItemId: string;
      internalItemId: string;
      available: boolean;
      quantityAvailable?: number;
    },
    connection: IntegrationConnection,
    context?: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  updateItemPrice?: (
    item: {
      externalItemId: string;
      internalItemId: string;
      price: number;
      currency: string;
    },
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  processWebhook?: (
    payload: unknown,
    connection: IntegrationConnection,
  ) => Promise<ProviderOperationResult>;
  createPaymentPrompt?: (
    input: unknown,
    connection: IntegrationConnection,
    context?: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  createPaymentQr?: (
    input: unknown,
    connection: IntegrationConnection,
    context?: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  registerPaymentNotification?: (
    input: unknown,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  queryPayment?: (
    providerReference: string,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult<NormalizedPaymentProviderStatus>>;
  registerPaymentHistory?: (
    input: { nominatedNumber: string },
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  pullPaymentHistory?: (
    input: import("@/integrations/payments/daraja/history").DarajaHistoryWindow,
    context: ProviderExecutionContext,
  ) => Promise<
    ProviderOperationResult<import("@/integrations/payments/daraja/history").DarajaHistoryPage>
  >;
  /** Sandbox transport only; not advertised as a payout capability until approval,
   * idempotent command persistence and final-result reconciliation are wired. */
  requestOrganizationPayout?: (
    input: {
      kind: "B2C" | "BUSINESS_BUY_GOODS" | "BUSINESS_PAYBILL";
      requestId: string;
      recipient: string;
      accountReference?: string;
      amountMinor: number;
      currency: string;
      remarks: string;
    },
    context: ProviderExecutionContext,
  ) => Promise<
    ProviderOperationResult<{
      status: "PENDING";
      conversationId: string;
      originatorConversationId: string;
    }>
  >;
  requestOrganizationReversal?: (
    input: { receipt: string; amountMinor: number; remarks: string },
    context: ProviderExecutionContext,
  ) => Promise<
    ProviderOperationResult<{
      status: "PENDING";
      conversationId: string;
      originatorConversationId: string;
    }>
  >;
  queryAccountBalance?: (context: ProviderExecutionContext) => Promise<
    ProviderOperationResult<{
      conversationId: string;
      originatorConversationId: string;
    }>
  >;
  requestPaymentRefund?: (
    input: unknown,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  requestPaymentReversal?: (
    input: unknown,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  fetchSettlements?: (
    input: unknown,
    context: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
  importSettlement?: (
    input: unknown,
    connection: IntegrationConnection,
    context?: ProviderExecutionContext,
  ) => Promise<ProviderOperationResult>;
};

export function adapterSupports(adapter: ProviderAdapter, capability: ProviderCapability) {
  return adapter.definition.capabilities.includes(capability);
}
