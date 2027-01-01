import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import {
  businessDateForTimestamp,
  businessDatePeriod,
  localHour,
  shiftBusinessDate,
} from "@/lib/business-date";
import { projectFinancialLifecycle } from "@/lib/financial-lifecycle";
import { orderedAtOf } from "@/lib/order-time";
import type { TransactionState } from "@/lib/transaction-engine";
import { salesFigures } from "@/payments/invoice-components";
import { majorFromMinor, parseMajorAmount, sumMinor } from "@/payments/money";
import type { Branch } from "@/platform/types";

type DashboardPeriod = "Today" | "Yesterday" | "Week" | "Month";

type DashboardFinancialsInput = {
  state: TransactionState;
  tenantId: string;
  branches: Branch[];
  period: DashboardPeriod;
  now: Date;
  currency: string;
  fallbackTimeZone: string;
  locale: string;
};

function branchContext(branch: Branch, fallbackTimeZone: string) {
  return {
    timeZone: branch.timezone ?? fallbackTimeZone,
    cutoffMinutes: branchCutoffMinutes(branch),
  };
}

function branchMatches(value: string | undefined, branch: Branch) {
  return value === branch.id || value === branch.name;
}

export function buildDashboardFinancials(input: DashboardFinancialsInput) {
  const branchReports = input.branches.map((branch) => {
    const context = branchContext(branch, input.fallbackTimeZone);
    const range = businessDatePeriod(
      input.period,
      input.now,
      context.timeZone,
      context.cutoffMinutes,
    );
    const inRange = (timestamp: string, explicit?: string) => {
      const businessDate =
        explicit ?? businessDateForTimestamp(timestamp, context.timeZone, context.cutoffMinutes);
      return businessDate >= range.from && businessDate <= range.to;
    };
    const projectionCache = new Map<string, ReturnType<typeof projectFinancialLifecycle>>();
    const projectionFor = (businessDate: string) => {
      let projection = projectionCache.get(businessDate);
      if (!projection) {
        projection = projectFinancialLifecycle(input.state, {
          tenantId: input.tenantId,
          branchId: branch.id,
          businessDate,
          currency: input.currency,
          timeZone: context.timeZone,
          businessDayCutoffMinutes: context.cutoffMinutes,
        });
        projectionCache.set(businessDate, projection);
      }
      return projection;
    };
    const projections = [];
    for (
      let businessDate = range.from;
      businessDate <= range.to;
      businessDate = shiftBusinessDate(businessDate, 1)
    ) {
      projections.push(projectionFor(businessDate));
    }
    const orders = input.state.orders.filter(
      (order) =>
        branchMatches(order.branchId ?? order.branch, branch) &&
        inRange(order.createdAt, order.businessDate) &&
        !["DRAFT", "HELD", "CANCELLED", "REFUNDED"].includes(order.status),
    );
    const periodInvoiceIds = new Set(
      input.state.bills
        .filter(
          (bill) =>
            bill.branchId === branch.id &&
            inRange(bill.issuedAt, bill.businessDate) &&
            !["DRAFT_BILL", "VOID", "MERGED", "SPLIT"].includes(bill.status),
        )
        .map((bill) => bill.id),
    );
    const marketplaceOutstandingMinor = sumMinor(
      input.state.marketplaceReceivables
        .filter(
          (row) =>
            row.tenantId === input.tenantId &&
            row.branchId === branch.id &&
            row.currency === input.currency &&
            periodInvoiceIds.has(row.invoiceId) &&
            !["CANCELLED", "SETTLED"].includes(row.status),
        )
        .map((row) =>
          parseMajorAmount(
            Math.max(
              0,
              (row.platformExpectedAmount ?? row.externallyCollectedAmount) - row.settledAmount,
            ),
            input.currency,
          ),
        ),
    );
    const movements = input.state.stockMovements.filter(
      (movement) =>
        branchMatches(movement.branchId ?? movement.branch, branch) &&
        movement.type === "SALE_CONSUMPTION" &&
        inRange(movement.createdAt),
    );
    const costMinor = sumMinor(
      movements.map((movement) =>
        parseMajorAmount(Math.abs(movement.quantity) * movement.unitCost, input.currency),
      ),
    );
    const netSalesMinor = sumMinor(projections.map((row) => row.netSalesMinor!));
    const grossSalesMinor = sumMinor(projections.map((row) => row.grossSalesMinor!));
    const deliveriesMinor = sumMinor(projections.map((row) => row.deliveryMinor!));
    const collectedMinor = sumMinor(projections.map((row) => row.collectedMinor));
    const currentBusinessDate = businessDateForTimestamp(
      input.now,
      context.timeZone,
      context.cutoffMinutes,
    );

    return {
      branch,
      context,
      orders,
      movements,
      projections,
      costMinor,
      netSalesMinor,
      grossSalesMinor,
      deliveriesMinor,
      collectedMinor,
      marketplaceOutstandingMinor,
      currentBusinessDate,
      projectionFor,
    };
  });

  const trend = Array.from({ length: 7 }, (_, index) => {
    const offset = index - 6;
    const referenceDate = shiftBusinessDate(
      branchReports[0]?.currentBusinessDate ??
        businessDateForTimestamp(input.now, input.fallbackTimeZone, 0),
      offset,
    );
    const salesMinor = sumMinor(
      branchReports.map((report) => {
        const businessDate = shiftBusinessDate(report.currentBusinessDate, offset);
        return report.projectionFor(businessDate).netSalesMinor!;
      }),
    );
    const costMinor = sumMinor(
      branchReports.flatMap((report) => {
        const businessDate = shiftBusinessDate(report.currentBusinessDate, offset);
        return input.state.stockMovements
          .filter(
            (movement) =>
              branchMatches(movement.branchId ?? movement.branch, report.branch) &&
              movement.type === "SALE_CONSUMPTION" &&
              businessDateForTimestamp(
                movement.createdAt,
                report.context.timeZone,
                report.context.cutoffMinutes,
              ) === businessDate,
          )
          .map((movement) =>
            parseMajorAmount(Math.abs(movement.quantity) * movement.unitCost, input.currency),
          );
      }),
    );
    return {
      d: new Date(`${referenceDate}T12:00:00.000Z`).toLocaleDateString(input.locale, {
        weekday: "short",
        timeZone: "UTC",
      }),
      sales: majorFromMinor(salesMinor, input.currency),
      cost: majorFromMinor(costMinor, input.currency),
    };
  });

  const hourTotals = Array.from({ length: 24 }, () => 0);
  for (const report of branchReports)
    for (const order of report.orders) {
      const hour = localHour(orderedAtOf(order), report.context.timeZone);
      hourTotals[hour] = sumMinor([
        hourTotals[hour]!,
        salesFigures(order, input.currency).grossMinor,
      ]);
    }
  const orderedByHour = hourTotals
    .map((minor, hour) => ({
      h: `${String(hour).padStart(2, "0")}:00`,
      v: majorFromMinor(minor, input.currency),
    }))
    .filter((row) => row.v > 0);
  const channels = [
    ...new Set(branchReports.flatMap((report) => report.orders.map((order) => order.channel))),
  ].map((channel) => ({
    name: channel,
    value: majorFromMinor(
      sumMinor(
        branchReports.flatMap((report) =>
          report.orders
            .filter((order) => order.channel === channel)
            .map((order) => salesFigures(order, input.currency).grossMinor),
        ),
      ),
      input.currency,
    ),
  }));
  const branches = branchReports.map((report) => {
    const sales = majorFromMinor(report.netSalesMinor, input.currency);
    const cost = majorFromMinor(report.costMinor, input.currency);
    const margin = sales > 0 ? ((sales - cost) / sales) * 100 : 0;
    return {
      branch: report.branch.name,
      sales,
      orders: report.orders.length,
      margin: Math.round(margin),
      foodCost: sales > 0 ? Math.round((cost / sales) * 100) : 0,
      status: sales === 0 ? "No activity" : margin >= 60 ? "Healthy" : "Attention",
    };
  });

  // Rank settled orders by recorded item value, not invoice totals: split bills must
  // not count the same ordered product twice. Item value is before invoice adjustments.
  const products = new Map<string, { name: string; quantity: number; valueMinor: number }>();
  for (const order of branchReports.flatMap((report) => report.orders)) {
    if (!["PAID", "PROVIDER_RECEIVABLE"].includes(order.paymentStatus)) continue;
    for (const line of order.lines) {
      if (line.quantity <= 0 || line.productionStatus === "CANCELLED") continue;
      const key = line.productId ? `product:${line.productId}` : `name:${line.name}`;
      const product = products.get(key) ?? { name: line.name, quantity: 0, valueMinor: 0 };
      product.quantity += line.quantity;
      product.valueMinor = sumMinor([
        product.valueMinor,
        parseMajorAmount(line.quantity * line.unitPrice, input.currency),
      ]);
      products.set(key, product);
    }
  }
  const topProducts = [...products.entries()].map(([id, product]) => ({
    id,
    name: product.name,
    quantity: product.quantity,
    value: majorFromMinor(product.valueMinor, input.currency),
  }));
  const tenderTotals = new Map<string, number>();
  for (const report of branchReports) {
    for (const projection of report.projections) {
      for (const tender of projection.tenders) {
        tenderTotals.set(
          tender.method,
          sumMinor([tenderTotals.get(tender.method) ?? 0, tender.amountMinor]),
        );
      }
    }
  }
  const paymentBreakdown = [...tenderTotals.entries()]
    .map(([method, minor]) => ({ method, value: majorFromMinor(minor, input.currency) }))
    .sort((a, b) => b.value - a.value || a.method.localeCompare(b.method));

  return {
    topProducts,
    paymentBreakdown,
    marketplaceOutstanding: majorFromMinor(
      sumMinor(branchReports.map((report) => report.marketplaceOutstandingMinor)),
      input.currency,
    ),
    netSales: majorFromMinor(
      sumMinor(branchReports.map((report) => report.netSalesMinor)),
      input.currency,
    ),
    grossSales: majorFromMinor(
      sumMinor(branchReports.map((report) => report.grossSalesMinor)),
      input.currency,
    ),
    deliveries: majorFromMinor(
      sumMinor(branchReports.map((report) => report.deliveriesMinor)),
      input.currency,
    ),
    /** Every order at its selling price, settled or not, without delivery. */
    orderValue: majorFromMinor(
      sumMinor(
        branchReports.flatMap((report) =>
          report.orders.map((order) => salesFigures(order, input.currency).grossMinor),
        ),
      ),
      input.currency,
    ),
    cost: majorFromMinor(sumMinor(branchReports.map((report) => report.costMinor)), input.currency),
    collected: majorFromMinor(
      sumMinor(branchReports.map((report) => report.collectedMinor)),
      input.currency,
    ),
    orders: branchReports.flatMap((report) => report.orders),
    trend,
    hourly: orderedByHour,
    channels,
    branches,
  };
}
