import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { pendingGuestReview } from "@/guest/pending-review";
import {
  nextTransactionRecordId,
  TransactionEngine,
  type TransactionState,
  type TransactionLine,
} from "@/lib/transaction-engine";
import type { ServerActor } from "@/lib/seramet-auth";
import { businessDateForTimestamp } from "@/lib/business-date";
import { quantityCostMinor, QUANTITY_SCALE } from "@/inventory/quantity";
import { custodyLedger } from "@/payments/custody-ledger";
import { permissions } from "@/platform/permissions";
import { allocateInvoiceMinor, splitInvoiceComponents } from "@/payments/invoice-components";
import { majorFromMinor, parseMajorAmount } from "@/payments/money";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

/** Voids are online, atomic, reasoned corrections; recorded payments must be refunded. */
export function voidOrder(
  state: TransactionState,
  input: { orderId?: string; invoiceId?: string; lineIds?: string[]; reason: string },
  actor: ServerActor,
) {
  if (!actor.permissions.includes(permissions.ordersCancel))
    throw new Error("Order cancellation permission is required");
  if (typeof input.reason !== "string" || !input.reason.trim())
    throw new Error("A void reason is required");
  if (input.reason.length > 1000) throw new Error("Void reason is too long");
  if (!!input.orderId === !!input.invoiceId) throw new Error("Choose an order or an invoice");
  const sourceBill = input.invoiceId
    ? state.bills.find((bill) => bill.id === input.invoiceId)
    : undefined;
  if (input.invoiceId && !sourceBill) throw new Error("Invoice was not found");
  if (sourceBill?.status === "VOID") throw new Error("This invoice is already void");
  const orderIds = sourceBill?.orderIds ?? [input.orderId!];
  const orders = orderIds.map((id) => state.orders.find((order) => order.id === id));
  if (!orders.length || orders.some((order) => !order))
    throw new Error("Source order was not found");
  for (const row of [...orders, ...(sourceBill ? [sourceBill] : [])]) {
    if (!row || row.tenantId !== actor.tenantId || row.branchId !== actor.branchId)
      throw new Error("Void must belong to the active restaurant and branch");
  }
  if (orders.some((order) => order && pendingGuestReview(order)))
    throw new Error("Use cashier review to reject or change a pending guest order");
  if (sourceBill && ["SPLIT", "MERGED"].includes(sourceBill.status))
    throw new Error(
      sourceBill.status === "SPLIT"
        ? "This invoice was split; void it from one of its open parts"
        : "This invoice was merged into another; void the merged invoice",
    );
  // Only invoices still in force count. Void ones (such as one an earlier item void replaced),
  // and the originals of a split or a merge, are history.
  const bills = state.bills.filter(
    (bill) =>
      !["VOID", "SPLIT", "MERGED"].includes(bill.status) &&
      bill.orderIds.some((id) => orderIds.includes(id)),
  );
  const activeLineIds = orders.flatMap((order) =>
    order!.lines.filter((line) => line.productionStatus !== "CANCELLED").map((line) => line.id),
  );
  const wholeOrder =
    input.lineIds === undefined ||
    (Array.isArray(input.lineIds) && activeLineIds.every((id) => input.lineIds!.includes(id)));
  const splitParent = bills.find((bill) => bill.splitFromBillId)?.splitFromBillId;
  const splitParts = splitParent
    ? bills.every((bill) => bill.splitFromBillId === splitParent)
    : false;
  if (splitParent && !splitParts)
    throw new Error(
      "This order's invoices were split and changed again; use the authorized invoice correction workflow",
    );
  // Voiding a split bill voids the whole table: every open part, and the order. Each part holds
  // all the items, so voiding single items from one part would not say which guest's share drops.
  if (splitParts && !wholeOrder)
    throw new Error(
      "This bill is split. Merge its parts back into one invoice first, then void the items",
    );
  if (sourceBill && !splitParts && bills.some((bill) => bill.id !== sourceBill.id))
    throw new Error(
      "This order has multiple invoices; use the authorized invoice correction workflow",
    );
  if (
    bills.some(
      (bill) => bill.paid > 0 || bill.paymentStatus !== "UNPAID" || bill.status === "VOID",
    ) ||
    orders.some(
      (order) =>
        order && ["PAID", "PARTIALLY_PAID", "REFUNDED", "CANCELLED"].includes(order.status),
    )
  )
    throw new Error(
      "Paid or cancelled records cannot be voided; use refunds for received payments",
    );
  const billIds = bills.map((bill) => bill.id);
  const branch = getConfigurationRepository().resolveBranch(actor.tenantId, actor.branchId);
  const businessDate = (date: string) =>
    businessDateForTimestamp(
      date,
      branch.timezone ?? getConfigurationRepository().getTenant(actor.tenantId).timezone,
      branchCutoffMinutes(branch),
    );
  if (state.payments.some((payment) => billIds.includes(payment.invoiceId)))
    throw new Error("Received payments require a refund");
  if (
    state.paymentOperations?.intents.some(
      (intent) =>
        intent.invoiceIds.some((id) => billIds.includes(id)) &&
        !["CANCELLED", "EXPIRED", "FAILED"].includes(intent.status),
    ) ||
    state.paymentOperations?.transactions.some(
      (payment) =>
        billIds.includes(payment.merchantReference) &&
        !["FAILED", "NOT_FOUND", "REVERSED"].includes(payment.status),
    )
  )
    throw new Error("Resolve pending or received payments before voiding");
  if (
    state.paymentOperations?.dayCloses.some(
      (day) =>
        day.branchId === actor.branchId &&
        day.status === "CLOSED" &&
        (orders.some(
          (order) => (order!.businessDate ?? businessDate(order!.createdAt)) === day.businessDate,
        ) ||
          bills.some(
            (bill) => (bill.businessDate ?? businessDate(bill.issuedAt)) === day.businessDate,
          )),
    )
  )
    throw new Error(
      "This record belongs to a closed business period; use the authorized correction workflow",
    );
  if (
    state.paymentIntents.some(
      (intent) =>
        billIds.includes(intent.invoiceId) &&
        !["CANCELLED", "EXPIRED", "FAILED"].includes(intent.status),
    ) ||
    state.receipts.some((receipt) => billIds.includes(receipt.invoiceId))
  )
    throw new Error("Resolve payments or use refunds before voiding this invoice");
  if (orders.some((order) => order?.externalSource))
    throw new Error("Provider orders must be cancelled through their order channel");
  const active = orders.flatMap((order) =>
    order!.lines.filter((line) => line.productionStatus !== "CANCELLED"),
  );
  if (
    input.lineIds !== undefined &&
    (!Array.isArray(input.lineIds) ||
      !input.lineIds.length ||
      new Set(input.lineIds).size !== input.lineIds.length ||
      input.lineIds.some((id) => !active.some((line) => line.id === id)))
  )
    throw new Error("Select valid active items to void");
  const selected = new Set(input.lineIds ?? active.map((line) => line.id));
  const recordedCurrencies = new Set(
    [
      ...orders.flatMap((order) => [
        order!.financialComponents?.currency,
        order!.guestContext?.currency,
      ]),
      ...bills.map((bill) => bill.financialComponents?.currency),
    ].filter((value): value is string => !!value),
  );
  if (recordedCurrencies.size > 1)
    throw new Error("Recorded order and invoice currencies disagree; use an authorized correction");
  const currency =
    [...recordedCurrencies][0] ??
    getConfigurationRepository().getTenant(actor.tenantId).defaultCurrency;
  let next = structuredClone(state);
  const stamp = new Date().toISOString();
  // Preserve the original tax/discount proportions rather than repricing at today's menu rates.
  const reduce = (record: {
    lines: TransactionLine[];
    subtotal: number;
    tax: number;
    total: number;
    financialComponents?: import("@/payments/invoice-components").InvoiceComponents;
  }) => {
    const lines = record.lines.filter((line) => line.productionStatus !== "CANCELLED");
    const weights = lines.map((line) =>
      quantityCostMinor(
        Math.round(line.quantity * QUANTITY_SCALE),
        parseMajorAmount(line.unitPrice, currency),
      ),
    );
    if (!weights.some((weight) => weight > 0))
      throw new Error("Zero-value items require a full order void");
    const deliveryMinor = record.financialComponents?.deliveryChargeMinor ?? 0;
    const payableMinor = record.financialComponents?.deliveryPayableMinor ?? 0;
    const totals = allocateInvoiceMinor(
      parseMajorAmount(record.total, currency) - deliveryMinor,
      weights,
    );
    const taxes = allocateInvoiceMinor(parseMajorAmount(record.tax, currency), weights);
    const keep = lines.map((line, i) => (selected.has(line.id) ? -1 : i)).filter((i) => i >= 0);
    const totalMinor = deliveryMinor + keep.reduce((sum, i) => sum + totals[i]!, 0);
    const parts = record.financialComponents
      ? splitInvoiceComponents(
          {
            ...record.financialComponents,
            totalMinor: record.financialComponents.totalMinor - deliveryMinor,
            deliveryChargeMinor: 0,
            deliveryPayableMinor: 0,
          },
          totals,
        )
      : undefined;
    const taxMinor = parts
      ? keep.reduce((sum, i) => sum + parts[i]!.taxMinor, 0)
      : keep.reduce((sum, i) => sum + taxes[i]!, 0);
    if (parts && record.financialComponents) {
      const components = { ...record.financialComponents };
      for (const field of [
        "grossSalesMinor",
        "discountsMinor",
        "netSalesMinor",
        "serviceChargeMinor",
        "taxMinor",
        "totalMinor",
        "deliveryChargeMinor",
        "deliveryPayableMinor",
      ] as const) {
        if (components[field] !== undefined)
          components[field] = keep.reduce((sum, i) => sum + (parts[i]![field] ?? 0), 0);
      }
      components.totalMinor += deliveryMinor;
      if (components.deliveryChargeMinor !== undefined)
        components.deliveryChargeMinor = deliveryMinor;
      if (components.deliveryPayableMinor !== undefined)
        components.deliveryPayableMinor = payableMinor;
      record.financialComponents = components;
    }
    record.total = majorFromMinor(totalMinor, currency);
    record.tax = majorFromMinor(taxMinor, currency);
    record.subtotal = majorFromMinor(totalMinor - taxMinor, currency);
  };
  for (const original of orders) {
    const removed = original!.lines.filter((line) => selected.has(line.id));
    if (!removed.length) continue;
    if (
      original!.lines
        .filter((line) => line.productionStatus !== "CANCELLED")
        .every((line) => selected.has(line.id))
    ) {
      const amendmentCount = next.productionAmendments.length;
      next = TransactionEngine.cancelOrder(next, original!.id, {
        user: actor.name,
        reason: input.reason.trim(),
        affectedItems: removed.map((line) => line.name),
      });
      next = custodyLedger.cancelObligation(next, {
        tenantId: actor.tenantId,
        orderId: original!.id,
        actor: actor.name,
        reason: input.reason.trim(),
      });
      if (
        next.productionAmendments.length === amendmentCount &&
        removed.some((line) => line.sentAt)
      ) {
        next.productionAmendments.unshift({
          id: crypto.randomUUID(),
          tenantId: actor.tenantId,
          branchId: actor.branchId,
          branch: original!.branch,
          orderId: original!.id,
          type: "CANCEL_ITEM",
          lines: removed.map((line) => ({ ...line, productionStatus: "CANCELLED" })),
          reason: input.reason.trim(),
          requestedBy: actor.name,
          printStatus: "PENDING",
          createdAt: stamp,
        });
      }
    } else {
      const order = next.orders.find((row) => row.id === original!.id)!;
      reduce(order);
      order.lines = order.lines.filter((line) => !selected.has(line.id));
      order.updatedAt = stamp;
      next.productionAmendments.unshift({
        id: crypto.randomUUID(),
        tenantId: actor.tenantId,
        branchId: actor.branchId,
        branch: order.branch,
        orderId: order.id,
        type: "CANCEL_ITEM",
        lines: removed.map((line) => ({ ...line, productionStatus: "CANCELLED" })),
        reason: input.reason.trim(),
        requestedBy: actor.name,
        printStatus: "PENDING",
        createdAt: stamp,
      });
    }
  }
  const replacements: string[] = [];
  for (const bill of next.bills.filter((row) => billIds.includes(row.id))) {
    if (bill.lines.every((line) => selected.has(line.id))) bill.status = "VOID";
    else {
      // An issued invoice is already posted to the ledger, so its amounts cannot change in
      // place. Void it (which reverses its posting) and issue a corrected invoice, on the same
      // business date, for the items that are left.
      const corrected = structuredClone(bill);
      reduce(corrected);
      corrected.lines = corrected.lines.filter((line) => !selected.has(line.id));
      corrected.id = nextTransactionRecordId("BILL", next.bills);
      corrected.replacesBillId = bill.id;
      corrected.issuedAt = stamp;
      corrected.businessDate = bill.businessDate ?? businessDate(bill.issuedAt);
      bill.status = "VOID";
      next.bills.unshift(corrected);
      replacements.push(corrected.id);
    }
  }
  next.auditEvents.unshift({
    id: crypto.randomUUID(),
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    time: stamp,
    actor: actor.name,
    role: actor.role,
    branch: orders[0]!.branch,
    module: "Orders",
    action: input.lineIds ? "Voided items" : "Voided invoice/order",
    record: input.invoiceId ?? input.orderId!,
    before: JSON.stringify(active.filter((line) => selected.has(line.id))),
    after: replacements.length
      ? `${input.reason.trim()} (corrected invoice ${replacements.join(", ")})`
      : input.reason.trim(),
  });
  return next;
}
