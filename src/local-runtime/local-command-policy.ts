/**
 * Which transaction commands a local installation may run while it holds local authority, and
 * under which extra conditions (docs/hybrid/phase-3/OFFLINE_OPERATIONS.md). Pure data and rules
 * so the policy is testable and the same list documents the supported workflows.
 *
 * Everything not listed stays cloud-only in Phase 3: day close and period close (they need every
 * branch transaction reconciled), external payment providers (M-Pesa, card, bank), supplier and
 * procurement flows, payroll and attendance, reconciliation, marketplace and guest orders.
 */
export type LocalCommandPolicy = {
  workflow:
    "order" | "kitchen" | "billing" | "payment" | "drawer" | "refund" | "inventory" | "delivery";
  /** Needs the person's access confirmed online within `sensitiveAuthorisationHours`. */
  sensitive?: boolean;
  /** The command takes a payment method; only cash-category methods may settle offline. */
  tender?: "settleInvoice" | "applyConfiguredPayment" | "riderCollection" | "refund";
};

export const sensitiveAuthorisationHours = 12;

export const localCommandPolicies: Readonly<Record<string, LocalCommandPolicy>> = {
  // Orders: dine-in, takeaway and own delivery share these commands.
  createOrder: { workflow: "order" },
  holdOrder: { workflow: "order" },
  upsertOrderDraft: { workflow: "order" },
  updateOrderDraft: { workflow: "order" },
  releaseHeldOrder: { workflow: "order" },
  upsertAndSendKitchen: { workflow: "order" },
  sendToKitchen: { workflow: "order" },
  amendKitchenOrder: { workflow: "order" },
  markOrderServed: { workflow: "order" },
  setOrderTime: { workflow: "order" },
  markOrderReady: { workflow: "order" },
  cancelOrder: { workflow: "order", sensitive: true },
  voidOrder: { workflow: "order", sensitive: true },
  clearTable: { workflow: "order", sensitive: true },
  // Kitchen and bar.
  setProductionStationStatus: { workflow: "kitchen" },
  recallProductionStation: { workflow: "kitchen" },
  claimKitchenPrintObligation: { workflow: "kitchen" },
  claimKitchenPrintObligations: { workflow: "kitchen" },
  settleKitchenPrintObligation: { workflow: "kitchen" },
  reviewKitchenPrintObligation: { workflow: "kitchen" },
  requestKitchenReprint: { workflow: "kitchen" },
  // Bills.
  requestBillWithDraft: { workflow: "billing" },
  prepareInvoiceForPayment: { workflow: "billing" },
  createOpenBill: { workflow: "billing" },
  markBillPending: { workflow: "billing" },
  splitBill: { workflow: "billing" },
  mergeBills: { workflow: "billing" },
  recordReceiptReprint: { workflow: "billing" },
  // Payments: cash only (see tender rule).
  settleInvoice: { workflow: "payment", tender: "settleInvoice" },
  applyConfiguredPayment: { workflow: "payment", tender: "applyConfiguredPayment" },
  // Money paid above the bill, for payments the branch already holds. Staff send a refund
  // themselves, outside Seramet, and enter its code: no provider is called.
  settleOverpayment: { workflow: "payment", sensitive: true },
  decideOverpayment: { workflow: "payment", sensitive: true },
  finishOverpaymentRefund: { workflow: "payment", sensitive: true },
  keepOverpaymentAsCredit: { workflow: "payment", sensitive: true },
  payOutTips: { workflow: "payment", sensitive: true },
  undoTipPayout: { workflow: "payment", sensitive: true },
  // Cash drawer.
  openPaymentDrawer: { workflow: "drawer" },
  recordDrawerCashMovement: { workflow: "drawer", sensitive: true },
  decideDrawerPayout: { workflow: "drawer", sensitive: true },
  cancelDrawerPayout: { workflow: "drawer" },
  closeCashierShift: { workflow: "drawer", sensitive: true },
  // Refunds of local cash sales.
  requestRefund: { workflow: "refund", tender: "refund" },
  approveRefund: { workflow: "refund", sensitive: true },
  rejectRefund: { workflow: "refund", sensitive: true },
  payOutRefund: { workflow: "refund", sensitive: true },
  // Own delivery.
  assignDeliveryRider: { workflow: "delivery" },
  setDeliveryStatus: { workflow: "delivery" },
  recordRiderCollection: { workflow: "delivery", tender: "riderCollection" },
  // Inventory records the engine keeps in the transaction state.
  recordWastage: { workflow: "inventory" },
  approveWastage: { workflow: "inventory", sensitive: true },
  recordBreakage: { workflow: "inventory" },
  approveBreakage: { workflow: "inventory", sensitive: true },
};

