import { useState } from "react";
import {
  Field,
  FormDialog,
  ReasonPick,
  fieldClass,
  useAction,
  useRequestKey,
} from "@/inventory/inventory-ui";
import {
  correctionReasons,
  reasonWords,
  signedAmount,
  typedAmount,
} from "@/inventory/inventory-words";
import { LossList } from "@/inventory/losses/LossList";
import { useStockPlace } from "@/inventory/losses/StockPlace";
import type { useInventoryOperations } from "@/inventory/use-inventory-operations";
import { useAppContext } from "@/lib/app-context";
import { toMinor } from "@/lib/currency";
import { permissions } from "@/platform/permissions";

type Operations = ReturnType<typeof useInventoryOperations>;

export function CorrectionsPanel({
  operations,
  startItemId,
  onStarted,
}: {
  operations: Operations;
  /** Opens the form on this item, for "Correct stock" on the item's page. */
  startItemId: string;
  onStarted: () => void;
}) {
  const { hasPermission } = useAppContext();
  const action = useAction();
  const [pressed, setPressed] = useState(false);
  const adding = pressed || Boolean(startItemId);
  const close = () => {
    setPressed(false);
    onStarted();
  };
  return (
    <LossList
      kind="correction"
      path="adjustments"
      valueLabel="Changed"
      record="New correction"
      operations={operations}
      action={action}
      mayDecide={hasPermission(permissions.inventoryAdjustApprove)}
      onRecord={() => {
        action.clear();
        setPressed(true);
      }}
      rows={operations.data
        .flatMap((branch) => branch.adjustments)
        .map((row) => ({
          id: row.id,
          name: row.item_name,
          quantity: signedAmount(row.quantity_minor, row.unit_symbol),
          reason: reasonWords(correctionReasons, row.reason_code),
          store: row.warehouse_name,
          valueMinor: Number(row.estimated_value_minor ?? 0),
          notes: row.notes ?? "",
          day: row.business_date,
          status: row.status,
          decision: row.decision_reason ?? "",
        }))}
      form={
        adding && operations.control.data.length ? (
          <CorrectionForm
            startItemId={startItemId}
            branches={operations.control.data}
            busy={action.busy}
            problem={action.problem}
            onClose={close}
            onSave={async (body) => {
              const saved = await action.run(
                () => operations.command("/api/seramet/inventory/adjustments", body),
                "Sent for approval. Stock changes once it is approved.",
              );
              if (saved) close();
            }}
          />
        ) : null
      }
    />
  );
}

function CorrectionForm({
  startItemId,
  branches,
  busy,
  problem,
  onClose,
  onSave,
}: {
  startItemId: string;
  branches: Operations["control"]["data"];
  busy: boolean;
  problem: string;
  onClose: () => void;
  onSave: (body: object) => Promise<void>;
}) {
  const { currency } = useAppContext();
  const place = useStockPlace(branches, startItemId);
  const keyFor = useRequestKey();
  const [direction, setDirection] = useState("");
  const [quantity, setQuantity] = useState("");
  const [unitCost, setUnitCost] = useState("");
  const [reasonCode, setReasonCode] = useState("");
  const [notes, setNotes] = useState("");
  const micro = typedAmount(quantity);
  const cost = unitCost.trim() ? Number(unitCost) : null;
  const unit = place.item?.base_unit_symbol;
  return (
    <FormDialog
      title="New correction"
      submit="Send for approval"
      busy={busy}
      problem={problem}
      ready={Boolean(
        place.itemId &&
        place.storeId &&
        direction &&
        micro &&
        reasonCode &&
        (cost === null || cost >= 0),
      )}
      onClose={onClose}
      onSubmit={() => {
        const body = {
          branchId: place.branchId,
          warehouseId: place.storeId,
          inventoryItemId: place.itemId,
          quantityMicro: direction === "LESS" ? -Number(micro) : micro,
          ...(cost === null ? {} : { unitCostMinor: toMinor(cost) }),
          reasonCode,
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        };
        void onSave({ ...body, idempotencyKey: keyFor(body) });
      }}
    >
      {place.branchField}
      {place.itemField}
      {place.storeField}
      <ReasonPick
        label="What should change?"
        reasons={[
          { value: "MORE", label: "Add stock" },
          { value: "LESS", label: "Take off" },
        ]}
        value={direction}
        onChange={setDirection}
      />
      <div className="grid grid-cols-2 gap-3">
        <Field label={unit ? `By how much (${unit})` : "By how much"}>
          <input
            inputMode="decimal"
            autoComplete="off"
            className={`${fieldClass} num`}
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </Field>
        <Field label={`Cost of one (${currency})`}>
          <input
            inputMode="decimal"
            autoComplete="off"
            placeholder="As now"
            className={`${fieldClass} num`}
            value={unitCost}
            onChange={(event) => setUnitCost(event.target.value)}
          />
        </Field>
      </div>
      <ReasonPick
        label="Why?"
        reasons={correctionReasons}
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
    </FormDialog>
  );
}
