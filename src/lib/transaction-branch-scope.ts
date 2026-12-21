import { ServerOperationError } from "@/server/errors";
import { SerametHttpError, type ServerActor } from "@/lib/seramet-auth";
import type { TransactionState } from "@/lib/transaction-engine";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

// These commands write a POS draft or dispatch/bill the cart. Oversight scope is not a till.
export const posDraftActions = new Set([
  "createOrder",
  "holdOrder",
  "updateOrderDraft",
  "upsertOrderDraft",
  "upsertAndSendKitchen",
  "requestBillWithDraft",
  "amendKitchenOrder",
]);

export function branchReference(value?: { branchId?: unknown; branch?: unknown } | null) {
  return typeof value?.branchId === "string" && value.branchId.trim()
    ? value.branchId
    : typeof value?.branch === "string" && value.branch.trim()
      ? value.branch
      : undefined;
}

type ScopedRecord = { branchId?: string; branch?: string; tenantId?: string };

export function explicitPosBranch(input: {
  actor: ServerActor;
  selectedBranchId: string | null;
  requestedScope: string | null;
  draft?: ScopedRecord;
  existing?: ScopedRecord;
  existingOrderId?: string;
}) {
  const { actor, draft, existing, existingOrderId } = input;
  const invalid = (message: string): never => {
    throw new ServerOperationError("VALIDATION_FAILED", 400, message);
  };
  const forbidden = (message: string): never => {
    throw new ServerOperationError("TENANT_SCOPE_VIOLATION", 403, message);
  };
  const selected = input.selectedBranchId?.trim();
  if (
    actor.branchScope.type === "ALL" ||
    input.requestedScope === "ALL" ||
    (typeof draft?.branch === "string" && draft.branch.trim().toLowerCase() === "all branches") ||
    !selected
  )
    return invalid("Select a specific branch before saving, dispatching or billing an order.");
  if (selected !== actor.branchId || !actor.assignedBranchIds.includes(selected))
    return forbidden("The selected transaction branch is not assigned to this session.");
  const actual = actor.assignedBranches.find((branch) => branch.id === selected);
  if (!actual) return forbidden("The selected branch is unavailable.");
  const matches = (row: ScopedRecord) =>
    (!row.tenantId || row.tenantId === actor.tenantId) &&
    (!row.branchId || row.branchId === selected) &&
    (!row.branch ||
      (typeof row.branch === "string" &&
        [selected, actual.name].some(
          (name) => name.trim().toLowerCase() === row.branch!.trim().toLowerCase(),
        ))) &&
    Boolean(branchReference(row));
  if (draft && !matches(draft))
    return forbidden("The order draft does not belong to the selected branch.");
  if (existingOrderId && !existing)
    throw new ServerOperationError(
      "INVALID_STATE_TRANSITION",
      409,
      "The selected order is no longer available. Open Orders to recover it.",
    );
  if (
    existing &&
    ((existing.tenantId && existing.tenantId !== actor.tenantId) ||
      (existing.branchId ? existing.branchId !== selected : !matches(existing)))
  )
    return forbidden("This order belongs to another branch.");
  if (!draft && !existing) return invalid("An order draft or existing order is required.");
  return selected;
}

/**
 * The branches a transaction command touches, resolved from its payload and the records it
 * names. Shared by the cloud mutation handler and the local runtime (hybrid Phase 3) so both
 * authorize the same command the same way.
 */
