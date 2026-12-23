import type { TransactionState } from "@/lib/transaction-engine";
import { permissions } from "@/platform/permissions";
import type { PermissionCode } from "@/platform/types";
import type { CashDrawerSession } from "./types";

/**
 * Cash that staff move in or out of an open drawer outside a sale: money added (PAID_IN),
 * paid to someone from the till (PAID_OUT), taken to the safe (CASH_DROP) or spent from
 * petty cash (PETTY_CASH). Corrections are not offered here; they stay a flagged exception.
 */
export const drawerCashMovementTypes = ["PAID_IN", "PAID_OUT", "CASH_DROP", "PETTY_CASH"] as const;
export type DrawerCashMovementType = (typeof drawerCashMovementTypes)[number];

const outflows = new Set<DrawerCashMovementType>(["PAID_OUT", "CASH_DROP", "PETTY_CASH"]);

/**
 * The drawer a cash sale belongs in: the cashier's own open drawer. With one shared drawer
 * (supervisor-led closing) any open drawer in the branch is used; with cashier shifts each
 * cashier must have their own, so their counts reconcile.
 */
export function drawerForCashSale(
  state: TransactionState,
  input: { tenantId: string; branchId: string; cashierId?: string },
): CashDrawerSession {
  const open = (state.paymentOperations?.drawerSessions ?? []).filter(
    (drawer) =>
      drawer.tenantId === input.tenantId &&
      drawer.branchId === input.branchId &&
      drawer.status === "OPEN",
  );
  const own = input.cashierId
    ? open.find((drawer) => drawer.employeeId === input.cashierId)
    : undefined;
  if (own) return own;
  const mode = state.paymentOperations?.closingPolicies?.find(
    (policy) => policy.tenantId === input.tenantId && policy.branchId === input.branchId,
  )?.mode;
  if (mode === "MULTI_CASHIER_SHIFTS") {
    throw new Error("Open a cash drawer for yourself before collecting cash");
  }
  const shared = open[0];
  if (!shared) throw new Error("Open a cash drawer before collecting cash");
  return shared;
}

export type DrawerCashMovementRequest = {
  drawer: CashDrawerSession;
  type: DrawerCashMovementType;
  amountMinor: number;
  reason: string;
  outflow: boolean;
};

/** Validates a cash in/out request against the actor's branch, drawer and the cash held. */
export function prepareDrawerCashMovement(
  state: TransactionState,
  actor: {
    id: string;
    tenantId: string;
    branchId: string;
    permissions: readonly PermissionCode[];
  },
  input: Record<string, unknown>,
): DrawerCashMovementRequest {
  const type = input["type"];
  if (!drawerCashMovementTypes.includes(type as DrawerCashMovementType)) {
    throw new Error("Choose cash in, cash out, a safe drop or petty cash");
  }
  const amountMinor = Number(input["amountMinor"]);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new Error("Enter an amount greater than zero");
  }
  const reason = typeof input["reason"] === "string" ? input["reason"].trim() : "";
  if (reason.length < 3) throw new Error("Say what the cash was for");
  const drawer = state.paymentOperations?.drawerSessions.find(
    (candidate) =>
      candidate.id === input["drawerSessionId"] &&
      candidate.tenantId === actor.tenantId &&
      candidate.branchId === actor.branchId,
  );
  if (!drawer || drawer.status !== "OPEN") {
    throw new Error("Open cash drawer was not found in the active branch");
  }
  if (
    drawer.employeeId !== actor.id &&
    !actor.permissions.includes(permissions.reconciliationApprove)
  ) {
    throw new Error("Only someone who can close the day can move cash in another cashier's drawer");
  }
  const movementType = type as DrawerCashMovementType;
  const outflow = outflows.has(movementType);
  const held =
    drawer.currencyBalances[drawer.baseCurrency]?.expectedCashMinor ?? drawer.expectedCashMinor;
  if (outflow && amountMinor > held) {
    throw new Error("The drawer does not hold that much cash");
  }
  return { drawer, type: movementType, amountMinor, reason, outflow };
}