/**
 * Records the cloud may have created that the branch's hub still changes itself. Only the hub
 * writes to a branch it runs, and these move cash in drawers it owns: changed in the cloud, the
 * hub's next cash entry would disagree with the cloud's drawer and be held for review.
 */
export const hubChangedEntities: ReadonlySet<string> = new Set([
  "payments:overpayments",
  "payments:tipPayouts",
]);

/** Payload references to existing records: their entity type in the authoritative store. */
export const referenceFields: ReadonlyArray<{ path: string[]; entityType: string }> = [
  { path: ["orderId"], entityType: "state:orders" },
  { path: ["invoiceId"], entityType: "state:bills" },
  { path: ["billId"], entityType: "state:bills" },
  { path: ["refundId"], entityType: "state:refunds" },
  { path: ["paymentId"], entityType: "state:payments" },
  { path: ["obligationId"], entityType: "state:kitchenPrintObligations" },
  { path: ["receiptId"], entityType: "state:receipts" },
  { path: ["wastageId"], entityType: "state:wastageRecords" },
  { path: ["breakageId"], entityType: "state:breakageRecords" },
  { path: ["drawerSessionId"], entityType: "payments:drawerSessions" },
  { path: ["requestId"], entityType: "payments:cashRequests" },
  { path: ["overpaymentId"], entityType: "payments:overpayments" },
  { path: ["tipPayoutId"], entityType: "payments:tipPayouts" },
  { path: ["input", "invoiceId"], entityType: "state:bills" },
  { path: ["input", "orderId"], entityType: "state:orders" },
  { path: ["input", "receiptId"], entityType: "state:receipts" },
  { path: ["input", "obligationId"], entityType: "payments:custodyObligations" },
];

export function referencedRecords(payload: unknown) {
  const refs: Array<{ entityType: string; entityId: string }> = [];
  if (!payload || typeof payload !== "object") return refs;
  for (const field of referenceFields) {
    let value: unknown = payload;
    for (const key of field.path)
      value =
        value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
    if (typeof value === "string" && value)
      refs.push({ entityType: field.entityType, entityId: value });
  }
  for (const [field, entityType] of [
    ["billIds", "state:bills"],
    ["obligationIds", "state:kitchenPrintObligations"],
  ] as const) {
    const ids = (payload as Record<string, unknown>)[field];
    if (Array.isArray(ids))
      for (const id of ids) if (typeof id === "string") refs.push({ entityType, entityId: id });
  }
  return refs;
}

/** The payment method a tender-bearing command names, and whether it is a cash tender. */
export function tenderOf(policy: LocalCommandPolicy, payload: unknown) {
  const body = (payload ?? {}) as Record<string, unknown>;
  const input = (body["input"] ?? {}) as Record<string, unknown>;
  switch (policy.tender) {
    case "settleInvoice":
      return { methodId: String(input["paymentMethodId"] ?? "") };
    case "applyConfiguredPayment":
      return { methodId: String(body["paymentMethodId"] ?? "") };
    case "riderCollection":
      return { category: String(input["tender"] ?? "CASH").toUpperCase() };
    case "refund":
      return { category: String(input["method"] ?? "").toUpperCase() };
    default:
      return undefined;
  }
}
