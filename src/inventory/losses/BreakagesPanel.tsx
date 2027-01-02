import { useState } from "react";
import {
  BranchField,
  Field,
  FormDialog,
  ReasonPick,
  fieldClass,
  openStores,
  useAction,
  useRequestKey,
} from "@/inventory/inventory-ui";
import { amount, breakageReasons, reasonWords, typedAmount } from "@/inventory/inventory-words";
import { LossList } from "@/inventory/losses/LossList";
import type { useInventoryOperations } from "@/inventory/use-inventory-operations";
import { useAppContext } from "@/lib/app-context";
import { toMinor } from "@/lib/currency";
import { permissions } from "@/platform/permissions";

type Operations = ReturnType<typeof useInventoryOperations>;

export function BreakagesPanel({ operations }: { operations: Operations }) {
  const { hasPermission } = useAppContext();
  const action = useAction();
  const [adding, setAdding] = useState(false);
  return (
    <LossList
      kind="breakage"
      path="breakages"
      valueLabel="Lost"
      record="Record breakage"
      operations={operations}
      action={action}
      mayDecide={
        hasPermission(permissions.inventoryWastageApprove) ||
        hasPermission(permissions.wasteApprove)
      }
      onRecord={() => {
        action.clear();
        setAdding(true);
      }}
      rows={operations.data
        .flatMap((branch) => branch.breakages)
        .map((row) => ({
          id: row.id,
          name: row.asset_name ?? "Unknown item",
          quantity: row.quantity_minor === null ? "" : amount(row.quantity_minor, row.unit_label),
          reason: reasonWords(breakageReasons, row.reason_code),
          store: row.warehouse_name ?? "",
          valueMinor: Number(row.estimated_value_minor ?? 0),
          notes: row.notes ?? "",
          day: row.business_date ?? row.created_at,
          status: row.status,
          decision: row.decision_reason ?? "",
        }))}
      form={
        adding ? (
          <BreakageForm
            branches={operations.control.data}
            busy={action.busy}
            problem={action.problem}
            onClose={() => setAdding(false)}
            onSave={async (body) => {
              const saved = await action.run(
                () => operations.command("/api/seramet/inventory/breakages", body),
                "Sent for approval.",
              );
              if (saved) setAdding(false);
            }}
          />
        ) : null
      }
    />
  );
}

function BreakageForm({
  branches,
  busy,
  problem,
  onClose,
  onSave,
}: {
  branches: Operations["control"]["data"];
  busy: boolean;
  problem: string;
  onClose: () => void;
  onSave: (body: object) => Promise<void>;
}) {
  const { currency } = useAppContext();
  const keyFor = useRequestKey();
  const [branchId, setBranchId] = useState(branches[0]?.branchId ?? "");
  const stores = openStores(branches.find((row) => row.branchId === branchId)?.warehouses);
  const [storeId, setStoreId] = useState("");
  const [name, setName] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [unitLabel, setUnitLabel] = useState("pcs");
  const [value, setValue] = useState("");
  const [reasonCode, setReasonCode] = useState("DAMAGED");
  const [notes, setNotes] = useState("");
  const micro = typedAmount(quantity);
  const worth = value.trim() ? Number(value) : Number.NaN;
  return (
    <FormDialog
      title="Record breakage"
      submit="Send for approval"
      busy={busy}
      problem={problem}
      ready={Boolean(
        branchId && name.trim() && micro && unitLabel.trim() && reasonCode && worth >= 0,
      )}
      onClose={onClose}
      onSubmit={() => {
        const body = {
          branchId,
          ...(storeId ? { warehouseId: storeId } : {}),
          assetName: name.trim(),
          quantityMicro: micro,
          unitLabel: unitLabel.trim(),
          reasonCode,
          estimatedValueMinor: toMinor(worth),
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        };
        void onSave({ ...body, idempotencyKey: keyFor(body) });
      }}
    >
      <BranchField
        branchIds={branches.map((row) => row.branchId)}
        value={branchId}
        onChange={(next) => {
          setBranchId(next);
          setStoreId("");
        }}
      />
      <Field label="What broke?">
        <input
          maxLength={160}
          placeholder="Plate, glass, blender jar"
          className={fieldClass}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <div className="grid grid-cols-3 gap-3">
        <Field label="How many">
          <input
            inputMode="decimal"
            autoComplete="off"
            className={`${fieldClass} num`}
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </Field>
        <Field label="Unit">
          <input
            maxLength={40}
            className={fieldClass}
            value={unitLabel}
            onChange={(event) => setUnitLabel(event.target.value)}
          />
        </Field>
        <Field label={`Cost (${currency})`}>
          <input
            inputMode="decimal"
            autoComplete="off"
            className={`${fieldClass} num`}
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
        </Field>
      </div>
      <ReasonPick
        label="Why?"
        reasons={breakageReasons}
        value={reasonCode}
        onChange={setReasonCode}
      />
      <div className="grid grid-cols-2 gap-3">
        <Field label="Store (optional)">
          <select
            className={fieldClass}
            value={storeId}
            onChange={(event) => setStoreId(event.target.value)}
          >
            <option value="">None</option>
            {stores.map((store) => (
              <option key={store.id} value={store.id}>
                {store.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Note (optional)">
          <input
            maxLength={500}
            className={fieldClass}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
          />
        </Field>
      </div>
    </FormDialog>
  );
}
