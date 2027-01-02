import {
  overpaymentDaySummary,
  overpaymentsWaitingOnDrawer,
  type OverpaymentDaySummary,
  type OverpaymentPolicy,
  type OverpaymentPolicyInput,
} from "@/payments/overpayments";
import { tipDaySummary, type TipDaySummary } from "@/payments/tip-payouts";
import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { mpesaDaySummary, type MpesaDaySummary } from "@/payments/mpesa-day-summary";
import { deliveryDaySummary, type DeliveryDaySummary } from "@/delivery/delivery-day-summary";
import { deliveriesOfDay, deliveryTotals, type DeliveryTotals } from "@/delivery/delivery-list";
import type { ServerActor } from "@/lib/seramet-auth";
import { normalizeTransactionState, type TransactionState } from "@/lib/transaction-engine";
import { businessDateForTimestamp } from "@/lib/business-date";
import {
  financialCloseReadiness,
  projectFinancialLifecycle,
  type DayCloseReadinessIssue,
} from "@/lib/financial-lifecycle";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import { ReconciliationEngine } from "@/payments/reconciliation-engine";
import {
  assertMinorAmount,
  formatMinor,
  majorFromMinor,
  parseMajorAmount,
  sumMinor,
} from "@/payments/money";
import type { CashDrawerSession, CashMovement, DayClose } from "@/payments/types";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { permissions } from "@/platform/permissions";
import { marketplaceDaySummary, type MarketplaceDayRow } from "@/payments/marketplace-day-summary";
export class DailyClosingError extends Error {
  readonly code: "PERMISSION_DENIED" | "INVALID_STATE_TRANSITION";
  constructor(
    message: string,
    public readonly status = 409,
  ) {
    super(message);
    this.code = status === 403 ? "PERMISSION_DENIED" : "INVALID_STATE_TRANSITION";
  }
}

export type ClosingMode = "SUPERVISOR_DAILY_CLOSE" | "MULTI_CASHIER_SHIFTS";
export const closingMutationActions = new Set([
  "closeBusinessDay",
  "closeCashierShift",
  "closeDay",
  "recordPeriodClose",
  "configureDailyClosing",
]);
export const unresolvedClosingPaymentStatuses = new Set([
  "CREATED",
  "PENDING",
  "AWAITING_CUSTOMER",
  "PROCESSING",
  "AUTHORIZED",
  "PARTIALLY_PAID",
  "REFUND_PENDING",
]);
export type ClosingPolicy = {
  id: string;
  tenantId: string;
  branchId: string;
  mode: ClosingMode;
  materialVarianceMinor: number;
  recipientUserIds: string[];
  /** Local time (minutes after midnight) the daily summary goes out; defaults to the day's end. */
  summarySendMinutes?: number;
  /** How cash is handled at the branch's tills. Read through `cashControls()`. */
  cashControls?: Partial<CashControls>;
  /** What cashiers may do with money paid above the bill (`payments/overpayments.ts`). */
  overpayments?: Partial<OverpaymentPolicy>;
  updatedBy: string;
  updatedAt: string;
};
/**
 * Branch cash handling, set in closing settings. Nothing here has a business default amount.
 * Defaults are the safe ones: no standard float check, every pay-out by someone who is not a
 * supervisor needs a supervisor, and blind count on.
 */
export type CashControls = {
  /**
   * The float every drawer opens with (imprest float). A count that differs needs a reason;
   * cash above it at the end of the shift goes to the safe.
   */
  standardFloatMinor?: number;
  /**
   * Paid out and petty cash above this amount, by someone who is not a supervisor, need a
   * supervisor's approval before the cash leaves the drawer. Unset (or 0): every one does.
   */
  payoutApprovalLimitMinor?: number;
  /** Cashiers count their drawer without seeing the expected cash (on unless switched off). */
  blindCount: boolean;
};

export function cashControls(policy: Pick<ClosingPolicy, "cashControls">): CashControls {
  const set = policy.cashControls ?? {};
  return {
    ...(set.standardFloatMinor !== undefined ? { standardFloatMinor: set.standardFloatMinor } : {}),
    ...(set.payoutApprovalLimitMinor !== undefined
      ? { payoutApprovalLimitMinor: set.payoutApprovalLimitMinor }
      : {}),
    blindCount: set.blindCount ?? true,
  };
}

/** A settings change: a number sets an amount, null clears it, undefined keeps it. */
export type CashControlsInput = {
  standardFloatMinor?: number | null;
  payoutApprovalLimitMinor?: number | null;
  blindCount?: boolean;
};

function mergeCashControls(
  prior: Partial<CashControls> | undefined,
  input: CashControlsInput | undefined,
): Partial<CashControls> | undefined {
  if (!input) return prior;
  const next: Partial<CashControls> = { ...(prior ?? {}) };
  for (const key of ["standardFloatMinor", "payoutApprovalLimitMinor"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (value === null) {
      delete next[key];
      continue;
    }
    assertMinorAmount(value, key === "standardFloatMinor" ? "Standard float" : "Approval limit");
    if (value < 0)
      throw new DailyClosingError(
        key === "standardFloatMinor"
          ? "The standard float cannot be negative"
          : "The pay-out approval limit cannot be negative",
        400,
      );
    next[key] = value;
  }
  if (input.blindCount !== undefined) {
    if (typeof input.blindCount !== "boolean")
      throw new DailyClosingError("Blind count must be on or off", 400);
    next.blindCount = input.blindCount;
  }
  return next;
}

const overpaymentChoices = ["cash", "invoice", "credit", "tip", "refund"] as const;

function mergeOverpaymentPolicy(
  prior: Partial<OverpaymentPolicy> | undefined,
  input: OverpaymentPolicyInput | undefined,
): Partial<OverpaymentPolicy> | undefined {
  if (!input) return prior;
  const next: Partial<OverpaymentPolicy> = { ...(prior ?? {}) };
  for (const key of overpaymentChoices) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean")
      throw new DailyClosingError("Each extra-money choice must be on or off", 400);
    next[key] = value;
  }
  if (input.approvalLimitMinor === null) delete next.approvalLimitMinor;
  else if (input.approvalLimitMinor !== undefined) {
    assertMinorAmount(input.approvalLimitMinor, "Approval limit");
    if (input.approvalLimitMinor < 0)
      throw new DailyClosingError("The approval limit cannot be negative", 400);
    next.approvalLimitMinor = input.approvalLimitMinor;
  }
  return next;
}

