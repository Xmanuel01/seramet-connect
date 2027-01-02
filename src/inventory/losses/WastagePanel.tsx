import { useState } from "react";
import {
  Field,
  FormDialog,
  ReasonPick,
  fieldClass,
  useAction,
  useRequestKey,
} from "@/inventory/inventory-ui";
import { amount, reasonWords, typedAmount, wastageReasons } from "@/inventory/inventory-words";
import { LossList } from "@/inventory/losses/LossList";
import { useStockPlace } from "@/inventory/losses/StockPlace";
import type { useInventoryOperations } from "@/inventory/use-inventory-operations";
import { useAppContext } from "@/lib/app-context";
import { formatMoney, toMajor } from "@/lib/currency";
import { permissions } from "@/platform/permissions";

type Operations = ReturnType<typeof useInventoryOperations>;

export function WastagePanel({ operations }: { operations: Operations }) {
  const { hasPermission } = useAppContext();
  const action = useAction();
  const [adding, setAdding] = useState(false);
  return (
    <LossList
      kind="wastage"
      path="wastage"
      valueLabel="Lost"
      record="Record wastage"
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
        .flatMap((branch) => branch.wastage)
        .map((row) => ({
          id: row.id,
          name: row.item_name ?? "Unknown item",
          quantity: row.quantity_minor === null ? "" : amount(row.quantity_minor, row.unit_symbol),
          reason: reasonWords(wastageReasons, row.reason_code),
          store: row.warehouse_name ?? "",
          valueMinor: Number(row.estimated_cost_minor ?? 0),
          notes: row.notes ?? "",
          day: row.business_date,
          status: row.status,
          decision: row.decision_reason ?? "",
        }))}
      form={
        adding ? (
          <WastageForm
            branches={operations.control.data}
            busy={action.busy}
            problem={action.problem}
            onClose={() => setAdding(false)}
            onSave={async (body) => {
              const saved = await action.run(
                () => operations.command("/api/seramet/inventory/wastage", body),
                "Sent for approval. Stock goes down once it is approved.",
              );
              if (saved) setAdding(false);
            }}
          />
        ) : null
      }
    />
  );
}

function WastageForm({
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
  const place = useStockPlace(branches);
  const keyFor = useRequestKey();
  const [quantity, setQuantity] = useState("");
  const [reasonCode, setReasonCode] = useState("");
  const [notes, setNotes] = useState("");
  const micro = typedAmount(quantity);
  const unit = place.item?.base_unit_symbol;
  const cost =
    (Number(micro ?? 0) / 1_000_000) * toMajor(Number(place.item?.average_unit_cost_minor ?? 0));
  return (
    <FormDialog
      title="Record wastage"
      submit="Send for approval"
      busy={busy}
      problem={problem}
      ready={Boolean(place.itemId && place.storeId && reasonCode && micro)}
      onClose={onClose}
      onSubmit={() => {
        const body = {
          branchId: place.branchId,
          warehouseId: place.storeId,
          inventoryItemId: place.itemId,
          quantityMicro: micro,
          reasonCode,
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        };
        void onSave({ ...body, idempotencyKey: keyFor(body) });
      }}
    >
      {place.branchField}
      {place.itemField}
      <div className="grid grid-cols-2 gap-3">
        <Field label={unit ? `How much (${unit})` : "How much"}>
          <input
            inputMode="decimal"
            autoComplete="off"
            className={`${fieldClass} num`}
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </Field>
        {place.storeField}
      </div>
      <ReasonPick
        label="Why?"
        reasons={wastageReasons}
        value={reasonCode}
        onChange={setReasonCode}
      />
      <Field label="Note (optional)">
        <input
          maxLength={500}
          className={fieldClass}
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
        />
      </Field>
      {cost > 0 && (
        <p className="flex justify-between text-[13px]">
          <span className="text-muted-foreground">Cost</span>
          <span className="num font-semibold">{formatMoney(cost)}</span>
        </p>
      )}
    </FormDialog>
  );
}