export function branchesForAction(state: TransactionState, action: string, payload: unknown) {
  const input = payload as Record<string, unknown> | undefined;
  const branches = new Set<string>();
  if (!input) return [];
  const draft = input["draft"] as { branchId?: string; branch?: string } | undefined;
  const nestedInput = input["input"] as
    | {
        branchId?: string;
        branch?: string;
        invoiceId?: string;
        orderId?: string;
        receiptId?: string;
      }
    | undefined;
  addBranch(branches, branchReference(draft));
  addBranch(branches, branchReference(nestedInput));
  if (nestedInput?.receiptId)
    addBranch(
      branches,
      branchReference(state.receipts.find((receipt) => receipt.id === nestedInput.receiptId)),
    );
  const invoiceId = String(input["invoiceId"] ?? "");
  const orderId = String(input["orderId"] ?? "");
  const billId = String(input["billId"] ?? "");
  const refundId = String(input["refundId"] ?? "");
  const drawerId = String(input["drawerId"] ?? "");
  const externalTransactionId = String(input["externalTransactionId"] ?? "");
  const paymentId = String(input["paymentId"] ?? "");
  const purchaseOrderId = String(input["purchaseOrderId"] ?? "");
  const wastageId = String(input["wastageId"] ?? "");
  const breakageId = String(input["breakageId"] ?? "");
  const employeeId = String(input["employeeId"] ?? "");
  const obligationId = String(input["obligationId"] ?? "");
  if (obligationId) {
    addBranch(
      branches,
      branchReference(state.kitchenPrintObligations?.find((item) => item.id === obligationId)),
    );
  }
  addBranch(branches, branchReference({ branchId: input["branchId"], branch: input["branch"] }));
  if (invoiceId)
    addBranch(branches, branchReference(state.bills.find((item) => item.id === invoiceId)));
  if (billId) addBranch(branches, branchReference(state.bills.find((item) => item.id === billId)));
  if (orderId)
    addBranch(branches, branchReference(state.orders.find((item) => item.id === orderId)));
  if (refundId) {
    const refund = state.refunds.find((item) => item.id === refundId);
    addBranch(branches, branchReference(refund));
    addBranch(
      branches,
      branchReference(state.receipts.find((item) => item.id === refund?.receiptId)),
    );
  }
  if (drawerId)
    addBranch(branches, branchReference(state.cashDrawers.find((item) => item.id === drawerId)));
  if (externalTransactionId)
    addBranch(
      branches,
      branchReference(state.externalTransactions.find((item) => item.id === externalTransactionId)),
    );
  if (paymentId)
    addBranch(branches, branchReference(state.payments.find((item) => item.id === paymentId)));
  if (purchaseOrderId)
    addBranch(
      branches,
      branchReference(state.purchaseOrders.find((item) => item.id === purchaseOrderId)),
    );
  if (wastageId)
    addBranch(
      branches,
      branchReference(state.wastageRecords.find((item) => item.id === wastageId)),
    );
  if (breakageId)
    addBranch(
      branches,
      branchReference(state.breakageRecords.find((item) => item.id === breakageId)),
    );
  if (employeeId)
    addBranch(branches, branchReference(state.employees.find((item) => item.id === employeeId)));
  if (nestedInput?.invoiceId)
    addBranch(
      branches,
      branchReference(state.bills.find((item) => item.id === nestedInput.invoiceId)),
    );
  if (nestedInput?.orderId)
    addBranch(
      branches,
      branchReference(state.orders.find((item) => item.id === nestedInput.orderId)),
    );
  (input["billIds"] as string[] | undefined)?.forEach((id) =>
    addBranch(branches, branchReference(state.bills.find((item) => item.id === id))),
  );
  if (action === "replaceState") return [];
  const tenantId = state.tenantId;
  if (!tenantId) throw new SerametHttpError(409, "Transaction state has no tenant scope");
  return [...branches].map(
    (branchReference) => getConfigurationRepository().resolveBranch(tenantId, branchReference).id,
  );
}

function addBranch(branches: Set<string>, branch?: string) {
  if (branch) branches.add(branch);
}

// Compare actual branch-scoped records, not the whole tenant snapshot or global counters.
export function assertMutationScope(
  current: TransactionState,
  next: TransactionState,
  actor: ServerActor,
) {
  if (current.tenantId !== actor.tenantId || next.tenantId !== actor.tenantId)
    throw new SerametHttpError(403, "Cross-tenant mutation denied");
  const allowed = new Set(
    actor.branchScope.type === "ALL" &&
      actor.permissions.includes(permissions.tenantScopeAllBranches)
      ? actor.assignedBranchIds
      : [actor.branchId],
  );
  const names = new Set(
    actor.assignedBranches.filter((branch) => allowed.has(branch.id)).map((branch) => branch.name),
  );
  const outside = (state: TransactionState) => {
    const collections = [
      ...Object.entries(state),
      ...Object.entries(state.paymentOperations ?? {}).map(([key, value]) => [
        `payments:${key}`,
        value,
      ]),
    ];
    return collections
      .flatMap(([key, rows]) =>
        Array.isArray(rows)
          ? rows
              .filter((row) => {
                if (!row || typeof row !== "object") return false;
                const scoped = row as { tenantId?: unknown; branchId?: unknown; branch?: unknown };
                if (scoped.tenantId && scoped.tenantId !== actor.tenantId) return true;
                if (typeof scoped.branchId === "string" && scoped.branchId)
                  return !allowed.has(scoped.branchId);
                return (
                  typeof scoped.branch === "string" &&
                  Boolean(scoped.branch) &&
                  !allowed.has(scoped.branch) &&
                  !names.has(scoped.branch)
                );
              })
              .map((row) => JSON.stringify([key, row]))
          : [],
      )
      .sort();
  };
  if (JSON.stringify(outside(current)) !== JSON.stringify(outside(next)))
    throw new SerametHttpError(
      403,
      "This command would change records outside the authorized branch scope",
    );
}