export type DrawerCount = {
  drawerSessionId: string;
  countedByCurrency: Record<string, number>;
  varianceReason?: string;
};
export type DailyClosingReport = {
  reference: string;
  /** An automatic end-of-day summary of a day nobody has closed yet. */
  provisional?: boolean;
  mode: ClosingMode;
  restaurant: string;
  branch: string;
  timeZone: string;
  cutoffMinutes: number;
  supervisorId: string;
  operatorNames?: Record<string, string>;
  drawers: CashDrawerSession[];
  cashMovements: CashMovement[];
  outstandingInvoices: Array<{ id: string; balanceMinor: number }>;
  nonblocking: DayCloseReadinessIssue[];
  recipientUserIds: string[];
  invoices: TransactionState["bills"];
  voidedInvoiceIds: string[];
  mpesa?: MpesaDaySummary;
  /** Money customers paid above their bills. Absent when there is none. */
  overpayments?: OverpaymentDaySummary;
  /** Tips left for staff and paid to them. Absent when there is none. */
  tips?: TipDaySummary;
  marketplace?: MarketplaceDayRow[];
  delivery?: DeliveryDaySummary;
  /** Every delivery ordered this day. Absent on days closed before it was recorded. */
  deliveries?: DeliveryTotals;
  // Why M-Pesa payments not yet on a bill were carried over to the next day.
  mpesaCarryOverReason?: string;
};

export function closingPolicy(
  state: TransactionState,
  tenantId: string,
  branchId: string,
): ClosingPolicy {
  return (
    state.paymentOperations?.closingPolicies?.find(
      (p) => p.tenantId === tenantId && p.branchId === branchId,
    ) ?? {
      id: branchId,
      tenantId,
      branchId,
      mode: "SUPERVISOR_DAILY_CLOSE",
      materialVarianceMinor: 50_000,
      recipientUserIds: [],
      updatedBy: "default",
      updatedAt: "",
    }
  );
}

export function closingStateForReader(
  state: TransactionState,
  canReadReports: boolean,
): TransactionState {
  if (canReadReports || !state.paymentOperations) return state;
  // Blind count: someone who may not read reconciliations does not see what an open drawer
  // should hold, so their count is their own. Closed drawers keep their recorded figures.
  const blind = new Set(
    (state.paymentOperations.closingPolicies ?? [])
      .filter((policy) => cashControls(policy).blindCount)
      .map((policy) => `${policy.tenantId}:${policy.branchId}`),
  );
  const hidden = (drawer: CashDrawerSession) =>
    drawer.status === "OPEN" &&
    // A branch without saved settings uses the default: blind count on.
    (blind.has(`${drawer.tenantId}:${drawer.branchId}`) ||
      !(state.paymentOperations!.closingPolicies ?? []).some(
        (policy) => policy.tenantId === drawer.tenantId && policy.branchId === drawer.branchId,
      ));
  return {
    ...state,
    paymentOperations: {
      ...state.paymentOperations,
      drawerSessions: state.paymentOperations.drawerSessions.map((drawer) =>
        hidden(drawer)
          ? {
              ...drawer,
              expectedCashMinor: 0,
              expectedHidden: true as const,
              currencyBalances: Object.fromEntries(
                Object.entries(drawer.currencyBalances).map(([currency, balance]) => [
                  currency,
                  { openingFloatMinor: balance.openingFloatMinor, expectedCashMinor: 0 },
                ]),
              ),
            }
          : drawer,
      ),
      dayCloses: state.paymentOperations.dayCloses.map((day) => ({
        ...day,
        snapshot: undefined,
        snapshots: [],
      })),
      closingPolicies: state.paymentOperations.closingPolicies?.map((policy) => ({
        ...policy,
        recipientUserIds: [],
      })),
    },
  };
}

function scope(actor: ServerActor, tenantId: string, branchId: string, permission: string) {
  if (
    actor.tenantId !== tenantId ||
    actor.branchId !== branchId ||
    !actor.assignedBranchIds.includes(branchId)
  ) {
    throw new DailyClosingError("Closing requires the authorized active tenant and branch", 403);
  }
  if (!actor.permissions.includes(permission))
    throw new DailyClosingError(`Permission ${permission} is required`, 403);
}

