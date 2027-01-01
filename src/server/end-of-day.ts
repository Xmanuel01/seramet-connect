import { allocateInvoiceMinor, salesFigures } from "@/payments/invoice-components";
import type { TipPayout } from "@/payments/types";
import { orderedAtOf } from "@/lib/order-time";
import type { BillingRecord, TransactionState } from "@/lib/transaction-engine";
import { parseMajorAmount, sumMinor } from "@/payments/money";
import type { OrderChannelDefinition, PaymentMethodDefinition } from "@/platform/types";
import { CUSTOMER_CREDIT_TENDER, overpaymentOwedMinor } from "@/payments/overpayments";
import { deliveryRows, deliveryTotals } from "@/delivery/delivery-list";
import {
  tradingHours,
  validReportRange,
  type ReportCell,
  type TradingReport,
} from "@/finance/end-of-day";

type Scope = Omit<TradingReport, "sections"> & {
  cutoff: number;
  methods: Pick<
    PaymentMethodDefinition,
    "id" | "tenantId" | "code" | "displayName" | "category" | "enabled"
  >[];
  users: Map<string, string>;
  channels?: OrderChannelDefinition[];
};
const money = (minor: number) => ({ minor });
const total = (values: Map<string, number>) => sumMinor([...values.values()]);
function add(values: Map<string, number>, key: string, amount: number) {
  values.set(key, sumMinor([values.get(key) ?? 0, amount]));
}
const keyedRows = (values: Map<string, number>) =>
  Array.from(values, ([key, value]) => [key, money(value)]);

