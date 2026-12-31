import { SerametHttpError, type ServerActor } from "@/lib/seramet-auth";
import { createEmptyTransactionState, type TransactionState } from "@/lib/transaction-engine";
import { closingStateForReader } from "@/payments/daily-closing";
import { emptyPaymentOperationsState } from "@/payments/payment-state";
import type { PaymentOperationsState } from "@/payments/types";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

/**
 * What a person may read of the transaction state: their branch, kitchen staff only their
 * stations' tickets, and pay only for payroll and finance. Shared by the cloud API and the
 * branch hub's local API so both answer a read the same way.
 */

export function branchRestrictedSnapshot(
  state: TransactionState,
  actor: ServerActor,
  includeBranch: boolean,
): TransactionState {
  const keep = <T extends { tenantId?: string; branchId?: string }>(rows: T[]) =>
    rows.filter((row) =>
      includeBranch
        ? row.tenantId === actor.tenantId &&
          (row.branchId === actor.branchId || row.branchId === undefined)
        : row.tenantId !== actor.tenantId ||
          (row.branchId !== actor.branchId && row.branchId !== undefined),
    );
  return {
    ...state,
    orders: keep(state.orders),
    bills: keep(state.bills),
    paymentIntents: keep(state.paymentIntents),
    payments: keep(state.payments),
    receipts: keep(state.receipts),
    externalTransactions: keep(state.externalTransactions),
    reconciliationMatches: state.reconciliationMatches,
    journalEntries: keep(state.journalEntries),
    cashDrawers: keep(state.cashDrawers),
    refunds: keep(state.refunds),
    marketplaceReceivables: keep(state.marketplaceReceivables),
    marketplaceCharges: keep(state.marketplaceCharges),
    productionAmendments: keep(state.productionAmendments),
    kitchenPrintObligations: keep(state.kitchenPrintObligations ?? []),
    auditEvents: keep(state.auditEvents),
    inventory: keep(state.inventory),
    recipes: state.recipes,
    stockMovements: keep(state.stockMovements),
    purchaseOrders: keep(state.purchaseOrders),
    wastageRecords: keep(state.wastageRecords),
    breakageRecords: keep(state.breakageRecords),
    employees: keep(state.employees),
    attendanceRecords: keep(state.attendanceRecords),
    paymentOperations: filterPaymentOperations(state.paymentOperations, actor, includeBranch),
  };
}

function filterPaymentOperations(
  operations: PaymentOperationsState | undefined,
  actor: ServerActor,
  includeBranch: boolean,
) {
  if (!operations) return emptyPaymentOperationsState();
  const keep = <T extends { tenantId: string; branchId?: string }>(rows: T[]) =>
    rows.filter((row) =>
      includeBranch
        ? row.tenantId === actor.tenantId &&
          (row.branchId === actor.branchId || row.branchId === undefined)
        : row.tenantId !== actor.tenantId ||
          (row.branchId !== actor.branchId && row.branchId !== undefined),
    );
  const settlementBatches = keep(operations.settlementBatches);
  const settlementIds = new Set(settlementBatches.map((batch) => batch.id));
  return {
    ...operations,
    accounts: keep(operations.accounts),
    intents: keep(operations.intents),
    transactions: keep(operations.transactions),
    allocations: keep(operations.allocations),
    collections: keep(operations.collections),
    drawerSessions: keep(operations.drawerSessions),
    cashMovements: keep(operations.cashMovements),
    cashRequests: keep(operations.cashRequests ?? []),
    overpayments: keep(operations.overpayments ?? []),
    tipPayouts: keep(operations.tipPayouts ?? []),
    bankTransactions: keep(operations.bankTransactions),
    settlementBatches,
    settlementLines: operations.settlementLines.filter(
      (line) => line.tenantId === actor.tenantId && settlementIds.has(line.settlementBatchId),
    ),
    reconciliationSessions: keep(operations.reconciliationSessions),
    matches: keep(operations.matches),
    exceptions: keep(operations.exceptions),
    refunds: keep(operations.refunds),
    disputes: keep(operations.disputes),
    journals: keep(operations.journals),
    dayCloses: keep(operations.dayCloses),
    closingPolicies: keep(operations.closingPolicies ?? []),
    storedValueAccounts: operations.storedValueAccounts.filter(
      (account) => account.tenantId === actor.tenantId,
    ),
    customerAccounts: operations.customerAccounts.filter(
      (account) => account.tenantId === actor.tenantId,
    ),
    customerAccountEntries: keep(operations.customerAccountEntries),
    auditEvents: keep(operations.auditEvents),
    fraudFlags: keep(operations.fraudFlags),
  };
}