export function configureClosing(
  state: TransactionState,
  actor: ServerActor,
  input: {
    branchId: string;
    mode: ClosingMode;
    materialVarianceMinor: number;
    recipientUserIds: string[];
    summarySendMinutes?: number;
    cashControls?: CashControlsInput;
    overpayments?: OverpaymentPolicyInput;
  },
) {
  if (state.tenantId !== actor.tenantId)
    throw new DailyClosingError("Cross-tenant closing configuration denied");
  scope(actor, actor.tenantId, input.branchId, permissions.reconciliationApprove);
  if (!["SUPERVISOR_DAILY_CLOSE", "MULTI_CASHIER_SHIFTS"].includes(input.mode))
    throw new DailyClosingError("Invalid closing mode");
  assertMinorAmount(input.materialVarianceMinor, "Material variance threshold");
  if (input.materialVarianceMinor <= 0)
    throw new DailyClosingError("Material variance threshold must be positive");
  const next = normalizeTransactionState(state);
  const operations = next.paymentOperations!;
  const prior = closingPolicy(next, actor.tenantId, input.branchId);
  if (
    prior.mode !== input.mode &&
    operations.drawerSessions.some(
      (d) => d.branchId === input.branchId && ["OPEN", "REVIEW_REQUIRED"].includes(d.status),
    )
  ) {
    throw new DailyClosingError(
      "Resolve active drawer reconciliations before changing closing mode",
    );
  }
  const repository = getConfigurationRepository();
  const ids = [...new Set(input.recipientUserIds)];
  if (ids.length > 20) throw new DailyClosingError("At most 20 report recipients are supported");
  for (const id of ids) {
    const recipient = repository.getUserSession(actor.tenantId, id);
    if (!recipient.email || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(recipient.email))
      throw new DailyClosingError("Report recipients need a valid email address");
    if (
      !recipient.assignedBranchIds.includes(input.branchId) ||
      !recipient.permissions.includes(permissions.reconciliationView)
    ) {
      throw new DailyClosingError(
        "Report recipients require branch access and reconciliation view permission",
      );
    }
  }
  // Settings that don't send a send time or cash controls keep the ones already chosen.
  const controls = mergeCashControls(prior.cashControls, input.cashControls);
  const extra = mergeOverpaymentPolicy(prior.overpayments, input.overpayments);
  const sendMinutes = input.summarySendMinutes ?? prior.summarySendMinutes;
  if (sendMinutes !== undefined) {
    const cutoff = context(actor.tenantId, input.branchId).businessDayCutoffMinutes;
    if (!Number.isInteger(sendMinutes) || sendMinutes < cutoff || sendMinutes >= 1_440)
      throw new DailyClosingError("Pick a send time after the business day ends", 400);
  }
  operations.closingPolicies = [
    ...(operations.closingPolicies ?? []).filter((p) => p.branchId !== input.branchId),
    {
      id: input.branchId,
      tenantId: actor.tenantId,
      branchId: input.branchId,
      mode: input.mode,
      materialVarianceMinor: input.materialVarianceMinor,
      recipientUserIds: ids,
      ...(sendMinutes !== undefined ? { summarySendMinutes: sendMinutes } : {}),
      ...(controls ? { cashControls: controls } : {}),
      ...(extra ? { overpayments: extra } : {}),
      updatedBy: actor.id,
      updatedAt: new Date().toISOString(),
    },
  ];
  return next;
}

function context(tenantId: string, branchId: string) {
  const repository = getConfigurationRepository();
  const branch = repository.getBranch(tenantId, branchId);
  const tenant = repository.getTenant(tenantId);
  return {
    tenant,
    branch,
    timeZone: branch.timezone ?? tenant.timezone,
    businessDayCutoffMinutes: branchCutoffMinutes(branch),
  };
}

/**
 * The business day a drawer is reconciled on. Normally the day it was opened. A drawer that was
 * left open across days and then ended holds cash from all of them, so it belongs to the last
 * day it took cash: its earlier days can then close without it, and its one count is checked
 * when that last day closes. It is worked out once, when the drawer is ended, and stored on the
 * drawer, so the close, its report and the financial summary all read the same day.
 */
function drawerCloseDay(
  state: TransactionState,
  drawer: CashDrawerSession,
  accounting: { timeZone: string; businessDayCutoffMinutes: number },
) {
  const day = (at: string) =>
    businessDateForTimestamp(at, accounting.timeZone, accounting.businessDayCutoffMinutes);
  const opened = drawer.businessDate ?? day(drawer.openedAt);
  if (drawer.status === "OPEN") return opened;
  return (state.paymentOperations?.cashMovements ?? [])
    .filter((movement) => movement.drawerSessionId === drawer.id)
    .map((movement) => day(movement.timestamp))
    .reduce((latest, date) => (date > latest ? date : latest), opened);
}

export function drawersForDay(
  state: TransactionState,
  tenantId: string,
  branchId: string,
  businessDate: string,
) {
  const accounting = context(tenantId, branchId);
  return (state.paymentOperations?.drawerSessions ?? []).filter(
    (d) =>
      d.tenantId === tenantId &&
      d.branchId === branchId &&
      (d.businessDate ??
        businessDateForTimestamp(
          d.openedAt,
          accounting.timeZone,
          accounting.businessDayCutoffMinutes,
        )) === businessDate,
  );
}

