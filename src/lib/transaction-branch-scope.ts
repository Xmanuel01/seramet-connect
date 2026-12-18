import { ServerOperationError } from "@/server/errors";
import type { ServerActor } from "@/lib/seramet-auth";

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
