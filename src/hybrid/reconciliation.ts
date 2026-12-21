import type { TransactionState } from "@/lib/transaction-engine";

/**
 * Till-to-cloud financial reconciliation (docs/hybrid/phase-4/FINANCIAL_RECONCILIATION.md).
 *
 * Both sides summarise the same branch and business day from their own records with this one
 * function, so a difference is a difference in the records, never in the arithmetic. The till
 * sends its summary; the cloud computes its own and compares. Nothing here changes a record:
 * findings are reported for the existing correction workflows (voids, refunds, reversals,
 * adjustments), never fixed by editing history.
 *
 * Amounts in the transaction state are major units (KES 1,200.50); summaries are integer minor
 * units so the comparison is exact.
 */
export const RECONCILIATION_VERSION = 1;

const minor = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value * 100) : 0;
const minorInt = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;

const COUNTED_INVOICE = (status: string) =>
  !["VOID", "MERGED", "SPLIT", "DRAFT_BILL"].includes(status);

export type DaySummary = {
  version: typeof RECONCILIATION_VERSION;
  branchId: string;
  businessDate: string;
  counts: Record<string, number>;
  money: Record<string, number>;
  paymentsByMethod: Record<string, number>;
  ids: {
    orders: string[];
    invoices: string[];
    payments: string[];
    receipts: string[];
    refunds: string[];
    stockMovements: string[];
    cashMovements: string[];
  };
  /** Records whose own figures are inconsistent on this side alone. */
  integrity: {
    overpaidInvoices: string[];
    unbalancedJournals: string[];
    duplicatePaymentReferences: string[];
  };
};

type Dated = { id: string; branchId?: string; businessDate?: string };

