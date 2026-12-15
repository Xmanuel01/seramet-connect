import type { ServerActor } from "@/lib/seramet-auth";
import { normalizeTransactionState, type TransactionState } from "@/lib/transaction-engine";
import { businessDateForTimestamp } from "@/lib/business-date";
import { paymentOrchestrator } from "@/payments/payment-orchestrator";
import { parseMajorAmount } from "@/payments/money";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

/**
 * Paying out an approved refund. Approval only authorises it; this step hands the money back
 * and closes it. A cash refund comes out of an open drawer in the branch, so the drawer's
 * expected cash drops by the amount. Any other method needs the reference of the payout
 * (an M-Pesa code, a card reversal number). The ledger entry is booked when the completed
 * refund is saved (see refund-ledger.ts).
 */
export function completeRefund(
  state: TransactionState,
  actor: ServerActor,
  input: Record<string, unknown>,
): TransactionState {
  const refundId = typeof input["refundId"] === "string" ? input["refundId"] : "";
  const current = state.refunds.find((row) => row.id === refundId);
  if (!current) throw new Error("Selected refund was not found");
  if (
    (current.tenantId && current.tenantId !== actor.tenantId) ||
    (current.branchId ?? current.branch) !== actor.branchId
  )
    throw new Error("Selected refund is not in the active branch");
  if (current.status === "COMPLETED") return state;
  if (current.status !== "APPROVED") throw new Error("Only an approved refund can be paid out");
  const configuration = getConfigurationRepository();
  const tenant = configuration.getTenant(actor.tenantId);
  const currency = tenant.defaultCurrency;
  const amountMinor = parseMajorAmount(current.amount, currency);
  if (amountMinor <= 0) throw new Error("Refund amount must be greater than zero");
  const method = configuration
    .listPaymentMethods(actor.tenantId, false)
    .find((row) => row.code === current.method || row.id === current.method);
  const isCash = (method?.category ?? current.method.toUpperCase()) === "CASH";
  const reference = typeof input["reference"] === "string" ? input["reference"].trim() : "";
  if (!isCash && reference.length < 3)
    throw new Error("Enter the reference of the refund payout, such as the M-Pesa code");
  let next = normalizeTransactionState(state);
  let drawerSessionId: string | undefined;
  if (isCash) {
    const openDrawers = next.paymentOperations!.drawerSessions.filter(
      (drawer) =>
        drawer.tenantId === actor.tenantId &&
        drawer.branchId === actor.branchId &&
        drawer.status === "OPEN",
    );
    const requested =
      typeof input["drawerSessionId"] === "string" ? input["drawerSessionId"] : undefined;
    const drawer = requested
      ? openDrawers.find((row) => row.id === requested)
      : (openDrawers.find((row) => row.employeeId === actor.id) ??
        (openDrawers.length === 1 ? openDrawers[0] : undefined));
    if (!drawer)
      throw new Error(
        openDrawers.length
          ? "Choose the cash drawer the refund is paid from"
          : "Open a cash drawer before paying out a cash refund",
      );
    if (
      drawer.employeeId !== actor.id &&
      !actor.permissions.includes(permissions.reconciliationApprove)
    )
      throw new Error("Only a supervisor can pay a refund from another cashier's drawer");
    if (drawer.baseCurrency !== currency)
      throw new Error(`Pay cash refunds from a ${currency} drawer`);
    const held =
      drawer.currencyBalances[drawer.baseCurrency]?.expectedCashMinor ?? drawer.expectedCashMinor;
    if (amountMinor > held) throw new Error("The drawer does not hold that much cash");
    next = paymentOrchestrator.addCashMovement(next, {
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      drawerSessionId: drawer.id,
      type: "REFUND",
      amountMinor,
      currency,
      reason: `Refund ${current.id}: ${current.reason}`,
      actor: actor.name,
      approvedBy: current.approvedBy ?? actor.name,
    });
    drawerSessionId = drawer.id;
  }
  const completedAt = new Date().toISOString();
  const branch = configuration
    .listBranches(actor.tenantId)
    .find((row) => row.id === actor.branchId);
  const businessDate = businessDateForTimestamp(
    completedAt,
    branch?.timezone ?? tenant.timezone,
    Number(branch?.metadata?.["businessDayCutoffMinutes"] ?? 0),
  );
  const refund = next.refunds.find((row) => row.id === current.id)!;
  Object.assign(refund, {
    status: "COMPLETED",
    completedAt,
    completedBy: actor.name,
    completedById: actor.id,
    paidOutBusinessDate: businessDate,
    ...(reference ? { payoutReference: reference } : {}),
    ...(drawerSessionId ? { drawerSessionId } : {}),
  });
  next.auditEvents = [
    {
      id: `AUD-REFUND-PAID-${current.id}`,
      time: completedAt,
      actor: actor.name,
      role: "Cashier",
      tenantId: actor.tenantId,
      branchId: actor.branchId,
      branch: actor.branchId,
      module: "Refunds",
      action: "Paid out refund",
      record: current.id,
      before: "APPROVED",
      after: isCash ? `Cash from drawer ${drawerSessionId}` : `Reference ${reference}`,
    },
    ...next.auditEvents,
  ];
  return next;
}
