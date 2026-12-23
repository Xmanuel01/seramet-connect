import {
  nextTransactionRecordId,
  normalizeTransactionState,
  type TransactionState,
} from "@/lib/transaction-engine";
import { cashControls, closingPolicy } from "@/payments/daily-closing";
import type { DrawerCashMovementRequest } from "@/payments/cash-drawer-selection";
import { formatMinor } from "@/payments/money";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import type { CashPayoutRequest } from "@/payments/types";
import { permissions } from "@/platform/permissions";
import type { PermissionCode } from "@/platform/types";

/**
 * Branch cash handling at the till (closing settings, `CashControls`):
 * - a standard (imprest) float: opening with a different count needs a reason;
 * - pay-outs above the branch's approval limit wait for a supervisor before cash leaves;
 * - blind count, applied where state is read (`closingStateForReader`).
 */

type Actor = {
  id: string;
  name: string;
  tenantId: string;
  branchId: string;
  permissions: readonly PermissionCode[];
};

/** An approver is anyone whose roles grant "Approve till pay-outs"; the business picks the roles. */
const isSupervisor = (actor: Pick<Actor, "permissions">) =>
  actor.permissions.includes(permissions.cashPayoutApprove);

/** The standard float and the reason for a different count, to record on the new drawer. */
export function openingFloatCheck(
  state: TransactionState,
  actor: Pick<Actor, "tenantId" | "branchId">,
  requested: { openingFloatMinor: number; currency: string; openingFloatReason?: unknown },
): { standardFloatMinor?: number; openingFloatReason?: string } {
  const { standardFloatMinor } = cashControls(closingPolicy(state, actor.tenantId, actor.branchId));
  const reason =
    typeof requested.openingFloatReason === "string" ? requested.openingFloatReason.trim() : "";
  if (reason.length > 500) throw new Error("Keep the float note under 500 characters");
  if (standardFloatMinor === undefined) return reason ? { openingFloatReason: reason } : {};
  if (requested.openingFloatMinor !== standardFloatMinor && reason.length < 3)
    throw new Error(
      `The float here is ${formatMinor(standardFloatMinor, requested.currency.toUpperCase())}. Say why this count is different.`,
    );
  return {
    standardFloatMinor,
    ...(requested.openingFloatMinor !== standardFloatMinor ? { openingFloatReason: reason } : {}),
  };
}

/**
 * Who approves pay-outs here, for the till's wording: the names of the business's active roles
 * that grant "Approve till pay-outs" ("Manager or Shift lead"), or a neutral phrase when none do.
 */