function finalizeDrawer(
  state: TransactionState,
  actor: ServerActor,
  count: DrawerCount,
  policy: ClosingPolicy,
) {
  const drawer = state.paymentOperations?.drawerSessions.find(
    (d) =>
      d.id === count.drawerSessionId &&
      d.branchId === actor.branchId &&
      d.tenantId === actor.tenantId,
  );
  if (!drawer || drawer.status !== "OPEN")
    throw new DailyClosingError("Open drawer was not found in the active branch");
  const waiting = (state.paymentOperations?.cashRequests ?? []).filter(
    (request) => request.drawerSessionId === drawer.id && request.status === "PENDING",
  ).length;
  if (waiting)
    throw new DailyClosingError(
      `${waiting} pay-out request${waiting === 1 ? " is" : "s are"} waiting for approval on this drawer. Approve or reject ${waiting === 1 ? "it" : "them"} first.`,
    );
  if (overpaymentsWaitingOnDrawer(state.paymentOperations, drawer.id).length)
    throw new DailyClosingError(
      "Extra money to be returned from this drawer is waiting for approval. Approve or reject it in Payments first.",
    );
  const currencies = Object.keys(drawer.currencyBalances).sort();
  if (currencies.join() !== Object.keys(count.countedByCurrency).sort().join())
    throw new DailyClosingError("Count every drawer currency exactly once");
  let hasVariance = false;
  let materialVariance = false;
  for (const currency of currencies) {
    const counted = count.countedByCurrency[currency]!;
    assertMinorAmount(counted, "Counted cash");
    if (counted < 0) throw new DailyClosingError("Counted cash cannot be negative");
    const variance = sumMinor([counted, -drawer.currencyBalances[currency]!.expectedCashMinor]);
    hasVariance ||= variance !== 0;
    // A foreign-currency variance cannot be compared with the base-currency threshold without FX evidence.
    materialVariance ||=
      currency !== drawer.baseCurrency
        ? variance !== 0
        : Math.abs(variance) >= policy.materialVarianceMinor;
  }
  if (hasVariance && !count.varianceReason?.trim())
    throw new DailyClosingError("A cash variance explanation is required");
  if (
    materialVariance &&
    (!actor.permissions.includes(permissions.cashAdjust) ||
      !actor.permissions.includes(permissions.reconciliationApprove))
  ) {
    throw new DailyClosingError(
      "A cash difference this large needs approval from someone who can adjust cash and close the day",
    );
  }
  let next = paymentOrchestrator.closeDrawer(state, {
    tenantId: actor.tenantId,
    drawerSessionId: drawer.id,
    actor: actor.id,
    countedCashMinor: count.countedByCurrency[drawer.baseCurrency]!,
    countedByCurrency: count.countedByCurrency,
    largeVarianceThresholdMinor: policy.materialVarianceMinor,
  });
  if (hasVariance && materialVariance) {
    next = paymentOrchestrator.approveDrawerVariance(next, {
      tenantId: actor.tenantId,
      drawerSessionId: drawer.id,
      approvedBy: actor.id,
      reason: count.varianceReason!.trim(),
    });
  }
  const closed = next.paymentOperations!.drawerSessions.find((d) => d.id === drawer.id)!;
  if (hasVariance && !materialVariance) closed.status = "CLOSED";
  // A drawer left open across days is reconciled on its last day of cash, with all its cash.
  closed.businessDate = drawerCloseDay(next, closed, context(actor.tenantId, actor.branchId));
  if (hasVariance) closed.varianceReason = count.varianceReason!.trim();
  const legacy = next.cashDrawers.find((d) => `MIGRATED-${d.id}` === closed.id);
  if (legacy) {
    legacy.status = "APPROVED";
    legacy.physicalCount = majorFromMinor(closed.countedCashMinor!, closed.baseCurrency);
    legacy.variance = majorFromMinor(closed.varianceMinor!, closed.baseCurrency);
    legacy.closedAt = closed.closedAt;
    legacy.supervisor = actor.id;
  }
  return next;
}

export function closeCashierShift(state: TransactionState, actor: ServerActor, count: DrawerCount) {
  if (state.tenantId !== actor.tenantId)
    throw new DailyClosingError("Cross-tenant shift closure denied");
  scope(actor, actor.tenantId, actor.branchId, permissions.cashClose);
  const policy = closingPolicy(state, actor.tenantId, actor.branchId);
  // Supervisor-led branches still need a way to count one cashier's drawer when two or more
  // cashiers took cash that day; only a supervisor may do it, never the cashier alone.
  if (
    policy.mode !== "MULTI_CASHIER_SHIFTS" &&
    !actor.permissions.includes(permissions.reconciliationApprove)
  )
    throw new DailyClosingError(
      "In this branch one person closes the day. Ask someone who can close the day to count this drawer",
    );
  const drawer = state.paymentOperations?.drawerSessions.find(
    (d) =>
      d.id === count.drawerSessionId &&
      d.tenantId === actor.tenantId &&
      d.branchId === actor.branchId,
  );
  if (!drawer) throw new DailyClosingError("Cashier drawer was not found");
  if (
    drawer.employeeId !== actor.id &&
    !actor.permissions.includes(permissions.reconciliationApprove)
  )
    throw new DailyClosingError("Cannot close another cashier's shift");
  if (drawer.status !== "OPEN") throw new DailyClosingError("This shift is already finalized");
  return finalizeDrawer(state, actor, count, policy);
}

export function closeCompatibleDrawer(
  state: TransactionState,
  actor: ServerActor,
  count: DrawerCount,
  confirmed: boolean,
) {
  if (!confirmed) throw new DailyClosingError("Explicit drawer confirmation is required");
  if (state.tenantId !== actor.tenantId)
    throw new DailyClosingError("Cross-tenant shift closure denied");
  scope(actor, actor.tenantId, actor.branchId, permissions.cashClose);
  const policy = closingPolicy(state, actor.tenantId, actor.branchId);
  if (policy.mode === "MULTI_CASHIER_SHIFTS") return closeCashierShift(state, actor, count);
  if (!actor.permissions.includes(permissions.reconciliationApprove))
    throw new DailyClosingError(
      "In this branch one person closes the day. Ask someone who can close the day to count this drawer",
    );
  return finalizeDrawer(state, actor, count, policy);
}

/** Reopen only the active, assigned branch's day; preserve all prior snapshots. */
export function reopenBusinessDay(
  state: TransactionState,
  actor: ServerActor,
  input: { dayCloseId: unknown; reason: unknown },
) {
  scope(actor, actor.tenantId, actor.branchId, permissions.dayCloseReopen);
  if (state.tenantId !== actor.tenantId)
    throw new DailyClosingError("Closing requires the authorized active tenant and branch", 403);
  if (
    typeof input.dayCloseId !== "string" ||
    typeof input.reason !== "string" ||
    !input.reason.trim()
  )
    throw new DailyClosingError("Day-close identifier and reopen reason are required");
  const day = state.paymentOperations?.dayCloses.find(
    (candidate) =>
      candidate.id === input.dayCloseId &&
      candidate.tenantId === actor.tenantId &&
      candidate.branchId === actor.branchId,
  );
  if (!day || day.status !== "CLOSED")
    throw new DailyClosingError("Closed business day was not found in the active branch");
  return new ReconciliationEngine().reopenDay(state, {
    tenantId: actor.tenantId,
    dayCloseId: day.id,
    actor: actor.name,
    reason: input.reason,
  });
}

