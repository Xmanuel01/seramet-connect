import type { RecordKeys } from "@/lib/transaction-state-changes";
import { clearTable } from "@/lib/clear-table";
import { setOrderTime } from "@/lib/order-time";
import { awaitsAppAnswer } from "@/integrations/marketplace/attention";
import { bookMarketplaceOrderSentFromCart } from "@/integrations/marketplace/accepted-order-booking";
import { payOutRefund } from "@/payments/refund-payout";
import { riderOnDuty } from "@/delivery/rider-duty";
import { kitchenScreenMarksReady } from "@/kitchen/kds-availability";
import { readyForPickup } from "@/kitchen/ready-without-screen";
import { businessDateForTimestamp } from "@/lib/business-date";
import { custodyObligationForOrder, resolveDeliveryFulfilment } from "@/delivery/delivery-model";
import { commandTargetIds } from "@/lib/command-rebase";
import { pendingGuestReview } from "@/guest/pending-review";
import { commitGuestOrderReview } from "@/guest/order-review";
import { voidOrder } from "@/lib/void-order";
import { appOverpayment } from "@/payments/app-order-balance";
import {
  canOverpay,
  decideOverpayment,
  finishOverpaymentRefund,
  holdUnallocatedAsOverpayment,
  keepOverpaymentAsCredit,
  settleOverpayment,
  type OverpaymentPolicyInput,
} from "@/payments/overpayments";
import { payOutTips, undoTipPayout } from "@/payments/tip-payouts";
import { directPaymentByReceipt, openBalanceMinor } from "@/payments/mpesa-matching";
import { channelPayoutAccounts } from "@/payments/payout-accounts";
import { scheduledOrderTimes } from "@/orders/scheduled-orders";
import {
  appReceivableAccount,
  parseManualAppOrder,
  recordManualAppOrder,
} from "@/payments/manual-app-order";
import {
  deliverySettings,
  ridersCarryCash,
  validateLocalDeliveryCharge,
} from "@/delivery/delivery-charge";
import {
  TransactionEngine,
  createEmptyTransactionState,
  normalizeTransactionState,
  type TransactionState,
} from "@/lib/transaction-engine";
import type { ServerActor } from "@/lib/seramet-auth";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import { custodyLedger } from "@/payments/custody-ledger";
import { ReconciliationEngine } from "@/payments/reconciliation-engine";
import { SettlementService } from "@/payments/settlement-service";
import { drawerForCashSale, prepareDrawerCashMovement } from "@/payments/cash-drawer-selection";
import { returnAppOrderMoney } from "@/payments/app-order-return";
import {
  cancelPayout,
  decidePayout,
  openingFloatCheck,
  payoutNeedsApproval,
  requestPayout,
} from "@/payments/cash-controls";
import {
  closeBusinessDay,
  reopenBusinessDay,
  closeCashierShift,
  closeCompatibleDrawer,
  configureClosing,
  type CashControlsInput,
  type DrawerCount,
  type ClosingMode,
} from "@/payments/daily-closing";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { formatMinor, parseMajorAmount } from "@/payments/money";

export class TransactionConflictError extends Error {
  readonly code = "CONFLICT";
  readonly status = 409;

  constructor(message: string) {
    super(message);
    this.name = "TransactionConflictError";
  }
}

export type IdempotencyRecord = {
  tenantId: string;
  key: string;
  actorId: string;
  action: string;
  requestHash: string;
  responseJson: string;
  createdAt: string;
};

/** A record to read by id, with the records it links to (see `loadStateRecords`). */
export type StateRecordRef = {
  collection: "orders" | "bills" | "receipts" | "kitchenPrintObligations";
  id: string;
};

export type TransactionRepository = {
  loadState: (tenantId: string) => Promise<TransactionState>;
  /**
   * The tenant's open and recent records only, for reads that never need closed history.
   * The result is partial: it is for reading, and must never be saved back.
   */
  loadWorkingSet?: (tenantId: string) => Promise<TransactionState>;
  /**
   * Only the named records and the records they link to (a bill's orders, payments and
   * receipt, an order's bill, and so on), however old they are. Partial, read-only.
   */
  loadRecords?: (tenantId: string, refs: StateRecordRef[]) => Promise<TransactionState>;
  /**
   * With expectedRevision, the save is refused (CONFLICT) if anything was committed since the
   * state was loaded at that revision, instead of overwriting it.
   */
  saveState: (
    state: TransactionState,
    actor: ServerActor,
    reason: string,
    options?: { expectedRevision?: number },
  ) => Promise<void>;
  /** The state together with the revision it was read at, for a revision-checked save. */
  loadStateWithRevision?: (
    tenantId: string,
  ) => Promise<{ state: TransactionState; revision: number }>;
  /**
   * What changed after a revision, up to the current one. Undefined when it is not known (too
   * long ago, or a commit that did not record its changes): then only the full state will do.
   */
  changesSince?: (
    tenantId: string,
    since: number,
  ) => Promise<{ revision: number; keys: RecordKeys; state: TransactionState } | undefined>;
  /** What the till, tables and stock screens show; undefined when it cannot be told apart. */
  loadOpenRecords?: (tenantId: string) => Promise<TransactionState | undefined>;
  /** The records an everyday command concerns, or everything for any other. Read-only. */
  loadStateForCommand?: (
    tenantId: string,
    action: string,
    payload: unknown,
  ) => Promise<TransactionState>;
  commitMutation: (input: TransactionMutationCommit) => Promise<TransactionMutationResult>;
  revision: (tenantId: string) => Promise<number>;
  getIdempotency: (tenantId: string, key: string) => Promise<IdempotencyRecord | null>;
  saveIdempotency: (record: IdempotencyRecord) => Promise<void>;
  appendProviderEvent: (event: ProviderWebhookEvent) => Promise<void>;
  migrate: () => Promise<void>;
  readonly authoritative: boolean;
};

/**
 * The tenant's open and recent records. A repository without a working-set loader (the
 * in-memory one, test doubles) answers with the full state, which contains them.
 */
export function loadLiveState(repository: TransactionRepository, tenantId: string) {
  return repository.loadWorkingSet
    ? repository.loadWorkingSet(tenantId)
    : repository.loadState(tenantId);
}

/** The named records and what they link to; the full state where there is no by-id loader. */
export function loadStateRecords(
  repository: TransactionRepository,
  tenantId: string,
  refs: StateRecordRef[],
) {
  return repository.loadRecords
    ? repository.loadRecords(tenantId, refs)
    : repository.loadState(tenantId);
}

/** Trusted service-only predicates, never accepted from the public mutation request. */
export type TransactionGuard = { predicate: string; bindings: unknown[] };
export type TransactionMutationCommit = {
  // Computed from the stable before/after snapshots by the trusted HTTP handler.
  prepareFollowup?: (
    current: TransactionState,
    next: TransactionState,
  ) => import("@/lib/transaction-followup").TransactionFollowup;
  guards?: TransactionGuard[];
  // Trusted in-process API guard; never deserialized from a browser request.
  validateTransition?: (current: TransactionState, next: TransactionState) => void;
  actor: ServerActor;
  action: string;
  payload: unknown;
  idempotencyKey: string;
  requestHash: string;
  correlationId: string;
  expectedRevision?: number;
  deviceId?: string;
  /**
   * The caller uses only `changes` from the result. The commit may then read just the records
   * the command concerns, and `state` holds only those (`partial` says so).
   */
  changesOnly?: boolean;
  /**
   * Trusted in-process hook (hybrid Phase 3 local runtime only; the cloud never sets it):
   * extra statements committed in the same database transaction as the mutation, such as the
   * local outbound command record. They see the committed revision and the after-state.
   */
  additionalStatements?: (
    db: import("@/server/database/d1").D1Database,
    commit: { baseRevision: number; newRevision: number; stamp: string; state: TransactionState },
  ) => Promise<import("@/server/database/d1").D1PreparedStatement[]>;
  /**
   * Trusted in-process hook (hybrid Phase 4): run the business rules under a fixed clock,
   * identifier stream and record namespace, so a till's command replays to the same records.
   */
  replayContext?: import("@/hybrid/replay-context").ReplayContext;
  /** Trusted in-process asynchronous check of the transition, before anything is written. */
  verifyTransition?: (current: TransactionState, next: TransactionState) => Promise<void>;
  /**
   * Refuse items whose count has reached zero (`src/item-counts`). Set for live commands only:
   * a sale made offline or on a delivery app has already happened and is recorded.
   */
  refuseSoldOut?: boolean;
  /** Trusted in-process: the installation writing under its branch authority epoch. */
  hybridWriter?: {
    deviceId: string;
    branchId: string;
    epoch: number;
    uploadSequence: number;
  };
};

export type TransactionMutationResult = {
  state: TransactionState;
  /** `state` holds only the records the command worked on; load the state to get all of it. */
  partial?: boolean;
  revision: number;
  duplicate: boolean;
  orderId?: string;
  followupJobIds?: string[];
  /** What this commit changed, on top of the revision it was made on; its `state` holds only that. */
  changes?: { keys: RecordKeys; state: TransactionState };
};

export type ProviderWebhookEvent = {
  id: string;
  tenantId: string;
  provider: string;
  eventType: string;
  externalReference: string;
  payloadJson: string;
  receivedAt: string;
  processed: boolean;
};

const memoryRevisions = new Map<string, number>();
const reconciliationEngine = new ReconciliationEngine();
const settlementService = new SettlementService();

const memory = {
  states: new Map<string, TransactionState>(),
  idempotency: new Map<string, IdempotencyRecord>(),
  events: [] as ProviderWebhookEvent[],
};

export function resetMemoryTransactionRepositoryForTests() {
  memory.states.clear();
  memory.idempotency.clear();
  memory.events.length = 0;
  memoryRevisions.clear();
}

export class MemoryTransactionRepository implements TransactionRepository {
  readonly authoritative = false;

  async migrate() {
    return undefined;
  }