/**
 * Identifies what a person may see. While it stays the same, a copy filtered for them earlier can
 * be brought up to date with changes alone; when their access changes, they need a full copy.
 */
export async function viewOfActor(actor: ServerActor): Promise<string> {
  const stations = getConfigurationRepository()
    .snapshot()
    .stations.filter(
      (station) => station.tenantId === actor.tenantId && station.branchId === actor.branchId,
    )
    .filter((station) => actor.kitchenStationIds?.includes(station.id))
    .map((station) => `${station.id}/${station.code}`)
    .sort();
  const bytes = new TextEncoder().encode(
    JSON.stringify([
      actor.tenantId,
      actor.id,
      actor.branchId,
      actor.branchScope,
      actor.salesTerminal ?? null,
      [...actor.permissions].sort(),
      stations,
    ]),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest.slice(0, 12)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function filterStateForActor(state: TransactionState, actor: ServerActor): TransactionState {
  if (state.tenantId !== actor.tenantId) {
    throw new SerametHttpError(403, "Cross-tenant read denied");
  }
  const scoped =
    actor.branchScope.type === "ALL" &&
    actor.permissions.includes(permissions.tenantScopeAllBranches)
      ? state
      : branchRestrictedSnapshot(state, actor, true);
  if (
    (actor.salesTerminal === false ||
      (!actor.permissions.includes(permissions.ordersView) &&
        actor.permissions.includes(permissions.kitchenView))) &&
    !actor.permissions.includes(permissions.reconciliationView)
  ) {
    const canSeeOrders = actor.permissions.includes(permissions.ordersView);
    const stationCodes = getConfigurationRepository()
      .snapshot()
      .stations.filter(
        (station) =>
          station.tenantId === actor.tenantId &&
          station.branchId === actor.branchId &&
          actor.kitchenStationIds?.includes(station.id),
      )
      .flatMap((station) => [station.id, station.code]);
    const orders = scoped.orders
      .filter(
        (order) =>
          canSeeOrders ||
          (actor.permissions.includes(permissions.kitchenView) &&
            order.lines.some((line) => stationCodes.includes(line.productionStation ?? ""))),
      )
      .map((order) => ({
        id: order.id,
        tenantId: order.tenantId,
        branchId: order.branchId,
        branch: order.branch,
        table: order.table,
        customer: canSeeOrders ? order.customer : "Guest",
        channel: order.channel,
        cashier: order.cashier,
        waiter: order.waiter,
        kitchenNote: order.kitchenNote,
        status: order.status,
        paymentStatus: order.paymentStatus,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        businessDate: order.businessDate,
        lines: order.lines
          .filter((line) => canSeeOrders || stationCodes.includes(line.productionStation ?? ""))
          .map((line) => ({ ...line, unitPrice: canSeeOrders ? line.unitPrice : 0 })),
        subtotal: canSeeOrders ? order.subtotal : 0,
        tax: canSeeOrders ? order.tax : 0,
        total: canSeeOrders ? order.total : 0,
      }));
    return { ...createEmptyTransactionState(actor.tenantId), orders };
  }
  const readable = closingStateForReader(
    scoped,
    actor.permissions.includes(permissions.reconciliationView),
  );
  // Pay is for payroll and finance; others (a supervisor closing the day) see names only.
  if (
    actor.permissions.includes(permissions.payrollManage) ||
    actor.permissions.includes(permissions.financeView)
  )
    return readable;
  return {
    ...readable,
    employees: readable.employees.map((employee) => ({ ...employee, netMonthlyPay: 0 })),
  };
}