// Issuance, collection and drawer activity are independent populations. This is a
// live trading report, not a replacement for the signed-off closing revision.
export function endOfDay(state: TransactionState, scope: Scope): TradingReport {
  const { tenantId, branchId, branch, currency, timeZone, from, to, businessDate } = scope;
  if (state.tenantId !== tenantId || !validReportRange(from, to))
    throw new Error("Invalid trading report scope");
  if (businessDate) {
    const hours = tradingHours(businessDate, scope.cutoff);
    if (hours.from !== from || hours.to !== to)
      throw new Error("Business date does not match reporting hours");
  }
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const local = (timestamp: string) => fmt.format(new Date(timestamp)).replace(" ", "T");
  const within = (timestamp: string, explicit?: string) => {
    if (businessDate && explicit) return explicit === businessDate;
    const stamp = local(timestamp);
    return stamp >= from && stamp <= to;
  };
  const scoped = (row: { tenantId?: string; branchId?: string }) =>
    row.branchId === branchId && (!row.tenantId || row.tenantId === tenantId);
  const methods = new Map(
    scope.methods
      .filter((m) => m.tenantId === tenantId)
      .flatMap(
        (m) =>
          [
            [m.code, m],
            [m.id, m],
          ] as const,
      ),
  );
  const configured = scope.methods.filter((m) => m.tenantId === tenantId);
  const methodKey = (key: string) => methods.get(key)?.id ?? key;
  const labels = new Map(
    configured.map((m) => [
      m.id,
      configured.some((other) => other.id !== m.id && other.displayName === m.displayName)
        ? m.displayName + " (" + m.code + ")"
        : m.displayName,
    ]),
  );
  const label = (key: string) =>
    key === CUSTOMER_CREDIT_TENDER ? "Customer credit" : (labels.get(key) ?? key);
  const operator = (id: string) => scope.users.get(id) ?? id;
  const amount = (value: number) => parseMajorAmount(value, currency);
  const ops = state.paymentOperations;
  const credits = new Map<string, NonNullable<typeof ops>["customerAccountEntries"]>();
  for (const entry of ops?.customerAccountEntries ?? []) {
    if (!scoped(entry) || entry.type !== "INVOICE" || entry.currency !== currency) continue;
    const charges = credits.get(entry.sourceId) ?? [];
    charges.push(entry);
    credits.set(entry.sourceId, charges);
  }
  const tenders = new Map<string, number>();
  const counts = new Map<string, number>();
  const counted = new Set<string>();
  for (const method of configured) {
    if (method.enabled) tenders.set(method.id, 0);
  }
  const tender = (key: string, minor: number, reference: string) => {
    add(tenders, key, minor);
    if (counted.has(reference)) return;
    counted.add(reference);
    add(counts, key, 1);
  };
  const categories = new Map<string, number>();
  const quantities = new Map<string, number>();
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  const returns = new Map<string, number>();
  const receivedCounts = new Map<string, number>();
  const outgoingCounts = new Map<string, number>();
  const returnCounts = new Map<string, number>();
  const flows: ReportCell[][] = [];
  const flow = (
    when: string,
    reference: string,
    method: string,
    value: number,
    kind: "Received" | "Paid out" | "Return",
  ) => {
    add(kind === "Received" ? incoming : outgoing, method, value);
    add(kind === "Received" ? receivedCounts : outgoingCounts, method, 1);
    if (kind === "Return") {
      add(returns, method, value);
      add(returnCounts, method, 1);
    }
    flows.push([local(when).replace("T", " "), reference, kind, label(method), money(value)]);
  };
  // Confirmed provider transactions can span several invoice allocations. The
  // legacy payments they mirror remain the per-invoice tender evidence only.
  const mirrored = new Map<string, string>();
  const paymentRefs = new Map<string, string>();
  const transactions = new Map((ops?.transactions ?? []).filter(scoped).map((tx) => [tx.id, tx]));
  // refund-payout.ts writes the original request key and reason onto every
  // operational piece. Use the completed request's business date exactly once.
  const completed = new Map(
    state.refunds
      .filter((r) => scoped(r) && r.status === "COMPLETED")
      .map((r) => [r.id + ": " + r.reason, r]),
  );
  const pieces = new Map<string, string[]>();
  for (const refund of ops?.refunds ?? []) {
    if (
      !scoped(refund) ||
      !completed.has(refund.reason) ||
      refund.status !== "CONFIRMED" ||
      !refund.refundTransactionId
    )
      continue;
    const ids = pieces.get(refund.reason) ?? [];
    ids.push(refund.refundTransactionId);
    pieces.set(refund.reason, ids);
  }
  const mirroredRefunds = new Set<string>();
  for (const [key, ids] of pieces) {
    const values = ids
      .map((id) => transactions.get(id))
      .filter(
        (tx) => tx?.direction === "REFUND" && tx.currency === currency && tx.status === "CONFIRMED",
      );
    if (
      values.length === ids.length &&
      sumMinor(values.map((tx) => tx!.amountMinor)) === amount(completed.get(key)!.amount)
    )
      ids.forEach((id) => mirroredRefunds.add(id));
  }
  for (const tx of transactions.values()) {
    const legacy = tx.metadata["legacyPaymentId"];
    if (typeof legacy === "string") mirrored.set(legacy, tx.id);
    const stamp = tx.occurredAt;
    if (
      !within(stamp) ||
      tx.currency !== currency ||
      !["CONFIRMED", "MANUALLY_CONFIRMED"].includes(tx.status)
    )
      continue;
    const method = methodKey(tx.paymentMethodId);
    if (tx.direction === "REFUND" && !mirroredRefunds.has(tx.id))
      flow(stamp, tx.id, method, tx.amountMinor, "Return");
    // A cancelled app order's money handed back. The cancelled sale is already out of sales.
    if (tx.direction === "REVERSAL" && receivesMoney(methods.get(tx.paymentMethodId)?.category))
      flow(stamp, tx.id, method, tx.amountMinor, "Paid out");
    // Gift card, voucher and loyalty redemptions settle a bill from stored value: no money comes in.
    if (
      tx.direction === "COLLECTION" &&
      !tx.metadata["customerValueType"] &&
      receivesMoney(methods.get(tx.paymentMethodId)?.category)
    )
      flow(stamp, tx.id, method, tx.amountMinor, "Received");
  }
  for (const allocation of ops?.allocations ?? []) {
    if (!scoped(allocation)) continue;
    const tx = transactions.get(allocation.paymentTransactionId);
    if (!tx) continue;
    for (const reference of [
      tx.providerTransactionId,
      tx.customerReference,
      tx.id + "-" + allocation.invoiceId,
    ]) {
      if (reference)
        paymentRefs.set(
          JSON.stringify([allocation.invoiceId, methodKey(tx.paymentMethodId), reference]),
          tx.id,
        );
    }
  }
  const payments = new Map<string, TransactionState["payments"]>();
  const transactionFor = (p: TransactionState["payments"][number]) =>
    mirrored.get(p.id) ??
    paymentRefs.get(JSON.stringify([p.invoiceId, methodKey(p.method), p.reference]));
  for (const p of state.payments) {
    if (!scoped(p) || p.currency !== currency) continue;
    const list = payments.get(p.invoiceId) ?? [];
    list.push(p);
    payments.set(p.invoiceId, list);
    if (
      within(p.timestamp, p.businessDate) &&
      !transactionFor(p) &&
      receivesMoney(methods.get(p.method)?.category)
    )
      flow(p.timestamp, p.id, methodKey(p.method), amount(p.amount), "Received");
  }
  for (const refund of state.refunds) {
    const stamp = refund.completedAt ?? refund.createdAt;
    if (scoped(refund) && refund.status === "COMPLETED" && within(stamp, refund.businessDate))
      flow(stamp, refund.id, methodKey(refund.method), amount(refund.amount), "Return");
  }
  for (const movement of ops?.cashMovements ?? []) {
    if (
      !scoped(movement) ||
      movement.currency !== currency ||
      !within(movement.timestamp) ||
      movement.paymentTransactionId ||
      movement.tipPayoutId
    )
      continue;
    if (["PAID_IN", "PAID_OUT", "PETTY_CASH"].includes(movement.type))
      flow(
        movement.timestamp,
        movement.id,
        "Drawer cash movement",
        Math.abs(movement.amountMinor),
        movement.type === "PAID_IN" ? "Received" : "Paid out",
      );
  }

  // Extra money going back to customers leaves the business, but is no sales return.
  for (const row of ops?.overpayments ?? []) {
    if (!scoped(row) || row.currency !== currency) continue;
    for (const use of row.settlements) {
      if (use.status !== "COMPLETED" || !["CASH", "REFUND"].includes(use.type)) continue;
      if (!within(use.completedAt!, use.businessDate)) continue;
      const method =
        use.type === "REFUND"
          ? methodKey(row.paymentMethodId)
          : ([...methods.values()].find((item) => item.category === "CASH")?.id ?? "Cash");
      flow(use.completedAt!, use.id, method, use.amountMinor, "Paid out");
    }
  }

  // Tips handed to staff leave the business too. They were never sales, and are no expense.
  for (const row of ops?.tipPayouts ?? []) {
    if (!scoped(row) || row.currency !== currency) continue;
    const { paid, undone } = tipPayoutIn(row, within);
    if (!paid && !undone) continue;
    const method = row.paymentMethodId
      ? methodKey(row.paymentMethodId)
      : ([...methods.values()].find((item) => item.category === "CASH")?.id ?? "Cash");
    if (paid) flow(row.createdAt, row.id, method, row.amountMinor, "Paid out");
    else flow(row.undone!.at, row.id, method, row.amountMinor, "Received");
  }

  const bills = state.bills.filter(scoped);
  const byId = new Map(bills.map((b) => [b.id, b]));
  const invoices: ReportCell[][] = [];
  const items: ReportCell[][] = [];
  const salesByHour = new Map<string, number>();
  // An order entered late counts in the hour the customer ordered, not the hour it was typed.
  const lateOrders = state.orders.filter(
    (o) =>
      scoped(o) && o.orderedAt && o.status !== "CANCELLED" && within(o.createdAt, o.businessDate),
  );
  const lateById = new Map(lateOrders.map((o) => [o.id, orderedAtOf(o)]));
  const splitTotals = new Map<string, number>();
  const splitDeliveries = new Map<string, number>();
  const voidIds = new Set<string>();
  let credit = 0,
    gross = 0,
    tax = 0,
    deliveryCharged = 0,
    voidAmount = 0;
  function collectedHere(bill: BillingRecord) {
    return (ops?.custodyObligations ?? [])
      .filter((o) => scoped(o) && o.status !== "CANCELLED" && bill.orderIds.includes(o.orderId))
      .flatMap((o) => o.paymentTransactionIds)
      .filter((id) => {
        const tx = transactions.get(id);
        return (
          tx?.direction === "COLLECTION" &&
          tx.currency === currency &&
          tx.metadata["collectionPurpose"] === "DIRECT_COMPANY_COLLECTION" &&
          ["CONFIRMED", "MANUALLY_CONFIRMED"].includes(tx.status)
        );
      });
  }
  function lines(bill: BillingRecord) {
    for (const line of bill.lines) {
      const category = line.category.trim() || "Uncategorised";
      const value = Math.round(amount(line.unitPrice) * line.quantity);
      add(categories, category, value);
      quantities.set(category, (quantities.get(category) ?? 0) + line.quantity);
      items.push([bill.id, category, line.name, line.quantity, money(value)]);
    }
  }
  for (const b of bills) {
    if (!within(b.issuedAt, b.businessDate) || ["MERGED", "SPLIT", "DRAFT_BILL"].includes(b.status))
      continue;
    const value = amount(b.total);
    const issued = local(b.issuedAt).replace("T", " ");
    const charges = credits.get(b.id) ?? [];
    const onAccount = sumMinor(charges.map((charge) => charge.amountMinor));
    const provider =
      b.paymentStatus === "PROVIDER_RECEIVABLE" || b.status === "PROVIDER_RECEIVABLE";
    const sale =
      b.status !== "VOID" &&
      (b.status === "PAID" || b.paymentStatus === "PAID" || provider || onAccount > 0);
    const figures = salesFigures(b, currency);
    invoices.push([
      issued,
      b.id,
      b.status,
      money(value),
      money(sale ? figures.grossMinor : 0),
      money(sale ? figures.deliveryMinor : 0),
    ]);
    if (b.status === "VOID") {
      voidIds.add(b.id);
      voidAmount = sumMinor([voidAmount, value]);
    }
    if (!sale) continue;
    gross = sumMinor([gross, value]);
    tax = sumMinor([tax, figures.taxMinor]);
    deliveryCharged = sumMinor([deliveryCharged, figures.deliveryMinor]);
    const hourOf = (stamp: string) => stamp.slice(0, 13) + ":00";
    // A merged bill holds several orders; each keeps its own hour, by its share of the bill.
    const parts = b.orderIds.some((id) => lateById.has(id))
      ? state.orders.filter((o) => scoped(o) && b.orderIds.includes(o.id) && o.total > 0)
      : [];
    if (parts.length) {
      const shares = allocateInvoiceMinor(
        figures.grossMinor,
        parts.map((o) => amount(o.total)),
      );
      parts.forEach((o, index) => {
        const ordered = lateById.get(o.id);
        add(
          salesByHour,
          hourOf(ordered ? local(ordered).replace("T", " ") : issued),
          shares[index]!,
        );
      });
    } else add(salesByHour, hourOf(issued), figures.grossMinor);
    let assigned = 0,
      creditTender = 0;
    for (const payment of payments.get(b.id) ?? []) {
      const paid = amount(payment.amount);
      assigned = sumMinor([assigned, paid]);
      const tx = transactionFor(payment);
      tender(methodKey(payment.method), paid, tx ? "tx:" + tx : "payment:" + payment.id);
      if (methods.get(payment.method)?.category === "CREDIT")
        creditTender = sumMinor([creditTender, paid]);
    }
    // Money the restaurant took itself for a delivery-app order never becomes a bill payment.
    if (provider)
      for (const id of collectedHere(b)) {
        const tx = transactions.get(id)!;
        const forOrder = tx.amountMinor - Number(tx.metadata["overpaymentMinor"] ?? 0);
        const paid = Math.min(forOrder, Math.max(0, value - assigned));
        if (!paid) continue;
        assigned = sumMinor([assigned, paid]);
        tender(methodKey(tx.paymentMethodId), paid, "tx:" + id);
      }
    const house = Math.min(Math.max(0, value - assigned), Math.max(0, onAccount - creditTender));
    let remaining = house;
    for (const charge of charges) {
      if (!remaining) break;
      const portion = Math.min(remaining, charge.amountMinor);
      tender(
        charge.paymentMethodId ? methodKey(charge.paymentMethodId) : "House account",
        portion,
        "credit:" + charge.id,
      );
      remaining -= portion;
    }
    credit = sumMinor([credit, creditTender, house]);
    const remainder = sumMinor([value, -assigned, -house]);
    if (remainder)
      add(tenders, provider ? "Owed by delivery apps" : "Unallocated difference", remainder);
    // Parts split by amount (evenly or not) share the parent's items; parts split by item
    // carry only their own items and count like any bill.
    if (b.splitFromBillId && b.splitMethod !== "ITEM") {
      add(splitTotals, b.splitFromBillId, value);
      add(splitDeliveries, b.splitFromBillId, figures.deliveryMinor);
    } else lines(b);
  }
  // Amount splits copy all parent lines, not a quantity share.
  for (const [id, settled] of splitTotals) {
    const parent = byId.get(id);
    if (parent?.status === "SPLIT" && amount(parent.total) === settled) lines(parent);
    else
      add(
        categories,
        "Split sales without item allocation",
        sumMinor([settled, -(splitDeliveries.get(id) ?? 0)]),
      );
  }
  // A delivery charge is not something the restaurant sold, so it follows the categories' total.
  const adjustment = sumMinor([gross, -deliveryCharged, -total(categories)]);
  const categoryRows: ReportCell[][] = Array.from(categories, ([name, value]) => [
    name,
    quantities.get(name) ?? "",
    money(value),
  ]);
  if (adjustment)
    categoryRows.push(["Taxes, charges, discounts and rounding", "", money(adjustment)]);
  const qty = Array.from(quantities.values()).reduce((a, b) => a + b, 0);
  const returned = total(returns);
  const net = sumMinor([gross, -returned]);
  const grossSales = sumMinor([gross, -deliveryCharged]);
  const voidReceipts = state.receipts.filter((r) => scoped(r) && voidIds.has(r.invoiceId));
  const shorts = new Map<string, number>();
  const overages = new Map<string, number>();
  const shifts: ReportCell[][] = [];
  for (const drawer of ops?.drawerSessions ?? []) {
    if (
      !scoped(drawer) ||
      drawer.baseCurrency !== currency ||
      !within(drawer.openedAt, drawer.businessDate)
    )
      continue;
    const variance = drawer.varianceMinor;
    if (variance !== undefined && variance < 0) add(shorts, drawer.employeeId, -variance);
    if (variance !== undefined && variance > 0) add(overages, drawer.employeeId, variance);
    shifts.push([
      operator(drawer.employeeId),
      local(drawer.openedAt).replace("T", " "),
      drawer.closedAt ? local(drawer.closedAt).replace("T", " ") : drawer.status,
      money(drawer.openingFloatMinor),
      money(drawer.expectedCashMinor),
      drawer.countedCashMinor === undefined ? "Not counted" : money(drawer.countedCashMinor),
      variance === undefined ? "Pending" : money(variance),
    ]);
  }
  // Orders by order date, paid or not, so this is not part of the sales total above it.
  const deliveries = deliveryRows(
    state.orders.filter((o) => scoped(o) && within(o.createdAt, o.businessDate)),
    scope.channels ?? [],
    currency,
  );
  const delivered = deliveryTotals(deliveries);
  const byUser = (values: Map<string, number>) =>
    Array.from(values, ([id, value]) => [operator(id), money(value)]);
  const breakdown = (
    title: string,
    column: string,
    values: Map<string, number>,
    rows = keyedRows(values),
  ) => ({
    title,
    columns: [column, "Amount"],
    rows,
    totals: [["Total", money(total(values))]],
  });
  const byMethod = (
    title: string,
    values: Map<string, number>,
    transactions: Map<string, number>,
  ) => ({
    title,
    columns: ["Payment method", "Transactions", "Amount"],
    rows: Array.from(values, ([key, value]) => [
      label(key),
      transactions.get(key) ?? 0,
      money(value),
    ]),
    totals: [["Total", total(transactions), money(total(values))]],
  });
  const creditCount = [...counts].reduce(
    (sum, [key, n]) =>
      sum + (key === "House account" || methods.get(key)?.category === "CREDIT" ? n : 0),
    0,
  );
  return {
    tenantId,
    branchId,
    branch,
    currency,
    timeZone,
    from,
    to,
    ...(businessDate ? { businessDate } : {}),
    sections: {
      Summary: [
        {
          title: "Sales summary",
          columns: ["Sales", "Amount"],
          rows: [
            ["Gross sales (with tax)", money(grossSales)],
            ["Tax in those sales", money(tax)],
            ["Net sales (without tax)", money(sumMinor([grossSales, -tax]))],
            ["Deliveries", money(deliveryCharged)],
            ["Total billed (gross sales + deliveries)", money(gross)],
            ["Less: sales returns", money(returned)],
            ["Less: credit sales", money(credit)],
          ],
          totals: [["Billed, after returns and credit", money(sumMinor([net, -credit]))]],
        },
        {
          ...byMethod("Sales per payment method", tenders, counts),
          totals: [
            ["Total billed", total(counts), money(gross)],
            ["After returns", "", money(net)],
          ],
        },
        {
          title: "Sales per category",
          columns: ["Category", "Quantity", "Amount"],
          rows: categoryRows,
          totals: [
            ["Gross sales", qty, money(sumMinor([gross, -deliveryCharged]))],
            ["Deliveries", "", money(deliveryCharged)],
            ["Total billed", "", money(gross)],
            ["After returns", "", money(net)],
          ],
        },
        ...(deliveries.length
          ? [
              {
                title: "Deliveries (by order date, paid or not)",
                columns: ["Source", "Orders", "Delivery fees", "Order total"],
                rows: delivered.sources.map((row) => [
                  row.source,
                  row.count,
                  money(row.feeMinor),
                  money(row.totalMinor),
                ]),
                totals: [
                  [
                    "Total deliveries",
                    delivered.count,
                    money(delivered.feeMinor),
                    money(delivered.totalMinor),
                  ],
                ],
              },
            ]
          : []),
        byMethod("Payments received (money in)", incoming, receivedCounts),
        byMethod("Payments made (money out)", outgoing, outgoingCounts),
        ...extraMoneyTable(state, { scoped, within, currency }),
        ...tipsPaidTable(state, { scoped, within, currency }),
        breakdown("Shorts", "User", shorts, byUser(shorts)),
        breakdown("Overages", "User", overages, byUser(overages)),
        {
          title: "Summary",
          columns: ["Measure", "Count", "Amount"],
          rows: [
            ["Total shorts", "", money(total(shorts))],
            ["Total overages", "", money(total(overages))],
            ["Total credit sales", creditCount, money(credit)],
            [
              "Total voided receipts",
              voidReceipts.length,
              money(sumMinor(voidReceipts.map((r) => amount(r.total)))),
            ],
            ["Voided invoices", voidIds.size, money(voidAmount)],
          ],
        },
      ],
      Detailed: [
        {
          title: "Invoices",
          columns: ["Issued", "Invoice", "Status", "Invoice total", "Gross sales", "Delivery"],
          rows: invoices,
        },
        {
          title: "Items sold",
          columns: ["Invoice", "Category", "Item", "Quantity", "Amount"],
          rows: items,
        },
        {
          title: "Payment activity",
          columns: ["Time", "Record", "Activity", "Method", "Amount"],
          rows: flows,
        },
        ...(deliveries.length
          ? [
              {
                title: "Deliveries",
                columns: [
                  "Ordered",
                  "Order",
                  "Source",
                  "Rider",
                  "Status",
                  "Delivery fee",
                  "Order total",
                ],
                rows: [...deliveries]
                  .reverse()
                  .map((row) => [
                    local(orderedAtOf(row.order)).replace("T", " "),
                    row.order.id,
                    row.source,
                    row.rider,
                    row.status,
                    money(row.feeMinor),
                    money(row.totalMinor),
                  ]),
                totals: [
                  [
                    delivered.leftOut ? "Total without held, cancelled and refunded" : "Total",
                    delivered.count,
                    "",
                    "",
                    "",
                    money(delivered.feeMinor),
                    money(delivered.totalMinor),
                  ],
                ],
              },
            ]
          : []),
      ],
      Analysis: [
        breakdown(
          "Gross sales by hour",
          "Hour",
          new Map([...salesByHour].sort(([a], [b]) => a.localeCompare(b))),
        ),
        ...(lateOrders.length
          ? [
              {
                title: "Orders entered late",
                columns: ["Ordered", "Entered", "Order", "Entered by", "Total"],
                rows: lateOrders.map((o) => [
                  local(orderedAtOf(o)).replace("T", " "),
                  local(o.createdAt).replace("T", " "),
                  o.id,
                  o.cashier,
                  money(amount(o.total)),
                ]),
              },
            ]
          : []),
        byMethod("Returns by method", returns, returnCounts),
        {
          title: "Net money movement",
          columns: ["Flow", "Amount"],
          rows: [
            ["Money in", money(total(incoming))],
            ["Money out", money(total(outgoing))],
          ],
          totals: [["Net movement", money(sumMinor([total(incoming), -total(outgoing)]))]],
        },
      ],
      Shifts: [
        {
          title: "Cashier shifts",
          columns: [
            "User",
            "Opened",
            "Closed / status",
            "Float",
            "Expected",
            "Counted",
            "Variance",
          ],
          rows: shifts,
        },
      ],
    },
  };
}

