import { useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Btn } from "@/components/app/ui";
import { reportError } from "@/lib/user-facing-error";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  evenSplitMinor,
  invoiceDisplayName,
  invoiceSplitAmounts,
  itemSplitPreviewMinor,
} from "@/lib/invoice-split";
import {
  formatMinor,
  majorFromMinor,
  minorDigits,
  parseMajorAmount,
  sumMinor,
} from "@/payments/money";
import { QUANTITY_SCALE, quantityCostMinor } from "@/inventory/quantity";
import type { TransactionLine } from "@/lib/transaction-engine";

const blank = () => ({ id: crypto.randomUUID(), label: "", amount: "" });
type Mode = "evenly" | "items" | "amounts";
export type InvoiceSplit = { label: string; amount: number; lineIds?: string[] };

export function InvoiceSplitDialog({
  invoiceId,
  total,
  currency,
  lines = [],
  close,
  confirm,
}: {
  invoiceId: string;
  total: number;
  currency: string;
  lines?: readonly TransactionLine[];
  close: () => void;
  confirm: (splits: InvoiceSplit[]) => Promise<void>;
}) {
  const [mode, setMode] = useState<Mode>("amounts");
  const [rows, setRows] = useState(() => [blank(), blank()]);
  // Which person (by row) takes each item, for a split by item.
  const [owners, setOwners] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState("");
  const totalMinor = parseMajorAmount(total, currency);
  const label = (index: number) => rows[index]?.label.trim() || `Person ${index + 1}`;

  const lineValues = lines.map((line) => {
    try {
      return quantityCostMinor(
        Math.round(line.quantity * QUANTITY_SCALE),
        parseMajorAmount(line.unitPrice, currency),
      );
    } catch {
      return 0;
    }
  });
  const ownerIndex = (lineId: string) => {
    const owner = rows.findIndex((row) => row.id === owners[lineId]);
    return owner >= 0 ? owner : null;
  };
  const itemShares = itemSplitPreviewMinor(
    totalMinor,
    lineValues,
    lines.map((line) => ownerIndex(line.id)),
    rows.length,
  );
  const unassigned = lines.filter((line) => ownerIndex(line.id) === null).length;
  const evenShares = evenSplitMinor(totalMinor, rows.length);

  let allocation: ReturnType<typeof invoiceSplitAmounts> | null = null;
  try {
    allocation = invoiceSplitAmounts(total, currency, rows);
  } catch {
    /* Incomplete draft. */
  }
  let enteredMinor: number | null = null;
  try {
    enteredMinor = sumMinor(
      rows.map((row) => {
        try {
          return Math.max(0, parseMajorAmount(row.amount, currency));
        } catch {
          return 0;
        }
      }),
    );
  } catch {
    /* Out-of-range draft amounts must not interrupt the invoice. */
  }
  const remainingMinor = totalMinor - (enteredMinor ?? 0);

  // What the confirm button would send, or the reason it can't yet.
  const plan = ((): { splits: InvoiceSplit[] } | { problem: string } => {
    if (mode === "evenly")
      return {
        splits: rows.map((_, index) => ({
          label: label(index),
          amount: majorFromMinor(evenShares[index]!, currency),
        })),
      };
    if (mode === "items") {
      if (!lines.length) return { problem: "This invoice has no items to share out." };
      if (unassigned) return { problem: "Give every item to someone." };
      const empty = rows.findIndex((row) => !lines.some((line) => owners[line.id] === row.id));
      if (empty >= 0) return { problem: `${label(empty)} has no items yet.` };
      return {
        splits: rows.map((row, index) => ({
          label: label(index),
          amount: majorFromMinor(itemShares[index]!, currency),
          lineIds: lines.filter((line) => owners[line.id] === row.id).map((line) => line.id),
        })),
      };
    }
    if (!allocation || allocation.remainingMinor !== 0)
      return { problem: "The amounts must add up to the invoice total exactly." };
    return { splits: allocation.splits };
  })();

  const update = (id: string, field: "amount" | "label", value: string) => {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, [field]: value } : row)));
    setError("");
  };
  const removeRow = (id: string) => {
    setRows((current) => current.filter((item) => item.id !== id));
    setOwners((current) =>
      Object.fromEntries(Object.entries(current).filter(([, owner]) => owner !== id)),
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting.current) close();
      }}
    >
      <DialogContent
        className="max-h-[90dvh] max-w-xl overflow-y-auto border-border bg-card"
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Split {invoiceDisplayName(invoiceId)}</DialogTitle>
          <DialogDescription>Invoice total: {formatMinor(totalMinor, currency)}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (submitting.current) return;
            if ("problem" in plan) {
              setError(plan.problem);
              return;
            }
            submitting.current = true;
            setBusy(true);
            setError("");
            try {
              await confirm(plan.splits);
              close();
            } catch (cause) {
              setError(
                reportError(
                  cause,
                  "The split wasn't saved. Your choices are still here; try again.",
                ),
              );
            } finally {
              submitting.current = false;
              setBusy(false);
            }
          }}
          className="space-y-4"
        >
          <fieldset disabled={busy} className="space-y-4">
            <div role="radiogroup" aria-label="How to split" className="flex flex-wrap gap-4">
              {(
                [
                  ["amounts", "By amount"],
                  ["evenly", "Split evenly"],
                  ["items", "By item"],
                ] as const
              ).map(([value, text]) => (
                <label key={value} className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="split-mode"
                    checked={mode === value}
                    disabled={value === "items" && !lines.length}
                    onChange={() => {
                      setMode(value);
                      setError("");
                    }}
                  />
                  {text}
                </label>
              ))}
            </div>
            <div role="radiogroup" aria-label="Split arrangement" className="flex flex-wrap gap-4">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="split-arrangement"
                  checked={rows.length === 2}
                  onChange={() => {
                    if (rows.slice(2).some((row) => row.label.trim() || row.amount.trim())) {
                      setError(
                        "Remove additional people before switching to two people. Your amounts were retained.",
                      );
                      return;
                    }
                    for (const row of rows.slice(2)) removeRow(row.id);
                    setError("");
                  }}
                />
                Two people
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="split-arrangement"
                  checked={rows.length > 2}
                  onChange={() => {
                    if (rows.length === 2) setRows((current) => [...current, blank()]);
                    setError("");
                  }}
                />
                Multiple people
              </label>
            </div>
            <div className="space-y-3">
              {rows.map((row, index) => (
                <div
                  key={row.id}
                  className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2.5rem] items-end gap-2"
                >
                  <label className="grid gap-1 text-sm">
                    Person {index + 1}
                    <input
                      aria-label={`Person ${index + 1} name`}
                      placeholder="Name (optional)"
                      maxLength={120}
                      value={row.label}
                      onChange={(event) => update(row.id, "label", event.target.value)}
                      className="h-10 min-w-0 rounded-md border border-border bg-background px-2"
                    />
                  </label>
                  {mode === "amounts" ? (
                    <label className="grid gap-1 text-sm">
                      Amount ({currency})
                      <input
                        aria-label={`Person ${index + 1} amount`}
                        required
                        type="text"
                        inputMode={minorDigits(currency) ? "decimal" : "numeric"}
                        autoComplete="off"
                        value={row.amount}
                        onChange={(event) => update(row.id, "amount", event.target.value)}
                        className="h-10 min-w-0 rounded-md border border-border bg-background px-2"
                      />
                    </label>
                  ) : (
                    <p className="num pb-2 text-sm font-semibold" aria-live="polite">
                      {formatMinor(
                        mode === "evenly" ? evenShares[index]! : itemShares[index]!,
                        currency,
                      )}
                    </p>
                  )}
                  <button
                    type="button"
                    title={`Remove person ${index + 1}`}
                    aria-label={`Remove person ${index + 1}`}
                    disabled={rows.length <= 2}
                    onClick={() => removeRow(row.id)}
                    className="grid h-10 w-10 place-items-center rounded-md border border-border disabled:opacity-40"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
            <Btn type="button" onClick={() => setRows((current) => [...current, blank()])}>
              <Plus className="h-4 w-4" />
              Add person
            </Btn>
            {mode === "items" && (
              <div className="space-y-2 border-t border-border pt-3">
                <p className="text-sm font-semibold">Who has each item?</p>
                {lines.map((line) => (
                  <label
                    key={line.id}
                    className="grid grid-cols-[minmax(0,1fr)_minmax(0,10rem)] items-center gap-2 text-sm"
                  >
                    <span className="truncate">
                      {line.quantity} × {line.name}
                    </span>
                    <select
                      aria-label={`Who has ${line.name}`}
                      value={owners[line.id] ?? ""}
                      onChange={(event) => {
                        setOwners((current) => ({ ...current, [line.id]: event.target.value }));
                        setError("");
                      }}
                      className="h-10 rounded-md border border-border bg-background px-2"
                    >
                      <option value="">Choose</option>
                      {rows.map((row, index) => (
                        <option key={row.id} value={row.id}>
                          {label(index)}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
            )}
          </fieldset>
          <div aria-live="polite" className="space-y-1 border-y border-border py-3 text-sm">
            {mode === "amounts" ? (
              <>
                <p>
                  Allocated:{" "}
                  {enteredMinor === null
                    ? "Amount exceeds supported range"
                    : formatMinor(enteredMinor, currency)}
                </p>
                <p className={remainingMinor === 0 ? "text-success" : "text-warning"}>
                  {remainingMinor < 0 ? "Over by" : "Remaining"}:{" "}
                  {formatMinor(Math.abs(remainingMinor), currency)}
                </p>
              </>
            ) : mode === "items" ? (
              <p className={unassigned ? "text-warning" : "text-success"}>
                {unassigned
                  ? `${unassigned} item${unassigned === 1 ? "" : "s"} still to give to someone`
                  : "Every item has someone. Tax and charges follow the items."}
              </p>
            ) : (
              <p className="text-success">Each person pays the same share of the full bill.</p>
            )}
            {mode !== "evenly" && "problem" in plan && <p role="alert">{plan.problem}</p>}
          </div>
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Btn type="button" disabled={busy} onClick={close}>
              Cancel
            </Btn>
            <Btn type="submit" variant="primary" disabled={busy || "problem" in plan}>
              {busy ? "Splitting..." : "Confirm split"}
            </Btn>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
