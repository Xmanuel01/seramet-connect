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
}: {
  target: { id: string; label: string; lines: TransactionLine[] } | null;
  onClose: () => void;
  onVoid: (lineIds: string[] | undefined, reason: string) => Promise<unknown>;
}) {
  const [mode, setMode] = useState("entire");
  const [selected, setSelected] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const confirm = async () => {
    if (busy || !reason.trim() || (mode === "items" && !selected.length)) return;
    setBusy(true);
    setError("");
    try {
      await onVoid(mode === "items" ? selected : undefined, reason.trim());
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
            Void {target?.label} {target?.id}
          </DialogTitle>
          <DialogDescription>
            Choose items or the entire {target?.label}. A reason is required and will be audited.
            Received payments require a refund. Food already consumed remains recorded in inventory.
          </DialogDescription>
        </DialogHeader>
        <fieldset disabled={busy} className="space-y-3">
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
          <label className="block text-sm font-semibold">
            Reason
            <textarea
              value={reason}
              maxLength={1000}
              onChange={(event) => setReason(event.target.value)}
              className="mt-1 min-h-20 w-full rounded-md border border-border bg-card p-2"
            />
          </label>
        </fieldset>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <DialogFooter>
          <Btn disabled={busy} onClick={onClose}>
            Keep {target?.label}
          </Btn>
          <Btn
            variant="danger"
            disabled={busy || !reason.trim() || (mode === "items" && !selected.length)}
            onClick={() => void confirm()}
          >
            {busy ? "Voiding…" : "Confirm void"}
          </Btn>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