export function payoutApproverLabel(
  roles: readonly { name: string; active: boolean; permissions: readonly string[] }[],
) {
  const names = [
    ...new Set(
      roles
        .filter((role) => role.active && role.permissions.includes(permissions.cashPayoutApprove))
        .map((role) => role.name.trim())
        .filter(Boolean),
    ),
  ];
  if (!names.length) return "someone who can approve pay-outs";
  if (names.length > 3) return `${names.slice(0, 3).join(", ")} or another approver`;
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

/** Whether this cash-out must wait for a supervisor under the branch's approval limit. */
export function payoutNeedsApproval(
  state: TransactionState,
  actor: Actor,
  movement: Pick<DrawerCashMovementRequest, "type" | "amountMinor">,
) {
  if (movement.type !== "PAID_OUT" && movement.type !== "PETTY_CASH") return false;
  // A supervisor recording a pay-out is the approval.
  if (isSupervisor(actor)) return false;
  const { payoutApprovalLimitMinor } = cashControls(
    closingPolicy(state, actor.tenantId, actor.branchId),
  );
  // No limit set: every pay-out by someone who is not a supervisor waits for one.
  if (payoutApprovalLimitMinor === undefined) return true;
  return movement.amountMinor > payoutApprovalLimitMinor;
}

/** Records the cashier's pay-out as waiting for a supervisor; no cash moves yet. */
export function requestPayout(
  state: TransactionState,
  actor: Actor,
  movement: DrawerCashMovementRequest,
) {
  const next = normalizeTransactionState(state);
  const operations = next.paymentOperations!;
  const requests = (operations.cashRequests ??= []);
  if (
    requests.some(
      (request) =>
        request.drawerSessionId === movement.drawer.id &&
        request.status === "PENDING" &&
        request.requestedById === actor.id,
    )
  )
    throw new Error(
      "You already have a pay-out waiting for approval. Wait for it, or cancel it first.",
    );
  const stamp = new Date().toISOString();
  requests.unshift({
    // Installation-namespaced on a local hub (PAYOUT-<NS>-00001), so cloud replay of the same
    // command derives the same id from the tenant-wide history.
    id: nextTransactionRecordId("PAYOUT", requests),
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    drawerSessionId: movement.drawer.id,
    ...(movement.drawer.businessDate ? { businessDate: movement.drawer.businessDate } : {}),
    type: movement.type as CashPayoutRequest["type"],
    amountMinor: movement.amountMinor,
    currency: movement.drawer.baseCurrency,
    reason: movement.reason,
    requestedById: actor.id,
    requestedBy: actor.name,
    status: "PENDING",
    createdAt: stamp,
    updatedAt: stamp,
  });
  return next;
}

/**
 * A supervisor approves or rejects a waiting pay-out. Approving records the cash movement
 * against the drawer, by the cashier who asked, approved by the supervisor.
 */
export function decidePayout(
  state: TransactionState,
  actor: Actor,
  input: Record<string, unknown>,
) {
  if (!isSupervisor(actor))
    throw new Error("Only a role with Approve till pay-outs can approve a pay-out");
  const decision = input["decision"];
  if (decision !== "APPROVE" && decision !== "REJECT") throw new Error("Choose approve or reject");
  const reason = typeof input["reason"] === "string" ? input["reason"].trim() : "";
  if (decision === "REJECT" && reason.length < 3) throw new Error("Say why the pay-out is refused");
  const request = pendingRequest(state, actor, input["requestId"]);
  if (request.requestedById === actor.id)
    throw new Error("Someone else must approve a pay-out you asked for");
  const stamp = new Date().toISOString();
  if (decision === "REJECT") {
    const next = normalizeTransactionState(state);
    Object.assign(findRequest(next, request.id), {
      status: "REJECTED",
      decidedById: actor.id,
      decidedBy: actor.name,
      decisionReason: reason,
      updatedAt: stamp,
    } satisfies Partial<CashPayoutRequest>);
    return next;
  }
  const drawer = state.paymentOperations!.drawerSessions.find(
    (row) => row.id === request.drawerSessionId,
  );
  if (!drawer || drawer.status !== "OPEN")
    throw new Error("The drawer this pay-out was for is no longer open");
  const held =
    drawer.currencyBalances[request.currency]?.expectedCashMinor ?? drawer.expectedCashMinor;
  if (request.amountMinor > held) throw new Error("The drawer does not hold that much cash");
  const next = paymentOrchestrator.addCashMovement(state, {
    tenantId: request.tenantId,
    branchId: request.branchId,
    drawerSessionId: request.drawerSessionId,
    type: request.type,
    amountMinor: request.amountMinor,
    currency: request.currency,
    reason: request.reason,
    actor: request.requestedBy,
    approvedBy: actor.name,
  });
  const movement = next.paymentOperations!.cashMovements[0]!;
  Object.assign(findRequest(next, request.id), {
    status: "APPROVED",
    decidedById: actor.id,
    decidedBy: actor.name,
    ...(reason ? { decisionReason: reason } : {}),
    cashMovementId: movement.id,
    updatedAt: stamp,
  } satisfies Partial<CashPayoutRequest>);
  return next;
}

/** The cashier withdraws a pay-out still waiting for a supervisor. */
export function cancelPayout(
  state: TransactionState,
  actor: Actor,
  input: Record<string, unknown>,
) {
  const request = pendingRequest(state, actor, input["requestId"]);
  if (request.requestedById !== actor.id && !isSupervisor(actor))
    throw new Error("Only the cashier who asked can cancel this pay-out");
  const next = normalizeTransactionState(state);
  Object.assign(findRequest(next, request.id), {
    status: "CANCELLED",
    decidedById: actor.id,
    decidedBy: actor.name,
    updatedAt: new Date().toISOString(),
  } satisfies Partial<CashPayoutRequest>);
  return next;
}

function pendingRequest(state: TransactionState, actor: Actor, requestId: unknown) {
  const request = (state.paymentOperations?.cashRequests ?? []).find(
    (row) =>
      row.id === requestId && row.tenantId === actor.tenantId && row.branchId === actor.branchId,
  );
  if (!request) throw new Error("Pay-out request was not found in this branch");
  if (request.status !== "PENDING") throw new Error("This pay-out has already been decided");
  return request;
}

function findRequest(state: TransactionState, id: string) {
  return state.paymentOperations!.cashRequests!.find((row) => row.id === id)!;
}