export function summariseBranchDay(
  state: TransactionState,
  input: { branchId: string; businessDate: string },
): DaySummary {
  const inScope = <T extends Dated>(rows: readonly T[] | undefined) =>
    (rows ?? []).filter(
      (row) => row.branchId === input.branchId && row.businessDate === input.businessDate,
    );
  const sorted = (rows: ReadonlyArray<{ id: string }>) => rows.map((row) => row.id).sort();

  const orders = inScope(state.orders);
  const invoices = inScope(state.bills).filter((row) => COUNTED_INVOICE(row.status));
  const payments = inScope(state.payments);
  const receipts = inScope(state.receipts);
  const refunds = inScope(state.refunds as unknown as Dated[]) as unknown as Array<
    Dated & { amount?: number; status?: string }
  >;
  const invoiceIds = new Set(invoices.map((row) => row.id));
  const orderIds = new Set(orders.map((row) => row.id));
  const stock = (state.stockMovements ?? []).filter(
    (row) => row.branchId === input.branchId && orderIds.has(row.reference.split(":")[0] ?? ""),
  );
  const operations = state.paymentOperations;
  // Cash movements carry a time, not a business date: those of drawer sessions opened for this
  // branch and business day are the day's cash.
  const drawerSessions = new Set(
    (operations?.drawerSessions ?? [])
      .filter((row) => row.branchId === input.branchId && row.businessDate === input.businessDate)
      .map((row) => row.id),
  );
  const cashMovements = (operations?.cashMovements ?? []).filter((row) =>
    drawerSessions.has(row.drawerSessionId),
  );
  const custody = (operations?.custodyMovements ?? []).filter(
    (row) => row.branchId === input.branchId && orderIds.has(row.orderId),
  );
  const journals = inScope(state.journalEntries);

  const money: Record<string, number> = {
    grossSales: 0,
    discounts: 0,
    netSales: 0,
    serviceCharge: 0,
    deliveryCharge: 0,
    tax: 0,
    invoiceTotal: 0,
    invoicePaid: 0,
    outstanding: 0,
    payments: 0,
    refunds: 0,
    cashMovementsNet: 0,
    riderCollections: 0,
    riderRemittances: 0,
    journalDebits: 0,
    journalCredits: 0,
    orderTotal: 0,
  };
  for (const order of orders)
    if (order.status !== "CANCELLED") money["orderTotal"]! += minor(order.total);
  for (const invoice of invoices) {
    const components = invoice.financialComponents;
    if (components) {
      money["grossSales"]! += minorInt(components.grossSalesMinor);
      money["discounts"]! += minorInt(components.discountsMinor);
      money["netSales"]! += minorInt(components.netSalesMinor);
      money["serviceCharge"]! += minorInt(components.serviceChargeMinor);
      money["deliveryCharge"]! += minorInt(components.deliveryChargeMinor);
    } else {
      money["grossSales"]! += minor(invoice.subtotal);
      money["netSales"]! += minor(invoice.subtotal);
    }
    money["tax"]! += minor(invoice.tax);
    money["invoiceTotal"]! += minor(invoice.total);
    money["invoicePaid"]! += minor(invoice.paid);
    money["outstanding"]! += Math.max(0, minor(invoice.total) - minor(invoice.paid));
  }
  const paymentsByMethod: Record<string, number> = {};
  for (const payment of payments) {
    money["payments"]! += minor(payment.amount);
    const method = String(payment.method || "UNKNOWN").toUpperCase();
    paymentsByMethod[method] = (paymentsByMethod[method] ?? 0) + minor(payment.amount);
  }
  for (const refund of refunds)
    if (refund.status !== "REJECTED") money["refunds"]! += minor(refund.amount);
  for (const movement of cashMovements) {
    const sign = ["REFUND", "PAID_OUT", "CASH_DROP", "PETTY_CASH"].includes(String(movement.type))
      ? -1
      : 1;
    money["cashMovementsNet"]! += sign * minorInt(movement.amountMinor);
  }
  for (const movement of custody) {
    const amount = minorInt(movement.amountMinor);
    if (movement.type === "CUSTOMER_COLLECTION") money["riderCollections"]! += amount;
    if (movement.type === "RIDER_REMITTANCE") money["riderRemittances"]! += amount;
  }
  const unbalancedJournals: string[] = [];
  for (const journal of journals) {
    let debit = 0;
    let credit = 0;
    for (const line of journal.lines ?? []) {
      debit += minor(line.debit);
      credit += minor(line.credit);
    }
    money["journalDebits"]! += debit;
    money["journalCredits"]! += credit;
    if (debit !== credit) unbalancedJournals.push(journal.id);
  }
  const references = new Map<string, number>();
  for (const payment of payments) {
    const method = String(payment.method).toUpperCase();
    if (method === "CASH" || !payment.reference) continue;
    const key = `${method}|${payment.reference.toUpperCase()}`;
    references.set(key, (references.get(key) ?? 0) + 1);
  }
  return {
    version: RECONCILIATION_VERSION,
    branchId: input.branchId,
    businessDate: input.businessDate,
    counts: {
      orders: orders.length,
      cancelledOrders: orders.filter((row) => row.status === "CANCELLED").length,
      invoices: invoices.length,
      paidInvoices: invoices.filter((row) => row.paymentStatus === "PAID").length,
      payments: payments.length,
      receipts: receipts.length,
      refunds: refunds.length,
      stockMovements: stock.length,
      cashMovements: cashMovements.length,
      custodyMovements: custody.length,
      journals: journals.length,
    },
    money,
    paymentsByMethod,
    ids: {
      orders: sorted(orders),
      invoices: sorted(invoices),
      payments: sorted(payments),
      receipts: sorted(receipts),
      refunds: sorted(refunds),
      stockMovements: sorted(stock),
      cashMovements: sorted(cashMovements),
    },
    integrity: {
      overpaidInvoices: invoices
        .filter((row) => minor(row.paid) > minor(row.total) && invoiceIds.has(row.id))
        .map((row) => row.id)
        .sort(),
      unbalancedJournals: unbalancedJournals.sort(),
      duplicatePaymentReferences: [...references.entries()]
        .filter(([, count]) => count > 1)
        .map(([key]) => key)
        .sort(),
    },
  };
}

export const discrepancyKinds = [
  "MISSING_IN_CLOUD",
  "MISSING_ON_TILL",
  "AMOUNT_MISMATCH",
  "COUNT_MISMATCH",
  "DUPLICATE_RECORD",
  "UNBALANCED_POSTING",
  "PENDING_SYNCHRONISATION",
  "REJECTED_TRANSACTIONS",
  "UNVERIFIED_PAYMENTS",
] as const;
export type DiscrepancyKind = (typeof discrepancyKinds)[number];