/**
 * Splits what is unfinished on a day into what stops it closing and what may be carried over:
 * unpaid invoices stay owed, with the served orders they cover. The close itself and the
 * Period Close page both use this, so the page never calls a day ready that would be refused.
 */
export function classifyCloseReadiness(
  state: TransactionState,
  scope: {
    tenantId: string;
    branchId: string;
    businessDate: string;
    timeZone: string;
    businessDayCutoffMinutes: number;
  },
) {
  const readiness = financialCloseReadiness(state, scope);
  const outstanding = state.bills.filter(
    (b) =>
      b.branchId === scope.branchId &&
      (b.businessDate ??
        businessDateForTimestamp(b.issuedAt, scope.timeZone, scope.businessDayCutoffMinutes)) ===
        scope.businessDate &&
      ["OPEN", "PARTIAL", "PENDING"].includes(b.status) &&
      !["PAID", "PROVIDER_RECEIVABLE"].includes(b.paymentStatus),
  );
  const invoiceOrderIds = new Set(
    outstanding
      .flatMap((b) => b.orderIds)
      .filter((id) =>
        state.orders.some(
          (order) =>
            order.id === id &&
            ["SERVED", "BILL_REQUESTED", "AWAITING_PAYMENT", "PARTIALLY_PAID"].includes(
              order.status,
            ),
        ),
      ),
  );
  const nonblocking = readiness.filter(
    (i) =>
      (i.code === "UNSETTLED_INVOICE" && outstanding.some((b) => b.id === i.sourceId)) ||
      (i.code === "OPEN_ORDER" && invoiceOrderIds.has(i.sourceId)),
  );
  return {
    outstanding,
    nonblocking,
    blockers: readiness.filter((i) => !nonblocking.includes(i)),
  };
}