/** Money paid above bills in these hours, and where it went. Never part of sales. */
function extraMoneyTable(
  state: TransactionState,
  scope: {
    scoped: (row: { tenantId?: string; branchId?: string }) => boolean;
    within: (timestamp: string, businessDate?: string) => boolean;
    currency: string;
  },
) {
  const rows = (state.paymentOperations?.overpayments ?? []).filter(
    (row) => scope.scoped(row) && row.currency === scope.currency,
  );
  const received = rows.filter((row) => scope.within(row.createdAt, row.businessDate));
  const uses = rows
    .flatMap((row) => row.settlements)
    .filter(
      (use) => use.status === "COMPLETED" && scope.within(use.completedAt!, use.businessDate),
    );
  if (!received.length && !uses.length) return [];
  const used = (type: string) => {
    const found = uses.filter((use) => use.type === type);
    return [found.length, money(sumMinor(found.map((use) => use.amountMinor)))] as const;
  };
  return [
    {
      title: "Extra money from customers (not sales)",
      columns: ["Movement", "Count", "Amount"],
      rows: [
        [
          "Paid above the bill",
          received.length,
          money(sumMinor(received.map((row) => row.amountMinor))),
        ],
        ["Returned in cash", ...used("CASH")],
        ["Sent back", ...used("REFUND")],
        ["Used on other bills", ...used("INVOICE")],
        ["Left as tips", ...used("TIP")],
      ] as ReportCell[][],
      totals: [
        [
          "Still owed to customers now",
          rows.filter((row) => overpaymentOwedMinor(row) > 0).length,
          money(sumMinor(rows.map(overpaymentOwedMinor))),
        ],
      ] as ReportCell[][],
    },
  ];
}