  async loadState(tenantId: string) {
    const state = memory.states.get(tenantId) ?? createEmptyTransactionState(tenantId);
    return normalizeTransactionState(structuredCloneSafe(state));
  }

  async saveState(
    state: TransactionState,
    actor: ServerActor,
    _reason?: string,
    options?: { expectedRevision?: number },
  ) {
    if (state.tenantId !== actor.tenantId) throw new Error("Cross-tenant snapshot write denied");
    if (
      options?.expectedRevision !== undefined &&
      options.expectedRevision !== (await this.revision(actor.tenantId))
    )
      throw new TransactionConflictError("State changed since it was loaded");
    memory.states.set(actor.tenantId, structuredCloneSafe(state));
    memoryRevisions.set(actor.tenantId, (await this.revision(actor.tenantId)) + 1);
  }

  async loadStateWithRevision(tenantId: string) {
    return { revision: await this.revision(tenantId), state: await this.loadState(tenantId) };
  }

  async commitMutation(input: TransactionMutationCommit): Promise<TransactionMutationResult> {
    const cached = await this.getIdempotency(input.actor.tenantId, input.idempotencyKey);
    if (cached) {
      if (cached.requestHash !== input.requestHash || cached.actorId !== input.actor.id) {
        throw new Error("IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST");
      }
      // Like the database repository: the commit's own revision with the current state.
      const result = JSON.parse(cached.responseJson) as { revision: number; orderId?: string };
      return {
        state: await this.loadState(input.actor.tenantId),
        revision: result.revision,
        duplicate: true,
        orderId: result.orderId,
      };
    }
    if (input.guards?.length)
      throw new Error("Guarded commands require an authoritative database repository");
    const currentRevision = memoryRevisions.get(input.actor.tenantId) ?? 0;
    if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
      throw new TransactionConflictError(
        "Authoritative state changed concurrently; reload and retry the command",
      );
    }
    const current = await this.loadState(input.actor.tenantId);
    const next = applyServerMutation(current, input.action, input.payload, input.actor);
    input.validateTransition?.(current, next);
    const orderId = mutationOrderId(current, next, input.action, input.payload);
    await this.saveState(next, input.actor, `Mutation ${input.action}`);
    const revision = currentRevision + 1;
    memoryRevisions.set(input.actor.tenantId, revision);
    await this.saveIdempotency({
      tenantId: input.actor.tenantId,
      key: input.idempotencyKey,
      actorId: input.actor.id,
      action: input.action,
      requestHash: input.requestHash,
      responseJson: JSON.stringify({ revision, orderId }),
      createdAt: new Date().toISOString(),
    });
    return { state: next, revision, duplicate: false, orderId };
  }

  async revision(tenantId: string) {
    return memoryRevisions.get(tenantId) ?? 0;
  }

  async getIdempotency(tenantId: string, key: string) {
    return memory.idempotency.get(`${tenantId}:${key}`) ?? null;
  }

  async saveIdempotency(record: IdempotencyRecord) {
    memory.idempotency.set(`${record.tenantId}:${record.key}`, record);
  }

  async appendProviderEvent(event: ProviderWebhookEvent) {
    memory.events.unshift(event);
  }
}

export function mutationOrderId(
  current: TransactionState,
  next: TransactionState,
  action: string,
  payload: unknown,
) {
  if (
    ![
      "createOrder",
      "holdOrder",
      "upsertOrderDraft",
      "upsertAndSendKitchen",
      "updateOrderDraft",
      "requestBillWithDraft",
      "amendKitchenOrder",
    ].includes(action)
  )
    return undefined;
  const requested = (payload as { orderId?: string } | undefined)?.orderId;
  if (requested && next.orders.some((order) => order.id === requested)) return requested;
  const existing = new Set(current.orders.map((order) => order.id));
  const created = next.orders.filter((order) => !existing.has(order.id));
  return created.length === 1 ? created[0]!.id : undefined;
}

/** Cash kept outside a till bill still lands in a drawer, so that drawer must expect it. */
function cashIntoDrawer(
  state: TransactionState,
  actor: ServerActor,
  source: { branchId: string; currency: string },
  input: { amountMinor: number; reason: string; paymentTransactionId?: string },
) {
  const drawer = drawerForCashSale(state, {
    tenantId: actor.tenantId,
    branchId: source.branchId,
    cashierId: actor.id,
  });
  return paymentOrchestrator.addCashMovement(state, {
    tenantId: actor.tenantId,
    branchId: source.branchId,
    drawerSessionId: drawer.id,
    type: "SALE",
    currency: source.currency,
    actor: actor.name,
    ...input,
  });
}

/** Whether the branch's kitchen marks orders ready on a kitchen screen (KDS). */
function branchHasKitchenScreen(tenantId: string, branchId: string | undefined) {
  if (!branchId) return true;
  return kitchenScreenMarksReady(
    getConfigurationRepository().getBranch(tenantId, branchId).metadata,
  );
}