export function closeBusinessDay(
  state: TransactionState,
  actor: ServerActor,
  input: {
    businessDate: string;
    drawerCounts: DrawerCount[];
    confirmed: boolean;
    mpesaCarryOverReason?: string;
  },
) {
  if (state.tenantId !== actor.tenantId)
    throw new DailyClosingError("Cross-tenant business-day closure denied");
  scope(actor, actor.tenantId, actor.branchId, permissions.reconciliationApprove);
  if (input.confirmed !== true)
    throw new DailyClosingError("Explicit business-day confirmation is required");
  const accounting = context(actor.tenantId, actor.branchId);
  const currentDate = businessDateForTimestamp(
    new Date(),
    accounting.timeZone,
    accounting.businessDayCutoffMinutes,
  );
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(input.businessDate) ||
    !Number.isFinite(Date.parse(`${input.businessDate}T12:00:00.000Z`)) ||
    new Date(`${input.businessDate}T12:00:00.000Z`).toISOString().slice(0, 10) !==
      input.businessDate ||
    input.businessDate > currentDate
  )
    throw new DailyClosingError("Invalid or future business date");
  const existing = state.paymentOperations?.dayCloses.find(
    (d) =>
      d.tenantId === actor.tenantId &&
      d.branchId === actor.branchId &&
      d.businessDate === input.businessDate,
  );
  if (existing?.status === "CLOSED") {
    // A new key may not silently substitute different counts for an existing close.
    const recorded = existing.snapshot?.dailyReport?.drawers ?? [];
    for (const count of input.drawerCounts) {
      const drawer = recorded.find((d) => d.id === count.drawerSessionId);
      if (
        !drawer ||
        Object.entries(count.countedByCurrency).some(
          ([currency, amount]) => drawer.currencyBalances[currency]?.countedCashMinor !== amount,
        )
      )
        throw new DailyClosingError("Closed reconciliation is immutable");
    }
    return normalizeTransactionState(state);
  }
  const policy = closingPolicy(state, actor.tenantId, actor.branchId);
  let next = normalizeTransactionState(state);
  const drawers = drawersForDay(next, actor.tenantId, actor.branchId, input.businessDate);
  if (
    next.paymentOperations!.cashMovements.some(
      (movement) =>
        drawers.some((drawer) => drawer.id === movement.drawerSessionId) &&
        businessDateForTimestamp(
          movement.timestamp,
          accounting.timeZone,
          accounting.businessDayCutoffMinutes,
        ) > input.businessDate,
    )
  ) {
    throw new DailyClosingError(
      "This day's drawer also holds cash from later days. Count and end that drawer on its own first: its cash is then counted on its last day of cash, and this day can close",
    );
  }
  const open = drawers.filter((d) => d.status === "OPEN");
  if (policy.mode === "MULTI_CASHIER_SHIFTS" && (open.length || input.drawerCounts.length))
    throw new DailyClosingError(
      "Finalize individual cashier shifts before branch closing; do not recount closed drawers",
    );
  if (policy.mode === "SUPERVISOR_DAILY_CLOSE") {
    if (open.length > 1)
      throw new DailyClosingError(
        `${open.length} cashiers still have open drawers. Count and end each cashier's shift, then close the day with the last drawer`,
      );
    const countIds = input.drawerCounts.map((c) => c.drawerSessionId);
    if (
      new Set(countIds).size !== countIds.length ||
      open.length !== countIds.length ||
      open.some((d) => !countIds.includes(d.id))
    )
      throw new DailyClosingError("Provide exactly one count for each associated open drawer");
    for (const count of input.drawerCounts) next = finalizeDrawer(next, actor, count, policy);
  }
  if (
    drawersForDay(next, actor.tenantId, actor.branchId, input.businessDate).some(
      (d) => !["CLOSED", "APPROVED"].includes(d.status),
    )
  )
    throw new DailyClosingError("Drawer reconciliation requires approval");
  for (const drawer of drawersForDay(next, actor.tenantId, actor.branchId, input.businessDate)) {
    for (const balance of Object.values(drawer.currencyBalances)) {
      if (
        !Number.isSafeInteger(balance.countedCashMinor) ||
        !Number.isSafeInteger(balance.varianceMinor) ||
        balance.countedCashMinor! < 0 ||
        sumMinor([balance.countedCashMinor!, -balance.expectedCashMinor]) !== balance.varianceMinor
      )
        throw new DailyClosingError(
          "Finalized drawer reconciliation is incomplete or inconsistent",
        );
      if (
        balance.varianceMinor !== 0 &&
        !(drawer.varianceReason?.trim() || drawer.approvalReason?.trim())
      )
        throw new DailyClosingError("Finalized cash variance requires an explanation");
    }
  }
  const stillActive = next.paymentOperations!.drawerSessions.find(
    (d) => d.branchId === actor.branchId && ["OPEN", "REVIEW_REQUIRED"].includes(d.status),
  );
  if (stillActive)
    throw new DailyClosingError(
      stillActive.status === "OPEN"
        ? `Drawer ${stillActive.id}, opened on ${
            stillActive.businessDate ??
            businessDateForTimestamp(
              stillActive.openedAt,
              accounting.timeZone,
              accounting.businessDayCutoffMinutes,
            )
          }, is still open. Someone who can close the day must count and end it on Period Close first`
        : `Drawer ${stillActive.id} is waiting for its count to be approved before this day can close`,
    );
  const { outstanding, nonblocking, blockers } = classifyCloseReadiness(next, {
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    businessDate: input.businessDate,
    ...accounting,
  });
  const unfinishedRefund = next.refunds.find(
    (refund) =>
      refund.branchId === actor.branchId && ["REQUESTED", "APPROVED"].includes(refund.status),
  );
  if (unfinishedRefund)
    throw new DailyClosingError(
      unfinishedRefund.status === "APPROVED"
        ? `Refund ${unfinishedRefund.id} is approved but not paid out yet. Pay it out in Refunds, then close the day`
        : `Refund ${unfinishedRefund.id} is waiting for approval. Approve or reject it, then close the day`,
    );
  if (blockers.length)
    throw new DailyClosingError(
      `Business day cannot close: ${blockers.map((i) => i.code).join(", ")}`,
    );
  if (
    next.paymentOperations!.intents.some(
      (i) => i.branchId === actor.branchId && unresolvedClosingPaymentStatuses.has(i.status),
    )
  )
    throw new DailyClosingError("Payment confirmation is unresolved");
  if (
    next.paymentIntents.some(
      (intent) =>
        intent.branchId === actor.branchId && unresolvedClosingPaymentStatuses.has(intent.status),
    )
  )
    throw new DailyClosingError("Payment confirmation is unresolved");
  if (
    next.paymentOperations!.transactions.some(
      (p) =>
        p.branchId === actor.branchId &&
        ["PENDING", "UNVERIFIED", "VERIFYING", "AMOUNT_MISMATCH"].includes(p.status),
    )
  )
    throw new DailyClosingError("Payment evidence requires resolution");
  // M-Pesa money not yet on a bill does not stop the close, but a supervisor must say why it is
  // being carried over; it stays listed until matched.
  const extraScope = {
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    businessDate: input.businessDate,
    currency: accounting.tenant.defaultCurrency,
  };
  const overpayments = overpaymentDaySummary(next, extraScope);
  const tips = tipDaySummary(next, extraScope);
  const mpesa = mpesaDaySummary(next, {
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    businessDate: input.businessDate,
    timeZone: accounting.timeZone,
    businessDayCutoffMinutes: accounting.businessDayCutoffMinutes,
    currency: accounting.tenant.defaultCurrency,
  });
  const carryOverReason = input.mpesaCarryOverReason?.trim();
  if (mpesa?.stillToMatch.length && (carryOverReason?.length ?? 0) < 5)
    throw new DailyClosingError(
      `${mpesa.stillToMatch.length} M-Pesa payment(s) totalling ${formatMinor(mpesa.stillToMatchMinor, mpesa.currency)} are not on a bill yet. Match them in Payment Control > M-Pesa, or give a reason to carry them over`,
    );
  const engine = new ReconciliationEngine();
  next = engine.prepareDayClose(next, {
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    businessDate: input.businessDate,
    currency: accounting.tenant.defaultCurrency,
    actor: actor.id,
  });
  const day = next.paymentOperations!.dayCloses.find(
    (d) => d.branchId === actor.branchId && d.businessDate === input.businessDate,
  )!;
  // Only explicitly classified receivables are allowed. No financial blocker can be overridden here.
  const closedAt = new Date().toISOString();
  const finalDrawers = drawersForDay(next, actor.tenantId, actor.branchId, input.businessDate);
  const operatorIds = new Set([
    actor.id,
    ...finalDrawers.flatMap((drawer) => [
      drawer.employeeId,
      drawer.closedBy ?? "",
      drawer.approvedBy ?? "",
    ]),
  ]);
  const operatorNames = Object.fromEntries(
    getConfigurationRepository()
      .snapshot()
      .users.filter((user) => user.tenantId === actor.tenantId && operatorIds.has(user.id))
      .map((user) => [user.id, user.name]),
  );
  operatorNames[actor.id] = actor.name;
  const snapshot: NonNullable<DayClose["snapshot"]> = {
    ...projectFinancialLifecycle(next, {
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      businessDate: day.businessDate,
      currency: accounting.tenant.defaultCurrency,
      calculatedAt: closedAt,
      ...accounting,
    }),
    revision: day.snapshots.length + 1,
    closedBy: actor.id,
    closedAt,
    dailyReport: {
      reference: `${day.id}-R${day.snapshots.length + 1}`,
      mode: policy.mode,
      restaurant: accounting.tenant.tradingName,
      branch: accounting.branch.name,
      timeZone: accounting.timeZone,
      cutoffMinutes: accounting.businessDayCutoffMinutes,
      supervisorId: actor.id,
      delivery: deliveryDaySummary(next, {
        tenantId: actor.tenantId,
        branchId: actor.branchId,
        businessDate: input.businessDate,
        timeZone: accounting.timeZone,
        cutoffMinutes: accounting.businessDayCutoffMinutes,
        currency: accounting.tenant.defaultCurrency,
      }),
      deliveries: deliveryTotals(
        deliveriesOfDay(next.orders, {
          tenantId: actor.tenantId,
          branchId: actor.branchId,
          businessDate: input.businessDate,
          timeZone: accounting.timeZone,
          cutoffMinutes: accounting.businessDayCutoffMinutes,
          currency: accounting.tenant.defaultCurrency,
          channels: getConfigurationRepository().listOrderChannels(actor.tenantId, false),
        }),
      ),
      marketplace: marketplaceDaySummary(next, {
        connections: getConfigurationRepository().listMarketplaceNames(
          actor.tenantId,
          actor.branchId,
        ),
        tenantId: actor.tenantId,
        branchId: actor.branchId,
        businessDate: input.businessDate,
        timeZone: accounting.timeZone,
        cutoffMinutes: accounting.businessDayCutoffMinutes,
        currency: accounting.tenant.defaultCurrency,
      }),
      operatorNames,
      drawers: structuredClone(
        drawersForDay(next, actor.tenantId, actor.branchId, input.businessDate),
      ),
      cashMovements: structuredClone(
        next.paymentOperations!.cashMovements.filter((m) =>
          drawers.some((d) => d.id === m.drawerSessionId),
        ),
      ),
      outstandingInvoices: outstanding.map((b) => ({
        id: b.id,
        balanceMinor: sumMinor([
          parseMajorAmount(b.total, accounting.tenant.defaultCurrency),
          -parseMajorAmount(b.paid, accounting.tenant.defaultCurrency),
        ]),
      })),
      nonblocking: structuredClone(nonblocking),
      recipientUserIds: [...policy.recipientUserIds],
      invoices: structuredClone(
        next.bills.filter(
          (b) =>
            b.branchId === actor.branchId &&
            (b.businessDate ??
              businessDateForTimestamp(
                b.issuedAt,
                accounting.timeZone,
                accounting.businessDayCutoffMinutes,
              )) === day.businessDate &&
            !["VOID", "MERGED", "SPLIT"].includes(b.status),
        ),
      ),
      voidedInvoiceIds: next.bills
        .filter(
          (b) =>
            b.branchId === actor.branchId &&
            b.status === "VOID" &&
            (b.businessDate ??
              businessDateForTimestamp(
                b.issuedAt,
                accounting.timeZone,
                accounting.businessDayCutoffMinutes,
              )) === day.businessDate,
        )
        .map((b) => b.id),
      ...(mpesa ? { mpesa } : {}),
      ...(overpayments ? { overpayments } : {}),
      ...(tips ? { tips } : {}),
      ...(mpesa?.stillToMatch.length && carryOverReason
        ? { mpesaCarryOverReason: carryOverReason }
        : {}),
    },
  };
  day.status = "CLOSED";
  day.closedBy = actor.id;
  day.closedAt = closedAt;
  day.updatedAt = closedAt;
  day.readiness = nonblocking;
  day.unresolvedExceptionIds = nonblocking.map((i) => i.id);
  day.snapshot = snapshot;
  day.snapshots.push(structuredClone(snapshot));
  next.paymentOperations!.auditEvents.unshift({
    id: `closing:${snapshot.dailyReport!.reference}`,
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    actor: actor.id,
    action: "BUSINESS_DAY_CLOSED",
    recordType: "DayClose",
    recordId: day.id,
    detail: `${policy.mode}; revision ${snapshot.revision}`,
    createdAt: closedAt,
  });
  return next;
}