/** What a pay-out did in these hours. Paid and undone within them, it was nothing. */
function tipPayoutIn(
  row: TipPayout,
  within: (timestamp: string, businessDate?: string) => boolean,
) {
  const paid = within(row.createdAt, row.businessDate);
  const undone = Boolean(row.undone && within(row.undone.at, row.undone.businessDate));
  return { paid: paid && !undone, undone: undone && !paid };
}

/** Tips handed to each member of staff in these hours, less pay-outs undone in them. */
function tipsPaidTable(
  state: TransactionState,
  scope: {
    scoped: (row: { tenantId?: string; branchId?: string }) => boolean;
    within: (timestamp: string, businessDate?: string) => boolean;
    currency: string;
  },
) {
  const lines = (state.paymentOperations?.tipPayouts ?? [])
    .filter((row) => scope.scoped(row) && row.currency === scope.currency)
    .flatMap((row) => {
      const { paid, undone } = tipPayoutIn(row, scope.within);
      if (paid) return row.lines;
      return undone ? row.lines.map((line) => ({ ...line, amountMinor: -line.amountMinor })) : [];
    });
  if (!lines.length) return [];
  const people = new Map<string, { name: string; count: number; minor: number }>();
  for (const line of lines) {
    const known = people.get(line.employeeId) ?? { name: line.employeeName, count: 0, minor: 0 };
    // A pay-out undone after its own day takes back one.
    known.count += Math.sign(line.amountMinor);
    known.minor += line.amountMinor;
    people.set(line.employeeId, known);
  }
  return [
    {
      title: "Tips paid to staff (not sales or expenses)",
      columns: ["Staff", "Count", "Amount"],
      rows: [...people.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((row) => [row.name, row.count, money(row.minor)]) as ReportCell[][],
      totals: [
        [
          "Total",
          lines.reduce((count, line) => count + Math.sign(line.amountMinor), 0),
          money(sumMinor(lines.map((line) => line.amountMinor))),
        ],
      ] as ReportCell[][],
    },
  ];
}

/** Account credit and stored-value redemptions settle bills without money coming in. */
function receivesMoney(category: string | undefined) {
  return category !== "CREDIT" && category !== "VOUCHER" && category !== "LOYALTY";
}