export type Discrepancy = {
  kind: DiscrepancyKind;
  field: string;
  local?: number;
  cloud?: number;
  ids?: string[];
};

export type ReconciliationStatus = "BALANCED" | "DISCREPANCIES" | "INCOMPLETE";

/**
 * Compares the till's summary with the cloud's. `pending` is the number of commands the till
 * still holds or the cloud has not accepted; `held` the number held for review; `unverified`
 * payment references not yet confirmed. While any of those is non-zero the day cannot be
 * BALANCED: it is INCOMPLETE, whatever the totals say.
 */
export function compareDaySummaries(
  local: DaySummary,
  cloud: DaySummary,
  context: { pending: number; held: number; unverified: number },
): { status: ReconciliationStatus; discrepancies: Discrepancy[] } {
  const discrepancies: Discrepancy[] = [];
  for (const field of Object.keys(local.ids) as Array<keyof DaySummary["ids"]>) {
    const localIds = new Set(local.ids[field]);
    const cloudIds = new Set(cloud.ids[field]);
    const missingInCloud = [...localIds].filter((id) => !cloudIds.has(id));
    const missingOnTill = [...cloudIds].filter((id) => !localIds.has(id));
    if (missingInCloud.length)
      discrepancies.push({ kind: "MISSING_IN_CLOUD", field, ids: missingInCloud.slice(0, 100) });
    if (missingOnTill.length)
      discrepancies.push({ kind: "MISSING_ON_TILL", field, ids: missingOnTill.slice(0, 100) });
  }
  for (const field of new Set([...Object.keys(local.counts), ...Object.keys(cloud.counts)])) {
    const l = local.counts[field] ?? 0;
    const c = cloud.counts[field] ?? 0;
    if (l !== c) discrepancies.push({ kind: "COUNT_MISMATCH", field, local: l, cloud: c });
  }
  for (const field of new Set([...Object.keys(local.money), ...Object.keys(cloud.money)])) {
    const l = local.money[field] ?? 0;
    const c = cloud.money[field] ?? 0;
    if (l !== c) discrepancies.push({ kind: "AMOUNT_MISMATCH", field, local: l, cloud: c });
  }
  for (const method of new Set([
    ...Object.keys(local.paymentsByMethod),
    ...Object.keys(cloud.paymentsByMethod),
  ])) {
    const l = local.paymentsByMethod[method] ?? 0;
    const c = cloud.paymentsByMethod[method] ?? 0;
    if (l !== c)
      discrepancies.push({
        kind: "AMOUNT_MISMATCH",
        field: `payments.${method}`,
        local: l,
        cloud: c,
      });
  }
  for (const side of [local, cloud]) {
    const where = side === local ? "till" : "cloud";
    if (side.integrity.overpaidInvoices.length)
      discrepancies.push({
        kind: "DUPLICATE_RECORD",
        field: `${where}.overpaidInvoices`,
        ids: side.integrity.overpaidInvoices,
      });
    if (side.integrity.duplicatePaymentReferences.length)
      discrepancies.push({
        kind: "DUPLICATE_RECORD",
        field: `${where}.paymentReferences`,
        ids: side.integrity.duplicatePaymentReferences,
      });
    if (side.integrity.unbalancedJournals.length)
      discrepancies.push({
        kind: "UNBALANCED_POSTING",
        field: `${where}.journals`,
        ids: side.integrity.unbalancedJournals,
      });
  }
  if (context.pending)
    discrepancies.push({
      kind: "PENDING_SYNCHRONISATION",
      field: "commands",
      local: context.pending,
    });
  if (context.held)
    discrepancies.push({ kind: "REJECTED_TRANSACTIONS", field: "commands", cloud: context.held });
  if (context.unverified)
    discrepancies.push({
      kind: "UNVERIFIED_PAYMENTS",
      field: "paymentReferences",
      local: context.unverified,
    });
  const blocking = context.pending > 0 || context.held > 0 || context.unverified > 0;
  const status: ReconciliationStatus = blocking
    ? "INCOMPLETE"
    : discrepancies.length
      ? "DISCREPANCIES"
      : "BALANCED";
  return { status, discrepancies };
}