/**
 * The same report a closing produces, for a business day nobody has closed: sent
 * automatically at the end of the day. It records nothing and changes no state.
 */
export function summarizeBusinessDay(
  state: TransactionState,
  input: {
    tenantId: string;
    branchId: string;
    businessDate: string;
    recipientUserIds: string[];
    preparedAt?: string;
  },
): NonNullable<DayClose["snapshot"]> {
  const accounting = context(input.tenantId, input.branchId);
  const policy = closingPolicy(state, input.tenantId, input.branchId);
  const next = normalizeTransactionState(state);
  const onDay = (explicit: string | undefined, timestamp: string) =>
    (explicit ??
      businessDateForTimestamp(
        timestamp,
        accounting.timeZone,
        accounting.businessDayCutoffMinutes,
      )) === input.businessDate;
  const drawers = drawersForDay(next, input.tenantId, input.branchId, input.businessDate);
  const outstanding = next.bills.filter(
    (b) =>
      b.branchId === input.branchId &&
      onDay(b.businessDate, b.issuedAt) &&
      ["OPEN", "PARTIAL", "PENDING"].includes(b.status) &&
      !["PAID", "PROVIDER_RECEIVABLE"].includes(b.paymentStatus),
  );
  const extraScope = {
    tenantId: input.tenantId,
    branchId: input.branchId,
    businessDate: input.businessDate,
    currency: accounting.tenant.defaultCurrency,
  };
  const overpayments = overpaymentDaySummary(next, extraScope);
  const tips = tipDaySummary(next, extraScope);
  const mpesa = mpesaDaySummary(next, {
    tenantId: input.tenantId,
    branchId: input.branchId,
    businessDate: input.businessDate,
    timeZone: accounting.timeZone,
    businessDayCutoffMinutes: accounting.businessDayCutoffMinutes,
    currency: accounting.tenant.defaultCurrency,
  });
  const preparedAt = input.preparedAt ?? new Date().toISOString();
  const operatorNames = Object.fromEntries(
    getConfigurationRepository()
      .snapshot()
      .users.filter(
        (user) =>
          user.tenantId === input.tenantId &&
          drawers.some((drawer) => drawer.employeeId === user.id),
      )
      .map((user) => [user.id, user.name]),
  );
  operatorNames["system"] = "Not closed yet";
  return {
    ...projectFinancialLifecycle(next, {
      tenantId: input.tenantId,
      branchId: input.branchId,
      businessDate: input.businessDate,
      currency: accounting.tenant.defaultCurrency,
      calculatedAt: preparedAt,
      ...accounting,
    }),
    revision: 0,
    closedBy: "system",
    closedAt: preparedAt,
    dailyReport: {
      reference: `SUMMARY-${input.branchId}-${input.businessDate}`,
      provisional: true,
      mode: policy.mode,
      restaurant: accounting.tenant.tradingName,
      branch: accounting.branch.name,
      timeZone: accounting.timeZone,
      cutoffMinutes: accounting.businessDayCutoffMinutes,
      supervisorId: "system",
      delivery: deliveryDaySummary(next, {
        tenantId: input.tenantId,
        branchId: input.branchId,
        businessDate: input.businessDate,
        timeZone: accounting.timeZone,
        cutoffMinutes: accounting.businessDayCutoffMinutes,
        currency: accounting.tenant.defaultCurrency,
      }),
      deliveries: deliveryTotals(
        deliveriesOfDay(next.orders, {
          tenantId: input.tenantId,
          branchId: input.branchId,
          businessDate: input.businessDate,
          timeZone: accounting.timeZone,
          cutoffMinutes: accounting.businessDayCutoffMinutes,
          currency: accounting.tenant.defaultCurrency,
          channels: getConfigurationRepository().listOrderChannels(input.tenantId, false),
        }),
      ),
      marketplace: marketplaceDaySummary(next, {
        connections: getConfigurationRepository().listMarketplaceNames(
          input.tenantId,
          input.branchId,
        ),
        tenantId: input.tenantId,
        branchId: input.branchId,
        businessDate: input.businessDate,
        timeZone: accounting.timeZone,
        cutoffMinutes: accounting.businessDayCutoffMinutes,
        currency: accounting.tenant.defaultCurrency,
      }),
      operatorNames,
      drawers: structuredClone(drawers),
      cashMovements: structuredClone(
        (next.paymentOperations?.cashMovements ?? []).filter((m) =>
          drawers.some((d) => d.id === m.drawerSessionId),
        ),
      ),
      outstandingInvoices: outstanding.map((b) => ({
        id: b.id,
        balanceMinor: sumMinor([
          parseMajorAmount(b.total, accounting.tenant.defaultCurrency),
          -parseMajorAmount(b.paid, accounting.tenant.defaultCurrency),
        ]),
      })),
      nonblocking: [],
      recipientUserIds: [...input.recipientUserIds],
      invoices: structuredClone(
        next.bills.filter(
          (b) =>
            b.branchId === input.branchId &&
            onDay(b.businessDate, b.issuedAt) &&
            !["VOID", "MERGED", "SPLIT"].includes(b.status),
        ),
      ),
      voidedInvoiceIds: next.bills
        .filter(
          (b) =>
            b.branchId === input.branchId &&
            b.status === "VOID" &&
            onDay(b.businessDate, b.issuedAt),
        )
        .map((b) => b.id),
      ...(mpesa ? { mpesa } : {}),
      ...(overpayments ? { overpayments } : {}),
      ...(tips ? { tips } : {}),
    },
  };
}

