import { pendingGuestReview } from "@/guest/pending-review";
import type { ServerActor } from "@/lib/seramet-auth";
import {
  TransactionEngine,
  type OrderDraft,
  type TransactionOrder,
  type TransactionState,
} from "@/lib/transaction-engine";
import { permissions } from "@/platform/permissions";

/** Internal command: exposed only by the server-priced guest review endpoint. */
export function commitGuestOrderReview(
  state: TransactionState,
  input: {
    orderId: string;
    decision: "ACCEPT" | "REJECT";
    draft?: OrderDraft;
    reason: string;
    operationKey: string;
    requestHash: string;
  },
  actor: ServerActor,
) {
  if (!actor.permissions.includes(permissions.guestOrderAccept) || actor.salesTerminal === false)
    throw new Error("Guest order review requires an enrolled cashier terminal and permission");
  const original = state.orders.find((order) => order.id === input.orderId);
  if (!original || original.tenantId !== actor.tenantId || original.branchId !== actor.branchId)
    throw new Error("Guest order is unavailable in this branch");
  if (original.status !== "HELD" || !pendingGuestReview(original))
    throw new Error("This guest order was already reviewed or changed");
  if (!input.reason.trim()) throw new Error("A review reason is required");
  const bills = state.bills.filter((bill) => bill.orderIds.includes(original.id));
  const billIds = bills.map((bill) => bill.id);
  if (
    bills.some(
      (bill) =>
        bill.paid > 0 ||
        bill.paymentStatus !== "UNPAID" ||
        !["OPEN", "DRAFT_BILL"].includes(bill.status),
    ) ||
    state.receipts.some((receipt) => billIds.includes(receipt.invoiceId)) ||
    state.paymentIntents.some(
      (intent) =>
        billIds.includes(intent.invoiceId) &&
        !["CANCELLED", "EXPIRED", "FAILED"].includes(intent.status),
    ) ||
    state.paymentOperations?.intents.some(
      (intent) =>
        intent.invoiceIds.some((id) => billIds.includes(id)) &&
        !["CANCELLED", "EXPIRED", "FAILED"].includes(intent.status),
    )
  )
    throw new Error("Resolve payments before modifying this guest order");
  let next = structuredClone(state);
  const order = next.orders.find((row) => row.id === original.id)!;
  const stamp = new Date().toISOString();
  order.guestContext = {
    ...order.guestContext!,
    reviewedAt: stamp,
    reviewedBy: actor.name,
    reviewedById: actor.id,
    reviewDecision: input.decision,
    reviewReason: input.reason.trim(),
    reviewOperationKey: input.operationKey,
    reviewRequestHash: input.requestHash,
  };
  if (input.decision === "REJECT") {
    next = TransactionEngine.cancelOrder(next, order.id, {
      user: actor.name,
      reason: input.reason.trim(),
      affectedItems: order.lines.map((line) => line.name),
    });
    next.bills
      .filter((bill) => billIds.includes(bill.id))
      .forEach((bill) => {
        bill.status = "VOID";
      });
  } else {
    if (!input.draft?.lines.length) throw new Error("Accept at least one item or reject the order");
    const context = { ...order.guestContext, ...input.draft.guestContext };
    // Review identity is server-owned, regardless of draft content.
    Object.assign(context, {
      reviewedAt: stamp,
      reviewedBy: actor.name,
      reviewedById: actor.id,
      reviewDecision: "ACCEPT" as const,
      reviewReason: input.reason.trim(),
      reviewOperationKey: input.operationKey,
      reviewRequestHash: input.requestHash,
    });
    next = TransactionEngine.updateOrderDraft(
      next,
      order.id,
      { ...input.draft, guestContext: context },
      actor.name,
      // A guest may be billed as they order; the bill is brought up to date just below.
      { updatesBill: true },
    );
    const updated = next.orders.find((row) => row.id === order.id)!;
    next.bills
      .filter((bill) => billIds.includes(bill.id))
      .forEach((bill) => {
        bill.lines = updated.lines.map((line) => ({ ...line, sourceOrderId: updated.id }));
        bill.subtotal = updated.subtotal;
        bill.tax = updated.tax;
        bill.total = updated.total;
        bill.financialComponents = updated.financialComponents;
      });
    next = TransactionEngine.sendToKitchen(next, order.id, actor.name);
    if (!bills.length) next = TransactionEngine.createOpenBill(next, order.id);
  }
  next.auditEvents.unshift({
    id: crypto.randomUUID(),
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    branch: original.branch,
    actor: actor.name,
    role: actor.role,
    time: stamp,
    module: "Orders",
    action: input.decision === "ACCEPT" ? "Accepted guest order" : "Rejected guest order",
    record: original.id,
    before: JSON.stringify({ lines: original.lines, total: original.total }),
    after: JSON.stringify({
      reason: input.reason.trim(),
      lines: next.orders.find((row) => row.id === original.id)!.lines,
      decision: input.decision,
    }),
  });
  return next;
}