export function applyServerMutation(
  state: TransactionState,
  action: string,
  payload: unknown,
  actor: ServerActor,
) {
  const input = payload as Record<string, unknown>;
  if (!["commitGuestOrderReview", "cancelOrder"].includes(action)) {
    const targets = commandTargetIds(payload);
    for (const intent of state.paymentIntents)
      if (targets.has(intent.id)) targets.add(intent.invoiceId);
    for (const intent of state.paymentOperations?.intents ?? [])
      if (targets.has(intent.id)) intent.invoiceIds.forEach((id) => targets.add(id));
    if (
      state.orders.some(
        (order) =>
          pendingGuestReview(order) &&
          (targets.has(order.id) ||
            state.bills.some((bill) => targets.has(bill.id) && bill.orderIds.includes(order.id))),
      )
    )
      throw new Error(
        "Accept or modify this guest order in cashier review before billing or dispatch",
      );
  }
  if (input["draft"] && typeof input["draft"] === "object") {
    const draft = input["draft"] as Parameters<typeof TransactionEngine.createOrder>[1];
    const channel = getConfigurationRepository()
      .listOrderChannels(actor.tenantId, false)
      .find(
        (row) =>
          row.id === draft.channel ||
          row.code === draft.channel ||
          row.displayName === draft.channel,
      );
    const existing = state.orders.find((row) => row.id === input["orderId"]);
    const charge = (draft.delivery ?? existing?.delivery)?.charge;
    if (!existing?.externalSource) {
      validateLocalDeliveryCharge(charge, deliverySettings(channel), actor.branchId);
      if (charge?.source === "MANUAL" && !actor.permissions.includes(permissions.paymentsReconcile))
        throw new Error("Delivery charge overrides require reconciliation permission");
    } else if (JSON.stringify(existing.delivery?.charge) !== JSON.stringify(charge)) {
      throw new Error("Provider delivery charges cannot be changed by a local draft");
    }
  }
  switch (action) {
    case "configureDailyClosing":
      return configureClosing(
        state,
        actor,
        input as {
          branchId: string;
          mode: ClosingMode;
          materialVarianceMinor: number;
          recipientUserIds: string[];
          summarySendMinutes?: number;
          cashControls?: CashControlsInput;
          overpayments?: OverpaymentPolicyInput;
        },
      );
    case "closeCashierShift":
      return closeCashierShift(state, actor, input as DrawerCount);
    case "closeBusinessDay":
      return closeBusinessDay(
        state,
        actor,
        input as {
          businessDate: string;
          drawerCounts: DrawerCount[];
          confirmed: boolean;
          mpesaCarryOverReason?: string;
        },
      );
    case "replaceState":
      return input["state"] as TransactionState;
    case "holdOrder":
      return TransactionEngine.holdOrder(
        state,
        input["draft"] as Parameters<typeof TransactionEngine.holdOrder>[1],
      );
    case "createOrder":
      return TransactionEngine.createOrder(
        state,
        input["draft"] as Parameters<typeof TransactionEngine.createOrder>[1],
        input["status"] as Parameters<typeof TransactionEngine.createOrder>[2],
      );
    case "updateOrderDraft":
      return TransactionEngine.updateOrderDraft(
        state,
        String(input["orderId"]),
        input["draft"] as Parameters<typeof TransactionEngine.updateOrderDraft>[2],
        actor.name,
      );
    case "upsertOrderDraft": {
      const orderId = typeof input["orderId"] === "string" ? input["orderId"] : undefined;
      const draft = input["draft"] as Parameters<typeof TransactionEngine.createOrder>[1];
      if (orderId && state.orders.some((order) => order.id === orderId)) {
        return TransactionEngine.updateOrderDraft(state, orderId, draft, actor.name);
      }
      return input["targetStatus"] === "HELD"
        ? TransactionEngine.holdOrder(state, draft)
        : TransactionEngine.createOrder(state, draft, "OPEN");
    }
    case "upsertAndSendKitchen": {
      const orderId = typeof input["orderId"] === "string" ? input["orderId"] : undefined;
      const draft = input["draft"] as Parameters<typeof TransactionEngine.createOrder>[1];
      let next = state;
      if (orderId && next.orders.some((order) => order.id === orderId)) {
        next = TransactionEngine.updateOrderDraft(next, orderId, draft, actor.name);
      } else {
        next = TransactionEngine.createOrder(next, draft, "OPEN");
      }
      const createdOrderId =
        orderId ??
        next.orders.find((order) => !state.orders.some((current) => current.id === order.id))?.id;
      if (!createdOrderId)
        throw new Error("Kitchen order did not receive an authoritative identity");
      const configuration = getConfigurationRepository();
      const channel = configuration
        .listOrderChannels(actor.tenantId, false)
        .find(
          (row) =>
            row.id === draft.channel ||
            row.code === draft.channel ||
            row.displayName === draft.channel,
        );
      const existingOrder = state.orders.find((order) => order.id === createdOrderId);
      // A delivery-app order typed in by hand is owed by the app, not a till sale.
      const isAppOrder = channel?.channelType === "MARKETPLACE" && !existingOrder?.externalSource;
      if (existingOrder?.externalSource?.metadata["manualEntry"] === true)
        throw new Error(
          "This delivery-app order is already booked to the app. Ring extra items as a new order.",
        );
      const appOrder = isAppOrder ? parseManualAppOrder(input["appOrder"]) : undefined;
      if (isAppOrder && !appOrder)
        throw new Error(
          `Enter the ${channel!.displayName} order number before sending to the kitchen`,
        );
      // Food that went out before anyone entered it: its real time, and no kitchen ticket.
      const served = input["alreadyServed"] as { orderedAt?: unknown } | undefined;
      if (served && !actor.permissions.includes(permissions.ordersServe))
        throw new Error("Only someone who can serve orders can enter one already served");
      if (served && appOrder?.readyBy)
        throw new Error("An order already served can't also be scheduled");
      // A scheduled app order waits for the kitchen until prep time before its ready-by time.
      const schedule =
        appOrder?.readyBy && channel
          ? scheduledOrderTimes({
              scheduledReadyAt: appOrder.readyBy,
              pickup: false,
              travelMinutes: 0,
              prepMinutes: deliverySettings(channel)?.scheduledPrepMinutes ?? 25,
              bufferMinutes: 0,
            })
          : undefined;
      if (!schedule?.hold) {
        next = TransactionEngine.sendToKitchen(
          next,
          createdOrderId,
          actor.name,
          served ? { alreadyServed: true } : {},
        );
        // An accepted delivery-app order from the cart: book the app's invoice now.
        next = bookMarketplaceOrderSentFromCart(next, createdOrderId);
      }
      const finish = (current: TransactionState) =>
        served
          ? TransactionEngine.markOrderServed(
              setOrderTime(
                current,
                { orderId: createdOrderId, orderedAt: served.orderedAt },
                actor,
              ),
              createdOrderId,
              actor.name,
            )
          : current;
      if (!appOrder || !channel) return finish(next);
      const tenant = configuration.getTenant(actor.tenantId);
      next = recordManualAppOrder(next, createdOrderId, appOrder, {
        channel,
        currency: tenant.defaultCurrency,
        receivableAccount: appReceivableAccount(
          configuration.listPaymentMethods(actor.tenantId, false),
          channelPayoutAccounts(channel)?.marketplaceReceivableAccountId,
        ),
        ...(schedule ? { schedule } : {}),
      });
      if (schedule?.hold) {
        const held = next.orders.find((row) => row.id === createdOrderId)!;
        held.status = "HELD";
        held.updatedAt = new Date().toISOString();
      }
      return finish(next);
    }
    case "claimKitchenPrintObligations":
      return TransactionEngine.claimKitchenPrintObligations(
        state,
        Array.isArray(input["obligationIds"]) ? input["obligationIds"].map(String) : [],
        actor.branchId ?? "",
        actor.id,
        String(input["claimToken"] ?? ""),
      );
    case "claimKitchenPrintObligation":
      return TransactionEngine.claimKitchenPrintObligation(
        state,
        String(input["obligationId"]),
        actor.branchId ?? "",
        actor.id,
        String(input["claimToken"] ?? ""),
      );
    case "settleKitchenPrintObligation":
      return TransactionEngine.settleKitchenPrintObligation(
        state,
        String(input["obligationId"]),
        actor.branchId ?? "",
        actor.id,
        String(input["claimToken"] ?? ""),
        String(input["outcome"]) as "BRIDGE_ACCEPTED" | "UNCERTAIN",
        typeof input["failureReason"] === "string" ? input["failureReason"] : undefined,
      );
    case "requestKitchenReprint":
      return TransactionEngine.requestKitchenReprint(
        state,
        String(input["obligationId"]),
        actor.branchId ?? "",
        actor.id,
        String(input["reason"] ?? ""),
      );
    case "reviewKitchenPrintObligation":
      return TransactionEngine.reviewKitchenPrintObligation(
        state,
        String(input["obligationId"]),
        actor.branchId ?? "",
        actor.id,
        String(input["decision"]) as "CONFIRM_DELIVERED" | "RETRY",
        String(input["reason"] ?? ""),
      );
    case "amendKitchenOrder": {
      const orderId = String(input["orderId"]);
      const draft = input["draft"] as Parameters<typeof TransactionEngine.amendKitchenOrder>[2];
      // The app fixes what its order holds and costs.
      if (state.orders.find((order) => order.id === orderId)?.externalSource)
        throw new Error("Change a delivery-app order in the app, not here");
      const reason = typeof input["reason"] === "string" ? input["reason"].trim() : "";
      const amended = TransactionEngine.amendKitchenOrder(
        state,
        orderId,
        draft,
        actor.name,
        reason.slice(0, 300),
      );
      // Adding food is part of serving a table. Taking off what the kitchen already has is a
      // cancellation, with the same permission and reason as any other.
      const known = new Set(state.productionAmendments.map((row) => row.id));
      if (
        amended.productionAmendments.some((row) => !known.has(row.id) && row.type === "CANCEL_ITEM")
      ) {
        if (!actor.permissions.includes(permissions.ordersCancel))
          throw new Error("Only someone who can cancel orders can remove items already sent");
        if (reason.length < 3) throw new Error("Say why the sent items are being removed");
      }
      return amended;
    }
    // No public mutationPermission entry: only the authenticated, server-priced review route may call this.
    case "commitGuestOrderReview":
      return commitGuestOrderReview(
        state,
        input as Parameters<typeof commitGuestOrderReview>[1],
        actor,
      );
    case "createGuestOrder": {
      const draft = input["draft"] as Parameters<typeof TransactionEngine.createOrder>[1];
      const customerValueInput = input["customerValueInput"] as
        | Omit<
            Parameters<typeof paymentOrchestrator.recordAuthoritativeCustomerValue>[1],
            "invoiceId"
          >
        | undefined;
      const scheduledFor = draft.guestContext?.scheduledFor;
      const scheduled = Boolean(scheduledFor && Date.parse(scheduledFor) > Date.now());
      const requiresReview =
        draft.guestContext?.acceptancePolicy === "WAITER_REVIEW" ||
        draft.guestContext?.acceptancePolicy === "CASHIER_REVIEW";
      let next = TransactionEngine.createOrder(
        state,
        draft,
        scheduled || requiresReview ? "HELD" : "OPEN",
      );
      const orderId = next.orders.find(
        (order) => !state.orders.some((current) => current.id === order.id),
      )?.id;
      if (!orderId) throw new Error("Guest order did not receive an authoritative identity");
      if (!scheduled && !requiresReview) {
        next = TransactionEngine.sendToKitchen(next, orderId, actor.name);
      }
      next = TransactionEngine.createOpenBill(next, orderId);
      if (customerValueInput) {
        const invoice = next.bills.find((candidate) => candidate.orderIds.includes(orderId));
        if (!invoice) throw new Error("Guest order invoice was not created");
        next = paymentOrchestrator.recordAuthoritativeCustomerValue(next, {
          ...customerValueInput,
          invoiceId: invoice.id,
          metadata: {
            ...customerValueInput.metadata,
            orderId,
          },
        });
      }
      return next;
    }
    case "requestBillWithDraft": {
      const orderId = String(input["orderId"]);
      const next = TransactionEngine.updateOrderDraft(
        state,
        orderId,
        input["draft"] as Parameters<typeof TransactionEngine.updateOrderDraft>[2],
        actor.name,
      );
      return TransactionEngine.requestBill(next, orderId, actor.name);
    }
    case "prepareInvoiceForPayment": {
      const orderId = typeof input["orderId"] === "string" ? input["orderId"].trim() : "";
      if (!orderId) throw new Error("An explicit order ID is required to prepare payment");
      return TransactionEngine.prepareInvoiceForPayment(state, orderId, actor.name);
    }
    case "sendToKitchen":
      return bookMarketplaceOrderSentFromCart(
        TransactionEngine.sendToKitchen(state, String(input["orderId"]), actor.name),
        String(input["orderId"]),
      );
    case "setProductionStationStatus":
      return TransactionEngine.setProductionStationStatus(
        state,
        String(input["orderId"]),
        String(input["station"]),
        String(input["status"]) as Parameters<
          typeof TransactionEngine.setProductionStationStatus
        >[3],
        actor.name,
      );
    case "recallProductionStation":
      return TransactionEngine.recallProductionStation(
        state,
        String(input["orderId"]),
        String(input["station"]),
        String(input["reason"] ?? ""),
        actor.name,
      );
    case "markOrderServed":
      return TransactionEngine.markOrderServed(state, String(input["orderId"]), actor.name);
    case "markOrderReady": {
      // Only for a branch without a kitchen screen: there the till confirms an order is ready
      // once its preparation time is up (`src/kitchen/ready-without-screen.ts`).
      const orderId = String(input["orderId"] ?? "");
      const order = state.orders.find((item) => item.id === orderId);
      if (!order || (order.tenantId && order.tenantId !== actor.tenantId))
        throw new Error(`Order ${orderId} was not found`);
      if (order.branchId !== actor.branchId) throw new Error("Switch to the order's branch first");
      if (branchHasKitchenScreen(actor.tenantId, order.branchId))
        throw new Error("This branch's kitchen marks orders ready on the kitchen screen");
      return TransactionEngine.markOrderReadyWithoutScreen(
        state,
        orderId,
        actor.name,
        "PREP_TIME_PROMPT",
      );
    }
    case "generatePurchaseOrders":
      return TransactionEngine.generatePurchaseOrders(
        state,
        String(input["branch"] ?? actor.branch),
        actor.name,
      ).state;
    case "approvePurchaseOrder":
      return TransactionEngine.approvePurchaseOrder(
        state,
        String(input["purchaseOrderId"]),
        actor.name,
      );
    case "receivePurchaseOrder":
      return TransactionEngine.receivePurchaseOrder(
        state,
        String(input["purchaseOrderId"]),
        (input["quantities"] ?? {}) as Record<string, number>,
        actor.name,
      );
    case "recordWastage":
      return TransactionEngine.recordWastage(
        state,
        input["input"] as Parameters<typeof TransactionEngine.recordWastage>[1],
      );
    case "approveWastage":
      return TransactionEngine.approveWastage(state, String(input["wastageId"]), actor.name);
    case "replaceCostControlSnapshot": {
      const snapshot = input["snapshot"] as TransactionState["costControlSnapshots"][number];
      if (
        !snapshot ||
        snapshot.tenantId !== actor.tenantId ||
        !actor.assignedBranchIds.includes(snapshot.branchId)
      ) {
        throw new Error("Cost-control snapshot is outside the authenticated branch scope");
      }
      const nextSnapshot = {
        ...snapshot,
        updatedAt: new Date().toISOString(),
        updatedBy: actor.name,
      };
      return {
        ...state,
        costControlSnapshots: [
          nextSnapshot,
          ...state.costControlSnapshots.filter((row) => row.id !== snapshot.id),
        ],
      };
    }
    case "recordBreakage":
      return TransactionEngine.recordBreakage(
        state,
        input["input"] as Parameters<typeof TransactionEngine.recordBreakage>[1],
      );
    case "approveBreakage":
      return TransactionEngine.approveBreakage(state, String(input["breakageId"]), actor.name);
    case "clockInEmployee":
      return TransactionEngine.clockInEmployee(
        state,
        String(input["employeeId"]),
        actor.name,
        (input["source"] ?? "POS") as Parameters<typeof TransactionEngine.clockInEmployee>[3],
      );
    case "clockOutEmployee":
      return TransactionEngine.clockOutEmployee(
        state,
        String(input["employeeId"]),
        actor.name,
        (input["source"] ?? "POS") as Parameters<typeof TransactionEngine.clockOutEmployee>[3],
      );
    case "setEmployeeNetPay":
      return TransactionEngine.setEmployeeNetPay(
        state,
        String(input["employeeId"]),
        Number(input["netMonthlyPay"]),
        actor.name,
        typeof input["name"] === "string" && typeof input["branchId"] === "string"
          ? {
              name: input["name"],
              branchId: input["branchId"],
              branch: typeof input["branch"] === "string" ? input["branch"] : input["branchId"],
              ...(typeof input["role"] === "string" ? { role: input["role"] } : {}),
            }
          : undefined,
      );
    case "addRider":
      return TransactionEngine.addRider(
        state,
        {
          name: String(input["name"] ?? ""),
          branch: String(input["branch"] ?? actor.branch),
          ...(input["shift"] ? { shift: String(input["shift"]) } : {}),
          ...(input["netMonthlyPay"] === undefined
            ? {}
            : { netMonthlyPay: Number(input["netMonthlyPay"]) }),
        },
        actor.name,
      );
    case "setRiderDuty":
      return TransactionEngine.setRiderDuty(
        state,
        String(input["employeeId"] ?? ""),
        input["onDuty"] === true,
        actor.name,
      );
    case "assignDeliveryRider":
    case "setDeliveryStatus": {
      const orderId = String(input["orderId"] ?? "");
      const order = state.orders.find((item) => item.id === orderId);
      if (!order?.delivery || (order.tenantId && order.tenantId !== actor.tenantId))
        throw new Error("Delivery order not found");
      if (order.branchId !== actor.branchId)
        throw new Error("Switch to the delivery's original branch first");
      const configuration = getConfigurationRepository();
      const channel = configuration
        .listOrderChannels(actor.tenantId, false)
        .find((item) => [item.id, item.code, item.displayName].includes(order.channel));
      if (resolveDeliveryFulfilment(order, channel) !== "OWN_DELIVERY")
        throw new Error("Only restaurant-managed deliveries may be updated here");
      if (["CANCELLED", "REFUNDED"].includes(order.status))
        throw new Error("This delivery has been cancelled or refunded");
      const current = order.delivery.status;
      if (action === "assignDeliveryRider") {
        if (!["UNASSIGNED", "ASSIGNED"].includes(current))
          throw new Error("Rider cannot be changed after pickup");
        const riderName = String(input["rider"] ?? "").trim();
        const candidates = state.employees.filter(
          (candidate) =>
            candidate.tenantId === actor.tenantId &&
            candidate.branchId === order.branchId &&
            candidate.active &&
            candidate.role === "Rider" &&
            candidate.name === riderName,
        );
        if (candidates.length !== 1)
          throw new Error("Choose an unambiguous active rider from this branch");
        const rider = candidates[0]!;
        const branch = configuration.getBranch(actor.tenantId, actor.branchId);
        const today = businessDateForTimestamp(
          new Date(),
          branch.timezone ?? configuration.getTenant(actor.tenantId).timezone,
          0,
        );
        if (!riderOnDuty(state, rider.id, today))
          throw new Error("Mark the rider as on duty first, on the Riders tab");
        const obligation = custodyObligationForOrder(state, order);
        const hasRiderFunds = state.paymentOperations?.custodyMovements.some(
          (movement) =>
            movement.obligationId === obligation?.id &&
            movement.type === "CUSTOMER_COLLECTION" &&
            movement.toHolder === "RIDER",
        );
        if (hasRiderFunds)
          throw new Error("Rider cannot be changed after collecting customer funds");
        if (
          current === "ASSIGNED" &&
          order.delivery.rider === riderName &&
          (!obligation || obligation.riderId === rider.id)
        )
          return state;
        const assigned = TransactionEngine.assignDeliveryRider(
          state,
          orderId,
          riderName,
          actor.name,
        );
        return custodyLedger.assignRider(assigned, {
          tenantId: actor.tenantId,
          orderId,
          riderId: rider.id,
          riderName,
        });
      }
      const status = String(input["status"] ?? "");
      if (status === current) return state;
      if (
        !order.delivery.rider?.trim() ||
        !(
          (current === "ASSIGNED" && status === "PICKED_UP") ||
          // Straight out with the rider: the pickup is recorded with it.
          (current === "ASSIGNED" && status === "OUT_FOR_DELIVERY") ||
          (current === "PICKED_UP" && status === "OUT_FOR_DELIVERY") ||
          (current === "OUT_FOR_DELIVERY" && status === "DELIVERED")
        )
      )
        throw new Error("Invalid delivery status transition");
      let dispatched = state;
      if (current === "ASSIGNED" && !readyForPickup(order)) {
        // With a kitchen screen the kitchen says when it is ready. Without one nobody can, so
        // the rider taking it is the sign that it is ready (KI-495-READY-WITHOUT-SCREEN).
        if (branchHasKitchenScreen(actor.tenantId, order.branchId))
          throw new Error("Order is not ready for pickup");
        dispatched = TransactionEngine.markOrderReadyWithoutScreen(
          state,
          orderId,
          actor.name,
          "DISPATCH",
        );
        // Items added but never sent to the kitchen cannot be ready.
        const marked = dispatched.orders.find((item) => item.id === orderId);
        if (!marked || !readyForPickup(marked))
          throw new Error("Send the added items to the kitchen before the rider takes the order");
      }
      return TransactionEngine.setDeliveryStatus(
        dispatched,
        orderId,
        status as Parameters<typeof TransactionEngine.setDeliveryStatus>[2],
        actor.name,
      );
    }
    case "releaseHeldOrder": {
      const held = state.orders.find((order) => order.id === input["orderId"]);
      if (held && awaitsAppAnswer(held))
        throw new Error("The delivery app is still waiting. Accept or reject the order first");
      return TransactionEngine.releaseHeldOrder(state, String(input["orderId"]), actor.name);
    }
    case "createOpenBill":
      return TransactionEngine.createOpenBill(state, String(input["orderId"]));
    case "confirmPaymentIntent":
      return TransactionEngine.confirmPaymentIntent(
        state,
        String(input["intentId"]),
        String(input["externalReference"]),
        actor.name,
      );
    case "recordManualTillPayment":
      return TransactionEngine.recordManualTillPayment(
        state,
        String(input["invoiceId"]),
        input["input"] as Parameters<typeof TransactionEngine.recordManualTillPayment>[2],
      );
    case "recordCashPayment":
      return TransactionEngine.recordCashPayment(
        state,
        String(input["invoiceId"]),
        input["input"] as Parameters<typeof TransactionEngine.recordCashPayment>[2],
      );
    case "recordCardPayment":
      return TransactionEngine.recordCardPayment(
        state,
        String(input["invoiceId"]),
        input["input"] as Parameters<typeof TransactionEngine.recordCardPayment>[2],
      );
    case "recordBankPayment":
      return TransactionEngine.recordBankPayment(
        state,
        String(input["invoiceId"]),
        input["input"] as Parameters<typeof TransactionEngine.recordBankPayment>[2],
      );
    case "mergeBills":
      return TransactionEngine.mergeBills(
        state,
        input["billIds"] as string[],
        actor.name,
        String(input["reason"] ?? "Authorized merge"),
      );
    case "splitBill":
      return TransactionEngine.splitBill(
        state,
        String(input["billId"]),
        input["splits"] as Parameters<typeof TransactionEngine.splitBill>[2],
        actor.name,
      );
    case "setOrderTime":
      return setOrderTime(state, input as Parameters<typeof setOrderTime>[1], actor);
    case "clearTable":
      return clearTable(state, input as Parameters<typeof clearTable>[1], actor);
    case "voidOrder":
      return voidOrder(state, input as Parameters<typeof voidOrder>[1], actor);
    case "cancelOrder": {
      const orderId = String(input["orderId"]);
      const order = state.orders.find((candidate) => candidate.id === orderId);
      if (!order) throw new Error(`Order ${orderId} was not found`);
      if (
        pendingGuestReview(order) &&
        !actor.permissions.includes(permissions.guestOrderAccept) &&
        actor.id !== `guest:${order.guestContext!.guestSessionId}`
      )
        throw new Error("Cashier review permission is required to reject this guest order");
      const cancellation = input["input"] as
        { reason?: unknown; returnMoney?: unknown; returnReference?: unknown } | undefined;
      const reason = typeof cancellation?.reason === "string" ? cancellation.reason.trim() : "";
      if (!reason) throw new Error("Order cancellation requires a reason");
      const openBill = state.bills.some(
        (bill) =>
          bill.orderIds.includes(orderId) && !["VOID", "SPLIT", "MERGED"].includes(bill.status),
      );
      // A billed order takes its bill with it, or the bill could still be paid. The void rules
      // cover split and shared bills, and refuse once money has been taken.
      if (openBill && !order.externalSource && !pendingGuestReview(order))
        return voidOrder(state, { orderId, reason }, actor);
      const settled = order.externalSource
        ? returnAppOrderMoney(state, actor, {
            orderId,
            reason,
            returnMoney: cancellation?.returnMoney,
            returnReference: cancellation?.returnReference,
          })
        : state;
      const cancelled = TransactionEngine.cancelOrder(settled, orderId, {
        user: actor.name,
        reason,
        affectedItems: order.lines
          .filter((line) => line.productionStatus !== "CANCELLED")
          .map((line) => line.name),
      });
      if (pendingGuestReview(order))
        cancelled.bills
          .filter((bill) => bill.orderIds.includes(orderId) && bill.paid === 0)
          .forEach((bill) => {
            bill.status = "VOID";
          });
      // An app order the customer pays here has an ordinary bill; app money is handled above.
      else if (order.externalSource)
        cancelled.bills
          .filter(
            (bill) =>
              bill.orderIds.length === 1 &&
              bill.orderIds[0] === orderId &&
              ["OPEN", "PENDING"].includes(bill.status) &&
              bill.paid === 0 &&
              !cancelled.marketplaceReceivables.some((row) => row.invoiceId === bill.id),
          )
          .forEach((bill) => {
            bill.status = "VOID";
          });
      return custodyLedger.cancelObligation(cancelled, {
        tenantId: actor.tenantId,
        orderId,
        actor: actor.name,
        reason,
      });
    }
    case "requestRefund": {
      const requested = input["input"] as Parameters<typeof TransactionEngine.requestRefund>[1];
      return TransactionEngine.requestRefund(
        state,
        { ...requested, requestedBy: actor.name, requestedById: actor.id },
        actor.role,
      );
    }
    case "approveRefund":
      return TransactionEngine.approveRefund(state, String(input["refundId"]), actor.name, actor);
    case "payOutRefund":
      return payOutRefund(state, actor, {
        refundId: String(input["refundId"] ?? ""),
        ...(typeof input["reference"] === "string" ? { reference: input["reference"] } : {}),
      });
    case "rejectRefund":
      return TransactionEngine.rejectRefund(
        state,
        String(input["refundId"]),
        actor.name,
        String(input["reason"] ?? ""),
        actor,
      );
    case "importExternalTransaction":
      return TransactionEngine.importExternalTransaction(
        state,
        input["input"] as Parameters<typeof TransactionEngine.importExternalTransaction>[1],
      );
    case "suggestReconciliation":
      return TransactionEngine.suggestReconciliation(state, String(input["externalTransactionId"]));
    case "manuallyReconcile":
      return TransactionEngine.manuallyReconcile(
        state,
        String(input["externalTransactionId"]),
        String(input["paymentId"]),
        actor.name,
        String(input["notes"] ?? "Manual reconciliation"),
      );
    case "closeCashDrawer": {
      const normalized = normalizeTransactionState(state);
      const legacy = normalized.cashDrawers.find(
        (d) =>
          d.id === input["drawerId"] &&
          d.branchId === actor.branchId &&
          d.tenantId === actor.tenantId,
      );
      if (!legacy) throw new Error("Cash drawer was not found in the active branch");
      const currency = getConfigurationRepository().getTenant(actor.tenantId).defaultCurrency;
      return closeCompatibleDrawer(
        normalized,
        actor,
        {
          drawerSessionId: `MIGRATED-${legacy.id}`,
          countedByCurrency: {
            [currency]: parseMajorAmount(input["physicalCount"] as string | number, currency),
          },
          varianceReason: String(input["varianceReason"] ?? ""),
        },
        input["confirmed"] === true,
      );
    }
    case "markBillPending": {
      const billId = String(input["invoiceId"]);
      const timestamp = new Date().toISOString();
      return {
        ...state,
        bills: state.bills.map((bill) =>
          bill.id === billId ? { ...bill, status: "PENDING" as const } : bill,
        ),
        auditEvents: [
          {
            id: `AUD-PENDING-${crypto.randomUUID()}`,
            tenantId: actor.tenantId,
            branchId: actor.branchId,
            time: timestamp,
            actor: actor.name,
            role: actor.role,
            branch: actor.branch,
            module: String(input["module"] ?? "Invoices"),
            action: "Marked invoice pending",
            record: billId,
            before: String(state.bills.find((bill) => bill.id === billId)?.status ?? "UNKNOWN"),
            after: "PENDING - settlement deferred",
          },
          ...state.auditEvents,
        ],
      };
    }
    case "settleInvoice":
      return settlementService.settle(state, {
        ...(input["input"] as Parameters<SettlementService["settle"]>[1]),
        // Cash goes to the signed-in cashier's own drawer and is recorded under their name,
        // never a drawer or name supplied by the browser.
        cashier: actor.name,
        cashierId: actor.id,
      });
    case "applyConfiguredPayment": {
      const invoiceId = String(input["invoiceId"]);
      const paymentMethodId = String(input["paymentMethodId"]);
      const amountMinor = Number(input["amountMinor"]);
      const cashTenderedMinor = Number(
        input["tenderedAmountMinor"] ?? input["cashTenderedMinor"] ?? amountMinor,
      );
      const currencyEvidence =
        input["currencyEvidence"] && typeof input["currencyEvidence"] === "object"
          ? (input["currencyEvidence"] as NonNullable<
              Parameters<typeof paymentOrchestrator.recordCash>[1]["currencyEvidence"]
            >)
          : undefined;
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        throw new Error("Payment amount must be a positive integer in minor units");
      }
      const configuration = getConfigurationRepository();
      const method = configuration
        .listPaymentMethods(actor.tenantId, false)
        .find((candidate) => candidate.id === paymentMethodId);
      if (!method || !method.enabled) throw new Error("Configured payment method is unavailable");
      const invoice = state.bills.find((candidate) => candidate.id === invoiceId);
      if (!invoice) throw new Error("Invoice was not found");
      const invoiceBranchId =
        invoice.branchId ?? configuration.resolveBranch(actor.tenantId, invoice.branch).id;
      if (invoiceBranchId !== actor.branchId) {
        throw new Error("Invoice belongs to another branch");
      }
      const currency = configuration.getTenant(actor.tenantId).defaultCurrency;
      const reference =
        typeof input["reference"] === "string" && input["reference"].trim()
          ? input["reference"].trim().toUpperCase()
          : undefined;
      const terminalId = String(input["terminalId"] ?? actor.deviceId ?? "SERVER-POS");
      if (
        method.metadata["providerOperation"] === "PAYMENT_PROMPT" ||
        method.metadata["providerOperation"] === "QR_PAYMENT"
      ) {
        throw new Error("Provider-initiated payments must use the integration runtime");
      }
      if (method.category === "CASH") {
        const drawer = drawerForCashSale(state, {
          tenantId: actor.tenantId,
          branchId: actor.branchId,
          cashierId: actor.id,
        });
        return paymentOrchestrator.recordCash(state, {
          tenantId: actor.tenantId,
          branchId: actor.branchId,
          drawerSessionId: drawer.id,
          paymentMethodId: method.id,
          invoiceId,
          amountMinor,
          cashTenderedMinor,
          currency,
          actor: actor.name,
          deviceId: terminalId,
          ...(currencyEvidence ? { currencyEvidence } : {}),
        });
      }
      if (method.category === "CARD") {
        return paymentOrchestrator.recordManualTerminalPayment(state, {
          tenantId: actor.tenantId,
          branchId: actor.branchId,
          paymentMethodId: method.id,
          ...(method.providerConnectionId
            ? { providerConnectionId: method.providerConnectionId }
            : {}),
          customerReference: reference ?? `${method.code}-${invoiceId}-${crypto.randomUUID()}`,
          merchantReference: invoiceId,
          amountMinor,
          currency,
          allocations: [{ invoiceId, amountMinor }],
          actor: actor.name,
          deviceId: terminalId,
          terminalReference: terminalId,
          ...(currencyEvidence ? { currencyEvidence } : {}),
          ...(reference ? { authorizationCode: reference } : {}),
        });
      }
      if (method.category === "BANK_TRANSFER") {
        return paymentOrchestrator.recordBankTransferPending(state, {
          tenantId: actor.tenantId,
          branchId: actor.branchId,
          paymentMethodId: method.id,
          ...(method.providerConnectionId
            ? { providerConnectionId: method.providerConnectionId }
            : {}),
          customerReference: reference ?? `${method.code}-${invoiceId}-${crypto.randomUUID()}`,
          merchantReference: invoiceId,
          amountMinor,
          currency,
          allocations: [{ invoiceId, amountMinor }],
          actor: actor.name,
          deviceId: terminalId,
          ...(currencyEvidence ? { currencyEvidence } : {}),
        });
      }
      if (method.category === "DIGITAL_WALLET") {
        if (!reference) throw new Error(`${method.displayName} requires a transaction reference`);
        // The customer may already have paid the till: its receipt is proof, so apply it now.
        const received = method.providerConnectionId
          ? directPaymentByReceipt(state, actor.tenantId, reference, method.providerConnectionId)
          : undefined;
        if (received) {
          if (received.unallocatedAmountMinor === 0)
            throw new Error(`M-Pesa receipt ${reference} has already been used`);
          if (received.unallocatedAmountMinor < amountMinor)
            throw new Error(
              `M-Pesa receipt ${reference} has ${formatMinor(received.unallocatedAmountMinor, received.currency)} left; record the rest separately`,
            );
          return paymentOrchestrator.applyUnallocatedCollection(state, {
            tenantId: actor.tenantId,
            transactionId: received.id,
            allocations: [{ invoiceId, amountMinor }],
            actor: actor.name,
            matchedBy: "RECEIPT_CODE",
            deviceId: terminalId,
          });
        }
        return paymentOrchestrator.submitManualReference(state, {
          tenantId: actor.tenantId,
          branchId: actor.branchId,
          paymentMethodId: method.id,
          ...(method.providerConnectionId
            ? { providerConnectionId: method.providerConnectionId }
            : {}),
          customerReference: reference,
          merchantReference: invoiceId,
          amountMinor,
          currency,
          allocations: [{ invoiceId, amountMinor }],
          actor: actor.name,
          deviceId: terminalId,
          ...(currencyEvidence ? { currencyEvidence } : {}),
        });
      }
      if (method.category === "CREDIT") {
        if (!method.receivableAccountId || !method.metadata["revenueAccountId"]) {
          throw new Error("Credit payment method requires receivable and revenue account mappings");
        }
        if (!invoice.customerId) {
          throw new Error("A verified customer account is required for credit payment");
        }
        return paymentOrchestrator.chargeHouseAccount(state, {
          paymentMethodId: method.id,
          tenantId: actor.tenantId,
          branchId: actor.branchId,
          customerId: invoice.customerId,
          invoiceId,
          amountMinor,
          currency,
          receivableAccountId: method.receivableAccountId,
          revenueAccountId: String(method.metadata["revenueAccountId"]),
          actor: actor.name,
        });
      }
      throw new Error("Payment method has no configured collection workflow");
    }
    case "applyVoucherRedemption":
    case "applyGiftCardRedemption":
    case "applyLoyaltyReward":
      return paymentOrchestrator.recordAuthoritativeCustomerValue(
        state,
        input["input"] as Parameters<
          typeof paymentOrchestrator.recordAuthoritativeCustomerValue
        >[1],
      );
    case "applyReservationDeposit":
      return paymentOrchestrator.applyCustomerDeposit(
        state,
        input["input"] as Parameters<typeof paymentOrchestrator.applyCustomerDeposit>[1],
      );
    case "upsertReconciliationRule":
      return reconciliationEngine.upsertRule(
        state,
        input["input"] as Parameters<ReconciliationEngine["upsertRule"]>[1],
      );
    case "setReconciliationRuleActive":
      return reconciliationEngine.setRuleActive(
        state,
        input["input"] as Parameters<ReconciliationEngine["setRuleActive"]>[1],
      );
    case "recordRiderCollection": {
      const requested = input["input"] as Record<string, unknown>;
      const obligationId = String(requested["obligationId"] ?? "");
      const amountMinor = Number(requested["amountMinor"]);
      const tender = String(requested["tender"] ?? "CASH").toUpperCase();
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        throw new Error("Rider collection amount must be a positive integer in minor units");
      }
      if (!["CASH", "MOBILE_MONEY", "BANK", "OTHER"].includes(tender)) {
        throw new Error("Unsupported rider collection tender");
      }
      const operations = state.paymentOperations;
      const obligation = operations?.custodyObligations.find(
        (candidate) => candidate.id === obligationId && candidate.tenantId === actor.tenantId,
      );
      if (!obligation) throw new Error("Rider custody obligation was not found");
      const collectedOrder = state.orders.find((row) => row.id === obligation.orderId);
      const collectedChannel = getConfigurationRepository()
        .listOrderChannels(actor.tenantId, false)
        .find(
          (row) =>
            row.id === collectedOrder?.channel ||
            row.code === collectedOrder?.channel ||
            row.displayName === collectedOrder?.channel,
        );
      if (!ridersCarryCash(collectedChannel)) {
        throw new Error(
          "Riders do not carry money on this channel. Record the payment on the invoice instead.",
        );
      }
      if (
        !collectedOrder ||
        resolveDeliveryFulfilment(collectedOrder, collectedChannel) !== "OWN_DELIVERY" ||
        !obligation.riderId ||
        ["CANCELLED", "REFUNDED"].includes(collectedOrder.status)
      ) {
        throw new Error(
          "An eligible restaurant delivery with a verified assigned rider is required",
        );
      }
      if (!obligation.custodyAccountId) {
        throw new Error("Configure the rider custody account before recording collection");
      }
      const reference =
        typeof requested["reference"] === "string" ? requested["reference"].trim() : "";
      if (tender !== "CASH" && !reference) {
        throw new Error("A transaction reference is required for non-cash rider collection");
      }

      const configuration = getConfigurationRepository();
      const requestedMethod = String(requested["paymentMethodId"] ?? "");
      const method = configuration
        .listPaymentMethods(actor.tenantId, false)
        .find((candidate) =>
          requestedMethod
            ? candidate.id === requestedMethod || candidate.code === requestedMethod
            : tender === "CASH"
              ? candidate.enabled && candidate.category === "CASH"
              : candidate.enabled &&
                ["DIGITAL_WALLET", "BANK_TRANSFER"].includes(candidate.category),
        );
      if (!method?.enabled) {
        throw new Error("No enabled payment method is configured for this rider collection");
      }

      let remaining = amountMinor;
      const merchantRemaining = Math.max(
        0,
        obligation.merchantAmountDueMinor - obligation.merchantCollectedMinor,
      );
      const merchantAppliedMinor = Math.min(remaining, merchantRemaining);
      remaining -= merchantAppliedMinor;
      const feeRemaining = Math.max(
        0,
        obligation.marketplaceFeeDueMinor - obligation.marketplaceFeeCollectedMinor,
      );
      const marketplaceFeeAppliedMinor = Math.min(remaining, feeRemaining);
      remaining -= marketplaceFeeAppliedMinor;
      const suspenseRemaining = Math.max(
        0,
        obligation.unclassifiedDueMinor - obligation.unclassifiedCollectedMinor,
      );
      const unclassifiedAppliedMinor = Math.min(remaining, suspenseRemaining);
      remaining -= unclassifiedAppliedMinor;
      if (remaining !== 0) {
        throw new Error("Collection exceeds the remaining classified cash-due obligation");
      }

      let next = state;
      let paymentTransactionId: string | undefined;
      if (merchantAppliedMinor > 0) {
        const receivable = state.marketplaceReceivables.find(
          (candidate) =>
            candidate.orderId === obligation.orderId &&
            candidate.tenantId === actor.tenantId &&
            candidate.status !== "CANCELLED",
        );
        if (!receivable) {
          throw new Error("Marketplace receivable was not found for the cash-due order");
        }
        const before = new Set(
          next.paymentOperations?.transactions.map((transaction) => transaction.id) ?? [],
        );
        next = paymentOrchestrator.recordCustodyCollection(next, {
          tenantId: actor.tenantId,
          branchId: obligation.branchId,
          paymentMethodId: method.id,
          merchantReference: obligation.externalOrderId ?? obligation.orderId,
          amountMinor: merchantAppliedMinor,
          currency: obligation.currency,
          custodyAccountId: obligation.custodyAccountId,
          collectionCreditAccountId: receivable.receivableAccount,
          actor: actor.name,
          ...(reference ? { reference } : {}),
          ...(requested["occurredAt"] ? { occurredAt: String(requested["occurredAt"]) } : {}),
        });
        paymentTransactionId = next.paymentOperations?.transactions.find(
          (transaction) => !before.has(transaction.id),
        )?.id;
      }

      return custodyLedger.recordCustomerCollection(next, {
        tenantId: actor.tenantId,
        obligationId,
        amountMinor,
        merchantAppliedMinor,
        marketplaceFeeAppliedMinor,
        unclassifiedAppliedMinor,
        tender: tender as "CASH" | "MOBILE_MONEY" | "BANK" | "OTHER",
        actor: actor.name,
        ...(obligation.riderId ? { riderId: obligation.riderId } : {}),
        ...(obligation.riderName ? { riderName: obligation.riderName } : {}),
        ...(paymentTransactionId ? { paymentTransactionId } : {}),
        ...(reference ? { reference } : {}),
        ...(requested["occurredAt"] ? { occurredAt: String(requested["occurredAt"]) } : {}),
      });
    }
    case "recordDirectCompanyCollection": {
      const requested = input["input"] as Record<string, unknown>;
      const obligationId = String(requested["obligationId"] ?? "");
      const amountMinor = Number(requested["amountMinor"]);
      const paymentMethodId = String(requested["paymentMethodId"] ?? "");
      const reference =
        typeof requested["reference"] === "string"
          ? requested["reference"].trim().toUpperCase()
          : "";
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        throw new Error("Direct collection amount must be a positive integer in minor units");
      }
      const operations = state.paymentOperations;
      const obligation = operations?.custodyObligations.find(
        (candidate) => candidate.id === obligationId && candidate.tenantId === actor.tenantId,
      );
      if (!obligation) throw new Error("Cash-due obligation was not found");

      // The money is recorded as it actually arrived at the restaurant: cash to the
      // drawer, or a Till, card or bank payment. Nobody is assumed to have carried it.
      const configuration = getConfigurationRepository();
      const method = configuration
        .listPaymentMethods(actor.tenantId, false)
        .find(
          (candidate) => candidate.id === paymentMethodId || candidate.code === paymentMethodId,
        );
      if (
        !method?.enabled ||
        !["CASH", "DIGITAL_WALLET", "CARD", "BANK_TRANSFER"].includes(method.category)
      ) {
        throw new Error("Choose an enabled cash, Till, card or bank payment method");
      }
      const receivedInCash = method.category === "CASH";
      if (!receivedInCash && !reference) {
        throw new Error("A transaction reference is required unless the customer paid cash");
      }
      const destinationAccountId = receivedInCash
        ? (method.cashAccountId ?? method.settlementAccountId)
        : (method.clearingAccountId ?? method.settlementAccountId);
      if (!destinationAccountId) {
        throw new Error("This payment method has no account to receive the money yet");
      }

      let remaining = amountMinor;
      const merchantRemaining = Math.max(
        0,
        obligation.merchantAmountDueMinor - obligation.merchantCollectedMinor,
      );
      const merchantAppliedMinor = Math.min(remaining, merchantRemaining);
      remaining -= merchantAppliedMinor;
      const feeRemaining = Math.max(
        0,
        obligation.marketplaceFeeDueMinor - obligation.marketplaceFeeCollectedMinor,
      );
      const marketplaceFeeAppliedMinor = Math.min(remaining, feeRemaining);
      remaining -= marketplaceFeeAppliedMinor;
      const suspenseRemaining = Math.max(
        0,
        obligation.unclassifiedDueMinor - obligation.unclassifiedCollectedMinor,
      );
      const unclassifiedAppliedMinor = Math.min(remaining, suspenseRemaining);
      remaining -= unclassifiedAppliedMinor;
      // The customer sent more than the app asked for. It is theirs, never part of the sale. Cash
      // above it is change, so it is refused here.
      const extraMinor =
        requested["keepOverpayment"] === true && canOverpay(method) && merchantAppliedMinor > 0
          ? remaining
          : 0;
      if (remaining !== extraMinor) {
        throw new Error("Collection exceeds the remaining classified cash-due obligation");
      }

      let next = state;
      let paymentTransactionId: string | undefined;
      if (merchantAppliedMinor > 0) {
        const receivable = state.marketplaceReceivables.find(
          (candidate) =>
            candidate.orderId === obligation.orderId &&
            candidate.tenantId === actor.tenantId &&
            candidate.status !== "CANCELLED",
        );
        if (!receivable) {
          throw new Error("Marketplace receivable was not found for the cash-due order");
        }
        const before = new Set(
          next.paymentOperations?.transactions.map((transaction) => transaction.id) ?? [],
        );
        next = paymentOrchestrator.recordCustodyCollection(next, {
          tenantId: actor.tenantId,
          branchId: obligation.branchId,
          paymentMethodId: method.id,
          merchantReference: obligation.externalOrderId ?? obligation.orderId,
          amountMinor: merchantAppliedMinor + extraMinor,
          ...(extraMinor > 0
            ? {
                appOverpayment: appOverpayment(state, actor.tenantId, obligation, extraMinor),
              }
            : {}),
          currency: obligation.currency,
          custodyAccountId: destinationAccountId,
          collectionCreditAccountId: receivable.receivableAccount,
          collectionPurpose: "DIRECT_COMPANY_COLLECTION",
          actor: actor.name,
          ...(reference ? { reference } : {}),
          ...(requested["occurredAt"] ? { occurredAt: String(requested["occurredAt"]) } : {}),
        });
        paymentTransactionId = next.paymentOperations?.transactions.find(
          (transaction) => !before.has(transaction.id),
        )?.id;
      }
      if (receivedInCash)
        next = cashIntoDrawer(next, actor, obligation, {
          amountMinor,
          reason: `Cash for app order ${obligation.externalOrderId ?? obligation.orderId}`,
          ...(paymentTransactionId ? { paymentTransactionId } : {}),
        });

      return custodyLedger.recordDirectCompanyCollection(next, {
        tenantId: actor.tenantId,
        obligationId,
        amountMinor: amountMinor - extraMinor,
        merchantAppliedMinor,
        marketplaceFeeAppliedMinor,
        unclassifiedAppliedMinor,
        tender: receivedInCash
          ? "CASH"
          : method.category === "DIGITAL_WALLET"
            ? "MOBILE_MONEY"
            : method.category === "BANK_TRANSFER"
              ? "BANK"
              : "OTHER",
        toHolder: receivedInCash
          ? "CASH_DRAWER"
          : method.category === "DIGITAL_WALLET"
            ? "MOBILE_MONEY_TILL"
            : "BANK",
        destinationAccountId,
        actor: actor.name,
        ...(paymentTransactionId ? { paymentTransactionId } : {}),
        ...(reference ? { reference } : {}),
        ...(requested["occurredAt"] ? { occurredAt: String(requested["occurredAt"]) } : {}),
      });
    }
    case "recordRiderBatchRemittance": {
      const requested = input["input"] as Record<string, unknown>;
      const riderName = String(requested["riderName"] ?? "").trim();
      const amountMinor = Number(requested["amountMinor"]);
      const toHolder = String(requested["toHolder"] ?? "").toUpperCase();
      const tender = String(requested["tender"] ?? "CASH").toUpperCase();
      const destinationAccountId = String(requested["destinationAccountId"] ?? "").trim();
      const reference =
        typeof requested["reference"] === "string"
          ? requested["reference"].trim().toUpperCase()
          : "";
      if (!riderName) throw new Error("Rider name is required");
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        throw new Error("Remittance amount must be a positive integer in minor units");
      }
      if (!["CASH_DRAWER", "MOBILE_MONEY_TILL", "BANK"].includes(toHolder)) {
        throw new Error("Unsupported rider remittance destination");
      }
      if (!["CASH", "MOBILE_MONEY", "BANK"].includes(tender)) {
        throw new Error("Unsupported rider remittance tender");
      }
      if (!destinationAccountId) throw new Error("Destination account is required");
      if (tender !== "CASH" && !reference) {
        throw new Error("A transaction reference is required for non-cash remittance");
      }

      const operations = state.paymentOperations;
      if (!operations) throw new Error("Payment operations state was not initialized");
      const destination = operations.accounts.find(
        (account) =>
          account.id === destinationAccountId &&
          account.tenantId === actor.tenantId &&
          account.active &&
          (!account.branchId || account.branchId === actor.branchId),
      );
      if (!destination)
        throw new Error("Destination payment account is unavailable for this branch");
      const expectedAccountType =
        toHolder === "CASH_DRAWER"
          ? "CASH"
          : toHolder === "MOBILE_MONEY_TILL"
            ? "MOBILE_MONEY"
            : "BANK";
      if (destination.type !== expectedAccountType) {
        throw new Error(`Remittance destination must use a ${expectedAccountType} account`);
      }

      const obligations = operations.custodyObligations
        .filter(
          (obligation) =>
            obligation.tenantId === actor.tenantId &&
            obligation.branchId === actor.branchId &&
            obligation.riderName === riderName &&
            !["CANCELLED", "DISPUTED", "REMITTED"].includes(obligation.status) &&
            obligation.collectedMinor > obligation.remittedMinor,
        )
        .sort(
          (left, right) =>
            left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
        );
      const totalOutstanding = obligations.reduce(
        (sum, obligation) =>
          sum +
          (obligation.collectedMinor -
            obligation.remittedMinor -
            (obligation.retainedFeeMinor ?? 0)),
        0,
      );
      if (amountMinor > totalOutstanding) {
        throw new Error("Remittance exceeds rider-held funds");
      }

      let next = state;
      let remaining = amountMinor;
      const byCurrency = new Map<string, number>();
      for (const obligation of obligations) {
        if (remaining <= 0) break;
        const current = next.paymentOperations?.custodyObligations.find(
          (candidate) => candidate.id === obligation.id,
        );
        if (!current) continue;
        const outstanding = Math.max(
          0,
          current.collectedMinor - current.remittedMinor - (current.retainedFeeMinor ?? 0),
        );
        const allocated = Math.min(remaining, outstanding);
        if (allocated <= 0) continue;
        next = custodyLedger.recordRemittance(next, {
          tenantId: actor.tenantId,
          obligationId: current.id,
          amountMinor: allocated,
          tender: tender as "CASH" | "MOBILE_MONEY" | "BANK",
          toHolder: toHolder as "CASH_DRAWER" | "MOBILE_MONEY_TILL" | "BANK",
          destinationAccountId,
          actor: actor.name,
          ...(reference ? { reference } : {}),
          ...(requested["occurredAt"] ? { occurredAt: String(requested["occurredAt"]) } : {}),
        });
        remaining -= allocated;
        byCurrency.set(current.currency, (byCurrency.get(current.currency) ?? 0) + allocated);
      }
      if (remaining !== 0) throw new Error("Rider remittance could not be fully allocated");
      if (toHolder !== "CASH_DRAWER" || tender !== "CASH") return next;
      for (const [currency, handedIn] of byCurrency)
        next = cashIntoDrawer(
          next,
          actor,
          { branchId: actor.branchId, currency },
          { amountMinor: handedIn, reason: `Cash handed in by rider ${riderName}` },
        );
      return next;
    }
    case "recordRiderRemittance": {
      const requested = input["input"] as Record<string, unknown>;
      const toHolder = String(requested["toHolder"] ?? "").toUpperCase();
      if (!["CASH_DRAWER", "MOBILE_MONEY_TILL", "BANK", "OTHER"].includes(toHolder)) {
        throw new Error("Unsupported custody remittance destination");
      }
      const obligation = state.paymentOperations?.custodyObligations.find(
        (item) =>
          item.id === String(requested["obligationId"] ?? "") && item.tenantId === actor.tenantId,
      );
      const account = state.paymentOperations?.accounts.find(
        (item) =>
          item.id === String(requested["destinationAccountId"] ?? "") &&
          item.tenantId === actor.tenantId,
      );
      const accountType =
        toHolder === "CASH_DRAWER"
          ? "CASH"
          : toHolder === "MOBILE_MONEY_TILL"
            ? "MOBILE_MONEY"
            : toHolder === "BANK"
              ? "BANK"
              : null;
      const tender =
        toHolder === "CASH_DRAWER"
          ? "CASH"
          : toHolder === "MOBILE_MONEY_TILL"
            ? "MOBILE_MONEY"
            : "BANK";
      if (
        !obligation ||
        obligation.branchId !== actor.branchId ||
        !obligation.riderId ||
        ["CANCELLED", "DISPUTED", "REMITTED"].includes(obligation.status) ||
        !account?.active ||
        !accountType ||
        account.type !== accountType ||
        account.currency !== obligation.currency ||
        (account.branchId && account.branchId !== obligation.branchId) ||
        account.id === obligation.custodyAccountId ||
        String(requested["tender"] ?? "CASH").toUpperCase() !== tender
      )
        throw new Error("Select a valid receiving account for this rider and branch");
      if (tender !== "CASH" && !String(requested["reference"] ?? "").trim())
        throw new Error("A transaction reference is required for non-cash handover");
      const handedIn = custodyLedger.recordRemittance(state, {
        tenantId: actor.tenantId,
        obligationId: String(requested["obligationId"] ?? ""),
        amountMinor: Number(requested["amountMinor"]),
        tender: String(requested["tender"] ?? "CASH").toUpperCase() as
          "CASH" | "MOBILE_MONEY" | "BANK" | "OTHER",
        toHolder: toHolder as "CASH_DRAWER" | "MOBILE_MONEY_TILL" | "BANK" | "OTHER",
        destinationAccountId: String(requested["destinationAccountId"] ?? ""),
        actor: actor.name,
        ...(requested["reference"] ? { reference: String(requested["reference"]) } : {}),
        ...(requested["occurredAt"] ? { occurredAt: String(requested["occurredAt"]) } : {}),
      });
      if (toHolder !== "CASH_DRAWER") return handedIn;
      return cashIntoDrawer(handedIn, actor, obligation, {
        amountMinor: Number(requested["amountMinor"]),
        reason: `Cash for ${obligation.orderId} handed in by rider ${obligation.riderName ?? obligation.riderId}`,
      });
    }
    case "automaticPaymentMatching":
      return reconciliationEngine.automaticallyMatchPayments(
        state,
        input["input"] as Parameters<ReconciliationEngine["automaticallyMatchPayments"]>[1],
      );
    case "manualPaymentMatch":
      return reconciliationEngine.manuallyMatch(
        state,
        input["input"] as Parameters<ReconciliationEngine["manuallyMatch"]>[1],
      );
    case "applyUnallocatedPayment": {
      // A person confirms which bill a payment that arrived without a prompt belongs to.
      const transactionId = String(input["transactionId"] ?? "");
      const invoiceId = String(input["invoiceId"] ?? "");
      const normalized = normalizeTransactionState(state);
      const payment = normalized.paymentOperations?.transactions.find(
        (item) => item.id === transactionId && item.tenantId === actor.tenantId,
      );
      if (!payment) throw new Error("Payment was not found");
      if (payment.branchId !== actor.branchId)
        throw new Error("Switch to the payment's branch to apply it");
      const bill = normalized.bills.find(
        (item) => item.id === invoiceId && (item.tenantId ?? actor.tenantId) === actor.tenantId,
      );
      if (!bill) throw new Error("Bill was not found");
      const requested = Number(input["amountMinor"] ?? 0);
      const amountMinor =
        requested > 0
          ? requested
          : Math.min(payment.unallocatedAmountMinor, openBalanceMinor(bill, payment.currency));
      return paymentOrchestrator.applyUnallocatedCollection(normalized, {
        tenantId: actor.tenantId,
        transactionId,
        allocations: [{ invoiceId, amountMinor }],
        actor: actor.name,
        matchedBy: "CASHIER_CONFIRMED",
      });
    }
    case "settleOverpayment":
      return settleOverpayment(state, actor, input);
    case "decideOverpayment":
      return decideOverpayment(state, actor, input);
    case "finishOverpaymentRefund":
      return finishOverpaymentRefund(state, actor, input);
    case "keepOverpaymentAsCredit":
      return keepOverpaymentAsCredit(state, actor, input);
    case "holdOverpayment":
      return holdUnallocatedAsOverpayment(state, actor, input);
    case "payOutTips":
      return payOutTips(state, actor, input);
    case "undoTipPayout":
      return undoTipPayout(state, actor, input);
    case "resolveReconciliationException":
      return reconciliationEngine.resolveException(
        state,
        input["input"] as Parameters<ReconciliationEngine["resolveException"]>[1],
      );
    case "openPaymentDrawer": {
      const requested = input["input"] as Parameters<typeof paymentOrchestrator.openDrawer>[1];
      if (requested.tenantId !== actor.tenantId || requested.branchId !== actor.branchId)
        throw new Error("Cash drawer must belong to the active tenant and branch");
      if (
        requested.employeeId !== actor.id &&
        !actor.permissions.includes(permissions.reconciliationApprove)
      )
        throw new Error("Cannot open another cashier's drawer");
      const opening = openingFloatCheck(state, actor, requested);
      return paymentOrchestrator.openDrawer(state, {
        tenantId: requested.tenantId,
        branchId: requested.branchId,
        employeeId: requested.employeeId,
        openingFloatMinor: requested.openingFloatMinor,
        currency: requested.currency,
        ...(requested.deviceId ? { deviceId: requested.deviceId } : {}),
        ...opening,
        actor: actor.id,
      });
    }
    case "recordDrawerCashMovement": {
      const movement = prepareDrawerCashMovement(state, actor, input);
      // Above the branch's approval limit the pay-out waits for a supervisor.
      if (payoutNeedsApproval(state, actor, movement)) return requestPayout(state, actor, movement);
      return paymentOrchestrator.addCashMovement(state, {
        tenantId: actor.tenantId,
        branchId: actor.branchId,
        drawerSessionId: movement.drawer.id,
        type: movement.type,
        amountMinor: movement.amountMinor,
        currency: movement.drawer.baseCurrency,
        reason: movement.reason,
        actor: actor.name,
        // Recording cash in or out needs cash.adjust, so the recorder is the approver.
        ...(movement.outflow ? { approvedBy: actor.name } : {}),
      });
    }
    case "decideDrawerPayout":
      return decidePayout(state, actor, input);
    case "cancelDrawerPayout":
      return cancelPayout(state, actor, input);
    case "closePaymentDrawer": {
      const requested = input["input"] as Parameters<typeof paymentOrchestrator.closeDrawer>[1] & {
        confirmed?: boolean;
        varianceReason?: string;
      };
      const drawer = state.paymentOperations?.drawerSessions.find(
        (d) =>
          d.id === requested.drawerSessionId &&
          d.branchId === actor.branchId &&
          d.tenantId === actor.tenantId,
      );
      if (!drawer || requested.tenantId !== actor.tenantId)
        throw new Error("Cash drawer was not found in the active branch");
      return closeCompatibleDrawer(
        state,
        actor,
        {
          drawerSessionId: drawer.id,
          countedByCurrency: {
            ...requested.countedByCurrency,
            [drawer.baseCurrency]: requested.countedCashMinor,
          },
          varianceReason: requested.varianceReason,
        },
        requested.confirmed === true,
      );
    }
    case "approveDrawerVariance": {
      const requested = input["input"] as Parameters<
        typeof paymentOrchestrator.approveDrawerVariance
      >[1];
      if (
        requested.tenantId !== actor.tenantId ||
        !actor.permissions.includes(permissions.cashAdjust) ||
        !actor.permissions.includes(permissions.reconciliationApprove) ||
        !state.paymentOperations?.drawerSessions.some(
          (d) =>
            d.id === requested.drawerSessionId &&
            d.branchId === actor.branchId &&
            d.tenantId === actor.tenantId,
        )
      )
        throw new Error("Approving a cash difference needs the right permission in this branch");
      return paymentOrchestrator.approveDrawerVariance(state, {
        ...requested,
        approvedBy: actor.id,
      });
    }
    case "importBankTransactions":
      return reconciliationEngine.importBankTransactions(
        state,
        input["input"] as Parameters<ReconciliationEngine["importBankTransactions"]>[1],
      );
    case "importSettlementBatches":
      return (
        input["inputs"] as Array<Parameters<ReconciliationEngine["importSettlement"]>[1]>
      ).reduce(
        (next, settlement) => reconciliationEngine.importSettlement(next, settlement).state,
        state,
      );
    case "matchSettlementToBank":
      return reconciliationEngine.matchSettlementToBank(
        state,
        input["input"] as Parameters<ReconciliationEngine["matchSettlementToBank"]>[1],
      );
    case "postSettlement":
      return reconciliationEngine.postSettlement(
        state,
        input["input"] as Parameters<ReconciliationEngine["postSettlement"]>[1],
      );
    case "prepareDayClose":
      return reconciliationEngine.prepareDayClose(
        state,
        input["input"] as Parameters<ReconciliationEngine["prepareDayClose"]>[1],
      );
    case "closeDay": {
      const requested = input["input"] as {
        dayCloseId: string;
        confirmed?: boolean;
        drawerCounts?: DrawerCount[];
      };
      const day = state.paymentOperations?.dayCloses.find(
        (d) =>
          d.id === requested.dayCloseId &&
          d.branchId === actor.branchId &&
          d.tenantId === actor.tenantId,
      );
      if (!day) throw new Error("Day close was not found in the active branch");
      return closeBusinessDay(state, actor, {
        businessDate: day.businessDate,
        drawerCounts: requested.drawerCounts ?? [],
        confirmed: requested.confirmed === true,
        ...(typeof input["mpesaCarryOverReason"] === "string"
          ? { mpesaCarryOverReason: input["mpesaCarryOverReason"] }
          : {}),
      });
    }
    case "reopenDay":
      return reopenBusinessDay(state, actor, {
        dayCloseId: input["dayCloseId"],
        reason: input["reason"],
      });
    case "recordPeriodClose": {
      return closeBusinessDay(state, actor, {
        businessDate: String(input["businessDate"]),
        drawerCounts: (input["drawerCounts"] as DrawerCount[] | undefined) ?? [],
        confirmed: input["confirmed"] === true,
        ...(typeof input["mpesaCarryOverReason"] === "string"
          ? { mpesaCarryOverReason: input["mpesaCarryOverReason"] }
          : {}),
      });
    }
    case "recordReceiptReprint": {
      const receiptId = String(input["receiptId"]);
      const timestamp = new Date().toISOString();
      return {
        ...state,
        receipts: state.receipts.map((receipt) =>
          receipt.id === receiptId
            ? {
                ...receipt,
                reprints: [
                  {
                    requestedBy: actor.name,
                    approvedBy: actor.name,
                    reason: String(input["reason"] ?? "Authorized reprint"),
                    timestamp,
                  },
                  ...receipt.reprints,
                ],
              }
            : receipt,
        ),
      };
    }
    default:
      throw new Error(`Unsupported mutation ${action}`);
  }
}

function structuredCloneSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
