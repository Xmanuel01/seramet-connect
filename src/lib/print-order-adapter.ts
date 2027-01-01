import { appReceiptOf } from "@/integrations/marketplace/app-receipt";
import type {
  BillingRecord,
  KitchenPrintObligation,
  PaymentRecord,
  ReceiptRecord,
  TransactionOrder,
  TransactionState,
} from "@/lib/transaction-engine";
import type { OrderForPrint, ProductionStation } from "@/lib/seramet-print-service";
import type { InvoiceComponents } from "@/payments/invoice-components";
import { majorFromMinor } from "@/payments/money";
import { invoiceDisplayName } from "@/lib/invoice-split";
import { DEVELOPMENT_TENANT_FALLBACK } from "@/platform/pilot-defaults";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

function productionStation(value?: string): ProductionStation {
  const station = value?.trim();
  return (station || "NONE") as ProductionStation;
}

/**
 * Documents print item lines at gross, so the subtotal they show is gross sales
 * with any discount and service charge on their own rows. A bill's own subtotal
 * is net of discount and includes service charge, which would leave the printed
 * lines and total disagreeing.
 */
function printedSubtotal(components: InvoiceComponents | undefined, subtotal: number) {
  if (!components) return { subtotal };
  const major = (minor: number) => majorFromMinor(minor, components.currency);
  return {
    subtotal: major(components.grossSalesMinor),
    ...(components.deliveryChargeMinor
      ? { deliveryCharge: major(components.deliveryChargeMinor) }
      : {}),
    ...(components.serviceChargeMinor
      ? { serviceCharge: major(components.serviceChargeMinor) }
      : {}),
    ...(components.discountsMinor ? { discount: major(components.discountsMinor) } : {}),
  };
}

/**
 * A part of a bill split by amount holds the whole table's items but only a share of the money,
 * so it prints as one share line rather than items that don't add up to its total.
 */
function printLines(bill: BillingRecord | undefined, lines: BillingRecord["lines"]) {
  if (bill?.splitFromBillId && bill.splitMethod !== "ITEM")
    return [
      {
        id: `${bill.id}-share`,
        name: `Share of ${invoiceDisplayName(bill.splitFromBillId)} (${bill.customer})`,
        category: "Bill share",
        quantity: 1,
        // Matches the printed subtotal, which shows gross sales before tax and charges.
        unitPrice: bill.financialComponents
          ? majorFromMinor(
              bill.financialComponents.grossSalesMinor,
              bill.financialComponents.currency,
            )
          : bill.subtotal,
        productionStation: productionStation(),
      },
    ];
  return lines.map((line) => ({
    id: line.id,
    name: line.name,
    category: line.category,
    quantity: line.quantity,
    unitPrice: line.unitPrice,
    productionStation: productionStation(line.productionStation),
    ...(line.itemNote ? { itemNote: line.itemNote } : {}),
  }));
}

function orderTypeFromBilling(row: BillingRecord, orders: TransactionOrder[] = []) {
  const repository = getConfigurationRepository();
  const tenantId = row.tenantId ?? DEVELOPMENT_TENANT_FALLBACK;
  const order = orders.find((candidate) => row.orderIds.includes(candidate.id));
  const channels = repository.listOrderChannels(tenantId, false);
  const configured = order
    ? channels.find(
        (channel) =>
          channel.id === order.channel ||
          channel.code === order.channel ||
          channel.displayName === order.channel,
      )
    : channels.find((channel) =>
        row.table ? channel.channelType === "DINE_IN" : channel.channelType === "TAKEAWAY",
      );
  return configured?.displayName ?? "Configured channel";
}

export function billingRecordToPrintOrder(
  row: BillingRecord,
  payments: PaymentRecord[],
  orders: TransactionOrder[] = [],
): OrderForPrint {
  const invoicePayments = payments.filter((payment) => payment.invoiceId === row.id);
  const operator = invoicePayments[0]?.cashier ?? "Branch Operator";
  // The waiter who took the order, when the bill's order is known.
  const waiter = orders.find((order) => row.orderIds.includes(order.id))?.waiter;
  return {
    orderId: row.orderIds[0] ?? row.id,
    branch: row.branch,
    terminalId:
      invoicePayments[0]?.terminal ??
      `${row.branch.toUpperCase().replace(/[^A-Z0-9]/g, "")}-POS-01`,
    ...(row.table ? { table: row.table } : {}),
    orderType: orderTypeFromBilling(row, orders),
    requestedBy: operator,
    cashier: operator,
    waiter: waiter ?? operator,
    createdAt: row.issuedAt,
    customer: row.customer,
    deliveryDetails:
      row.deliveryDetails ??
      orders
        .filter((order) => row.orderIds.includes(order.id))
        .flatMap((order) => (order.delivery ? [order.delivery] : [])),
    ...(row.paymentStatus === "PAID" ? { receiptNumber: row.id.replace(/^INV/i, "RCP") } : {}),
    invoiceNumber: row.id,
    ...(invoicePayments[0]
      ? {
          paymentMethod: invoicePayments[0].method.replaceAll("_", " "),
          paymentReference: invoicePayments[0].reference,
        }
      : {}),
    paymentBreakdown: invoicePayments.map((payment) => ({
      method: payment.method.replaceAll("_", " "),
      amount: payment.amount,
      reference: payment.reference,
    })),
    lines: printLines(row, row.lines),
    ...printedSubtotal(row.financialComponents, row.subtotal),
    tax: row.tax,
    total: row.total,
    paid: row.paid,
  };
}

