import { useState } from "react";
import { Btn } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { TransactionLine } from "@/lib/transaction-engine";

export function VoidOrderDialog({
  target,
  onClose,
  onVoid,
  itemsOnly = false,
}: {
  target: { id: string; label: string; lines: TransactionLine[] } | null;
  onClose: () => void;
  onVoid: (lineIds: string[] | undefined, reason: string) => Promise<unknown>;
  itemsOnly?: boolean;
}) {
  const [mode, setMode] = useState(itemsOnly ? "items" : "entire");
  const [selected, setSelected] = useState<string[]>(() =>
    itemsOnly ? (target?.lines.map((line) => line.id) ?? []) : [],
  );
  const [reasonChoice, setReasonChoice] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const finalReason = itemsOnly && reasonChoice !== "Other" ? reasonChoice : reason.trim();
  const confirm = async () => {
    if (busy || !finalReason || (mode === "items" && !selected.length)) return;
    setBusy(true);
    setError("");
    try {
      await onVoid(mode === "items" ? selected : undefined, finalReason);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Void failed. Please try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!target}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {itemsOnly ? "Remove sent items" : `Void ${target?.label} ${target?.id}`}
          </DialogTitle>
          <DialogDescription>
            {itemsOnly
              ? "These items were sent to production. Confirm the removal reason; the change will be audited."
              : `Choose items or the entire ${target?.label}. A reason is required and will be audited. Received payments require a refund. Food already consumed remains recorded in inventory.`}
          </DialogDescription>
        </DialogHeader>
        <fieldset disabled={busy} className="space-y-3">
          {!itemsOnly && (
            <>
                <label className="flex gap-2 text-sm">
                  <input
                    type="radio"
                    name="void-mode"
                    checked={mode === "entire"}
                    onChange={() => setMode("entire")}
                  />
                  Entire {target?.label}
                </label>
                <label className="flex gap-2 text-sm">
                  <input
                    type="radio"
                    name="void-mode"
                    checked={mode === "items"}
                    onChange={() => setMode("items")}
                  />
                  Selected items
                </label>
            </>
          )}
          {mode === "items" && (
            <div className="max-h-60 space-y-2 overflow-auto rounded-md border border-border p-3">
              {target?.lines
                .filter((line) => line.productionStatus !== "CANCELLED")
                .map((line) => (
                  <label key={line.id} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={selected.includes(line.id)}
                      onChange={(event) =>
                        setSelected((current) =>
                          event.target.checked
                            ? [...current, line.id]
                            : current.filter((id) => id !== line.id),
                        )
                      }
                    />
                    {line.quantity} × {line.name}
                  </label>
                ))}
            </div>
          )}
          {itemsOnly && (
            <fieldset className="grid gap-2">
              <legend className="mb-2 text-sm font-semibold">Reason</legend>
              {["Item unavailable", "Customer changed order", "Incorrect item entered", "Other"].map(
                (choice) => (
                  <label key={choice} className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="pos-void-reason"
                      checked={reasonChoice === choice}
                      onChange={() => setReasonChoice(choice)}
                    />
                    {choice}
                  </label>
                ),
              )}
            </fieldset>
          )}
          {(!itemsOnly || reasonChoice === "Other") && (
            <label className="block text-sm font-semibold">
              {itemsOnly ? "Explain the reason" : "Reason"}
              <textarea
                value={reason}
                maxLength={1000}
                onChange={(event) => setReason(event.target.value)}
                className="mt-1 min-h-20 w-full rounded-md border border-border bg-card p-2"
              />
            </label>
          )}
        </fieldset>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <DialogFooter>
          <Btn disabled={busy} onClick={onClose}>
            {itemsOnly ? "Keep item" : `Keep ${target?.label}`}
          </Btn>
          <Btn
            variant="danger"
            disabled={busy || !finalReason || (mode === "items" && !selected.length)}
            onClick={() => void confirm()}
          >
            {busy ? "Removing…" : itemsOnly ? "Confirm removal" : "Confirm void"}
          </Btn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