/** The business day in progress at this branch now. */
export function currentBusinessDate(tenantId: string, branchId: string, now = new Date()) {
  const accounting = context(tenantId, branchId);
  return businessDateForTimestamp(now, accounting.timeZone, accounting.businessDayCutoffMinutes);
}

/** The business day that most recently ended at this branch (yesterday, by its cutoff). */
export function lastEndedBusinessDate(tenantId: string, branchId: string, now = new Date()) {
  const accounting = context(tenantId, branchId);
  const today = businessDateForTimestamp(
    now,
    accounting.timeZone,
    accounting.businessDayCutoffMinutes,
  );
  const previous = new Date(`${today}T12:00:00.000Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  return previous.toISOString().slice(0, 10);
}

/**
 * The ended business day whose summary is due now, or null while it isn't. The summary goes
 * at the chosen local time on the day after that business date (by default, when it ends).
 */
export function dueSummaryDate(
  tenantId: string,
  branchId: string,
  sendMinutes: number | undefined,
  now = new Date(),
) {
  const accounting = context(tenantId, branchId);
  const businessDate = lastEndedBusinessDate(tenantId, branchId, now);
  const send = sendMinutes ?? accounting.businessDayCutoffMinutes;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: accounting.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "00";
  const localDate = `${part("year")}-${part("month")}-${part("day")}`;
  const localMinutes = Number(part("hour")) * 60 + Number(part("minute"));
  const nextDay = new Date(`${businessDate}T12:00:00.000Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const sendDate = nextDay.toISOString().slice(0, 10);
  if (localDate > sendDate || (localDate === sendDate && localMinutes >= send)) return businessDate;
  return null;
}