export function receiptRecordToPrintOrder(
  receipt: ReceiptRecord,
  state: TransactionState,
): OrderForPrint | null {
  const bill = state.bills.find((item) => item.id === receipt.invoiceId);
  const order = state.orders.find((item) => item.id === receipt.orderId);
  const sourceLines = bill?.lines ?? order?.lines ?? [];
  if (sourceLines.length === 0) return null;

  const subtotal = bill?.subtotal ?? order?.subtotal ?? receipt.total;
  const tax = bill?.tax ?? order?.tax ?? Math.max(0, receipt.total - subtotal);
  const customer = receipt.customer || bill?.customer || order?.customer || "Walk-in Customer";
  const orderType = order
    ? orderTypeFromBilling(
        bill ?? {
          id: receipt.invoiceId,
          ...(receipt.tenantId ? { tenantId: receipt.tenantId } : {}),
          ...(receipt.branchId ? { branchId: receipt.branchId } : {}),
          orderIds: [order.id],
          branch: receipt.branch,
          customer,
          issuedAt: receipt.issuedAt,
          dueAt: receipt.issuedAt,
          status: "PAID",
          paymentStatus: "PAID",
          subtotal,
          tax,
          total: receipt.total,
          paid: receipt.total,
          lines: order.lines,
        },
        [order],
      )
    : bill
      ? orderTypeFromBilling(bill, state.orders)
      : "Configured channel";
  const table = bill?.table ?? order?.table;

  return {
    orderId: receipt.orderId,
    branch: receipt.branch,
    terminalId:
      state.payments.find((payment) => payment.invoiceId === receipt.invoiceId)?.terminal ??
      `${receipt.branch.toUpperCase().replace(/[^A-Z0-9]/g, "")}-POS-01`,
    ...(table ? { table } : {}),
    orderType,
    requestedBy: receipt.cashier,
    cashier: receipt.cashier,
    waiter: order?.waiter ?? receipt.cashier,
    createdAt: receipt.issuedAt,
    customer,
    deliveryDetails: bill?.deliveryDetails ?? (order?.delivery ? [order.delivery] : []),
    ...(order?.kitchenNote ? { kitchenNote: order.kitchenNote } : {}),
    receiptNumber: receipt.id,
    invoiceNumber: receipt.invoiceId,
    ...(receipt.paymentBreakdown[0]
      ? {
          paymentMethod: receipt.paymentBreakdown[0].method.replaceAll("_", " "),
          paymentReference: receipt.paymentBreakdown[0].reference,
        }
      : {}),
    paymentBreakdown: receipt.paymentBreakdown.map((payment) => ({
      method: payment.method.replaceAll("_", " "),
      amount: payment.amount,
      reference: payment.reference,
    })),
    lines: printLines(bill, sourceLines),
    ...printedSubtotal(bill?.financialComponents ?? order?.financialComponents, subtotal),
    tax,
    total: receipt.total,
    paid: receipt.paidAmount,
    change: receipt.change,
  };
}

export function billingDocumentToPrintOrder(
  bill: BillingRecord,
  state: TransactionState,
  documentType: "BILL" | "INVOICE" | "RECEIPT",
): OrderForPrint | null {
  if (documentType !== "RECEIPT")
    return billingRecordToPrintOrder(bill, state.payments, state.orders);
  const receipt = state.receipts.find(
    (item) =>
      item.invoiceId === bill.id &&
      item.tenantId === bill.tenantId &&
      item.branchId === bill.branchId &&
      item.branch === bill.branch,
  );
  return receipt ? receiptRecordToPrintOrder(receipt, state) : null;
}

/** The kitchen or bar ticket of one print obligation, as the station's printer gets it. */
export function kitchenObligationToPrintOrder(
  obligation: KitchenPrintObligation,
  order: TransactionOrder,
  requestedBy: string,
  terminalId: string,
): OrderForPrint {
  const source = order.externalSource;
  const wanted = source?.isScheduled ? (source.scheduledFor ?? source.scheduledReadyAt) : undefined;
  const until = appReceiptOf(order)?.scheduledUntil;
  return {
    ...(wanted ? { scheduledFor: { from: wanted, ...(until ? { until } : {}) } } : {}),
    orderId: order.id,
    branch: order.branch,
    terminalId,
    kitchenObligationId: obligation.id,
    orderType: order.channel,
    requestedBy: obligation.kind === "REPRINT" ? requestedBy : order.cashier,
    cashier: order.cashier,
    waiter: order.waiter ?? order.cashier,
    createdAt: obligation.createdAt,
    ...(order.table ? { table: order.table } : {}),
    ...(order.customer ? { customer: order.customer } : {}),
    ...(order.kitchenNote ? { kitchenNote: order.kitchenNote } : {}),
    lines: obligation.lines.map((line) => ({
      ...line,
      productionStation: line.productionStation ?? "NONE",
    })),
    subtotal: order.subtotal,
    tax: order.tax,
    total: order.total,
  };
}
