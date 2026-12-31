import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState, type ReactNode } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordFacts, RecordLines, RecordList, RecordSearch } from "@/components/app/RecordList";
import { Btn, Panel, PanelHead, Status } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useInventoryOperations, type TransferRow } from "@/inventory/use-inventory-operations";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { formatDate, formatMoney, toMajor } from "@/lib/currency";
import { matchesSearch } from "@/lib/matches-search";
import { useReasonPrompt } from "@/components/app/ReasonDialog";

export const Route = createFileRoute("/transfers")({
  head: () => ({
    meta: [
      { title: "Stock Transfers - Seramet" },
      {
        name: "description",
        content: "Move stock from one store or branch to another.",
      },
    ],
  }),
  component: Transfers,
});

type TransferDetail = {
  transfer: Record<string, unknown>;
  lines: Array<{
    id: string;
    inventory_item_id: string;
    code: string;
    sku: string | null;
    name: string;
    unit_symbol: string | null;
    requested_quantity_minor: number;
    sent_quantity_minor: number;
    received_quantity_minor: number;
    shortage_quantity_minor: number;
    unit_cost_minor: number;
    damaged_quantity_micro: number;
    rejected_quantity_micro: number;
    missing_quantity_micro: number;
  }>;
  receipts: Array<Record<string, unknown>>;
};

const transferViews = [
  { key: "all", label: "All" },
  { key: "waiting", label: "Not sent" },
  { key: "coming", label: "On the way" },
  { key: "done", label: "Done" },
] as const;
type TransferView = (typeof transferViews)[number]["key"];

function Transfers() {
  const { branchLabel } = useAppContext();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const operations = useInventoryOperations(authoritative);
  const [showForm, setShowForm] = useState(false);
  const [selected, setSelected] = useState<TransferRow | null>(null);
  const [detail, setDetail] = useState<TransferDetail | null>(null);
  const [showReceipt, setShowReceipt] = useState(false);
  const [notice, setNotice] = useState("");
  const [askReason, reasonDialog] = useReasonPrompt();

  const rows = useMemo(() => {
    const unique = new Map<string, TransferRow>();
    for (const branch of operations.data) {
      for (const row of branch.transfers) unique.set(row.id, row);
    }
    return [...unique.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }, [operations.data]);

  const toSend = rows.filter((row) => row.status === "APPROVED").length;
  const inTransit = rows.filter((row) => row.status === "IN_TRANSIT").length;
  const awaitingApproval = rows.filter((row) => row.status === "REQUESTED").length;
  const [search, setSearch] = useState("");
  const [view, setView] = useState<TransferView>("all");
  const [receiptError, setReceiptError] = useState("");
  const visible = rows.filter(
    (row) =>
      (view === "all" ||
        (view === "coming" && row.status === "IN_TRANSIT") ||
        (view === "waiting" && ["REQUESTED", "APPROVED"].includes(row.status)) ||
        (view === "done" && !["REQUESTED", "APPROVED", "IN_TRANSIT"].includes(row.status))) &&
      matchesSearch(search, [
        row.transfer_number,
        row.source_warehouse_name,
        row.source_branch_name,
        row.destination_warehouse_name,
        row.destination_branch_name,
      ]),
  );
  // The latest copy: the shipment only exists once the stock is sent.
  const current = rows.find((row) => row.id === selected?.id) ?? selected;
  // A slow answer for one transfer never shows under another.
  const shownDetail =
    detail && selected && String(detail.transfer["id"]) === selected.id ? detail : null;

  const loadDetail = async (row: TransferRow) => {
    setSelected(row);
    setShowReceipt(false);
    setReceiptError("");
    try {
      const response = await fetch(
        `/api/seramet/inventory/transfers/${encodeURIComponent(row.id)}`,
        { headers: operations.control.headers },
      );
      const body = (await response.json().catch(() => ({}))) as {
        detail?: TransferDetail;
        message?: string;
        error?: string;
      };
      if (!response.ok || !body.detail) {
        throw new Error(body.message ?? body.error ?? "Couldn't load this transfer. Try again.");
      }
      setDetail(body.detail);
    } catch (error) {
      setDetail(null);
      setNotice(error instanceof Error ? error.message : "Couldn't load this transfer. Try again.");
    }
  };

  const lifecycle = async (row: TransferRow, action: "approve" | "cancel" | "dispatch") => {
    try {
      if (action === "dispatch") {
        await operations.command(
          `/api/seramet/inventory/transfers/${encodeURIComponent(row.id)}/dispatch`,
          { idempotencyKey: crypto.randomUUID() },
        );
        setNotice("Sent. The stock has left the first store.");
      } else {
        const reason = await askReason({
          title: action === "approve" ? "Approve transfer" : "Cancel transfer",
          defaultValue: action === "approve" ? "Transfer verified" : "",
          confirmLabel: action === "approve" ? "Approve" : "Cancel transfer",
          destructive: action !== "approve",
        });
        if (!reason) return;
        await operations.command(
          `/api/seramet/inventory/transfers/${encodeURIComponent(row.id)}/${action}`,
          { reason: reason.trim() },
        );
        setNotice(action === "approve" ? "Transfer approved." : "Transfer cancelled.");
      }
      const refreshed = operations.data
        .flatMap((branch) => branch.transfers)
        .find((candidate) => candidate.id === row.id);
      if (refreshed) await loadDetail(refreshed);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "That didn't work. Try again.");
    }
  };

  return (
    <AppShell
      title="Stock transfers"
      subtitle={branchLabel}
      actions={
        <Btn
          variant="primary"
          disabled={!authoritative || operations.control.status !== "ready"}
          onClick={() => setShowForm((value) => !value)}
        >
          {showForm ? "Close form" : "New transfer"}
        </Btn>
      }
    >
      {(notice || operations.error || operations.control.error) && (
        <Notice>{notice || operations.error || operations.control.error}</Notice>
      )}

      {showForm && (
        <TransferRequestForm
          branches={operations.control.data}
          busy={operations.status === "loading"}
          onCancel={() => setShowForm(false)}
          onSubmit={async (body) => {
            try {
              await operations.command("/api/seramet/inventory/transfers/request", body);
              setNotice("Transfer requested. No stock has moved yet.");
              setShowForm(false);
            } catch (error) {
              setNotice(error instanceof Error ? error.message : "That wasn't saved. Try again.");
            }
          }}
        />
      )}

      <div className="grid gap-3">
        <TotalsStrip
          items={[
            { label: "To approve", value: awaitingApproval, warn: awaitingApproval > 0 },
            { label: "To send", value: toSend, warn: toSend > 0 },
            { label: "On the way", value: inTransit, warn: inTransit > 0 },
          ]}
        />
        <RecordSearch
          label="transfers"
          placeholder="Transfer, store or branch"
          value={search}
          onChange={setSearch}
        />
        <ViewChips
          label="Which transfers"
          views={transferViews}
          value={view}
          onChange={(next) => {
            setView(next);
            setSelected(null);
          }}
        />
        <RecordList
          label="Transfers"
          one="transfer"
          rows={visible}
          name={(row) => row.transfer_number}
          openId={selected?.id ?? ""}
          onOpen={(id) => {
            setNotice("");
            const row = rows.find((candidate) => candidate.id === id);
            if (row) void loadDetail(row);
            else setSelected(null);
          }}
          columns={[
            {
              label: "From",
              cell: (row) => (
                <>
                  <div className="font-medium">{row.source_warehouse_name}</div>
                  <div className="text-[12px] text-muted-foreground">{row.source_branch_name}</div>
                </>
              ),
            },
            {
              label: "To",
              cell: (row) => (
                <>
                  <div className="font-medium">{row.destination_warehouse_name}</div>
                  <div className="text-[12px] text-muted-foreground">
                    {row.destination_branch_name}
                  </div>
                </>
              ),
            },
            {
              label: "Asked",
              cell: (row) => formatDate(row.created_at),
              className: "text-muted-foreground",
            },
            { label: "Status", cell: (row) => <Status>{row.status}</Status> },
            {
              label: "Value",
              cell: (row) => sentValue(row),
              right: true,
            },
          ]}
          phone={(row) => ({
            title: `${row.source_warehouse_name} → ${row.destination_warehouse_name}`,
            sub: `${row.transfer_number} · ${formatDate(row.created_at)} · ${itemCount(row)}`,
            amount: sentValue(row),
            status: <Status>{row.status}</Status>,
          })}
          heading={(row) => ({
            title: `${row.source_warehouse_name} → ${row.destination_warehouse_name}`,
            description: `${row.transfer_number} · ${formatDate(row.created_at)}`,
          })}
          actions={(row) => (
            <TransferActions
              row={row}
              ready={shownDetail !== null}
              onAction={(action) => void lifecycle(row, action)}
              onReceive={() => setShowReceipt(true)}
            />
          )}
          details={(row) => (
            <div className="space-y-3 text-[13px]">
              <Status>{row.status}</Status>
              {shownDetail ? (
                <>
                  <RecordLines
                    lines={shownDetail.lines.map((line) => {
                      const lost =
                        Number(line.damaged_quantity_micro ?? 0) +
                        Number(line.rejected_quantity_micro ?? 0) +
                        Number(line.missing_quantity_micro ?? 0);
                      return {
                        id: line.id,
                        name: line.name,
                        quantity:
                          `${qty(line.requested_quantity_minor)} ${line.unit_symbol ?? ""}`.trim(),
                        note:
                          [
                            Number(line.sent_quantity_minor) > 0
                              ? `${qty(line.sent_quantity_minor)} sent`
                              : "",
                            Number(line.received_quantity_minor) > 0
                              ? `${qty(line.received_quantity_minor)} received`
                              : "",
                            lost > 0 ? `${qty(lost)} damaged, rejected or missing` : "",
                          ]
                            .filter(Boolean)
                            .join(" · ") || undefined,
                      };
                    })}
                  />
                  <RecordFacts
                    facts={[
                      ["From", row.source_branch_name],
                      ["To", row.destination_branch_name],
                    ]}
                  />
                </>
              ) : (
                <p className="text-muted-foreground">Loading the items…</p>
              )}
            </div>
          )}
          emptyText={rows.length ? "No transfers match this view." : "No stock transfers yet."}
          notice={notice}
          sheetHidden={showReceipt}
        />
      </div>
      <Dialog
        open={showReceipt && Boolean(current?.shipment_id && shownDetail)}
        onOpenChange={setShowReceipt}
      >
        <DialogContent className="max-h-[90dvh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Receive {current?.transfer_number}</DialogTitle>
            <DialogDescription>
              Enter what arrived, and anything damaged or missing.
            </DialogDescription>
          </DialogHeader>
          {current?.shipment_id && shownDetail && (
            <ReceiptForm
              lines={shownDetail.lines}
              busy={operations.status === "loading"}
              onSubmit={async (body) => {
                try {
                  await operations.command(
                    `/api/seramet/inventory/transfer-shipments/${encodeURIComponent(current.shipment_id!)}/receive`,
                    body,
                  );
                  await loadDetail(current);
                  setNotice("Received. The stock is now in the other store.");
                } catch (error) {
                  setReceiptError(
                    error instanceof Error ? error.message : "That wasn't saved. Try again.",
                  );
                }
              }}
            />
          )}
          {receiptError && (
            <p role="alert" className="text-[13px] text-danger">
              {receiptError}
            </p>
          )}
        </DialogContent>
      </Dialog>
      {reasonDialog}
    </AppShell>
  );
}

function TransferActions({
  row,
  ready,
  onAction,
  onReceive,
}: {
  row: TransferRow;
  /** The items are loaded, so a delivery can be checked against them. */
  ready: boolean;
  onAction: (action: "approve" | "cancel" | "dispatch") => void;
  onReceive: () => void;
}) {
  if (row.status === "IN_TRANSIT")
    return (
      <Btn variant="primary" disabled={!ready || !row.shipment_id} onClick={onReceive}>
        Receive
      </Btn>
    );
  if (!["REQUESTED", "APPROVED"].includes(row.status)) return null;
  return (
    <div className="grid gap-2">
      {row.status === "REQUESTED" ? (
        <Btn variant="primary" onClick={() => onAction("approve")}>
          Approve
        </Btn>
      ) : (
        <Btn variant="primary" onClick={() => onAction("dispatch")}>
          Send
        </Btn>
      )}
      <Btn variant="danger" onClick={() => onAction("cancel")}>
        Cancel transfer
      </Btn>
    </div>
  );
}

/** Known only once the stock is sent. */
const sentValue = (row: TransferRow) =>
  Number(row.sent_value_minor ?? 0) > 0 ? formatMoney(toMajor(Number(row.sent_value_minor))) : "—";

const itemCount = (row: TransferRow) => {
  const count = Number(row.line_count ?? 0);
  return `${count} ${count === 1 ? "item" : "items"}`;
};

function TransferRequestForm({
  branches,
  busy,
  onCancel,
  onSubmit,
}: {
  branches: ReturnType<typeof useInventoryOperations>["control"]["data"];
  busy: boolean;
  onCancel: () => void;
  onSubmit: (body: Record<string, unknown>) => Promise<void>;
}) {
  const [sourceBranchId, setSourceBranchId] = useState(branches[0]?.branchId ?? "");
  const sourceBranch = branches.find((row) => row.branchId === sourceBranchId) ?? branches[0];
  const [sourceWarehouseId, setSourceWarehouseId] = useState(sourceBranch?.warehouses[0]?.id ?? "");
  const initialDestination = branches[1]?.branchId ?? branches[0]?.branchId ?? "";
  const [destinationBranchId, setDestinationBranchId] = useState(initialDestination);
  const destinationBranch =
    branches.find((row) => row.branchId === destinationBranchId) ?? branches[0];
  const [destinationWarehouseId, setDestinationWarehouseId] = useState(
    destinationBranch?.warehouses[0]?.id ?? "",
  );
  const [lines, setLines] = useState<Array<{ inventoryItemId: string; quantity: string }>>([
    { inventoryItemId: sourceBranch?.items[0]?.id ?? "", quantity: "" },
  ]);

  const setSourceBranch = (next: string) => {
    setSourceBranchId(next);
    const selected = branches.find((row) => row.branchId === next);
    setSourceWarehouseId(selected?.warehouses[0]?.id ?? "");
    setLines([{ inventoryItemId: selected?.items[0]?.id ?? "", quantity: "" }]);
  };
  const setDestinationBranch = (next: string) => {
    setDestinationBranchId(next);
    const selected = branches.find((row) => row.branchId === next);
    setDestinationWarehouseId(selected?.warehouses[0]?.id ?? "");
  };
  const valid =
    Boolean(sourceBranchId && sourceWarehouseId && destinationBranchId && destinationWarehouseId) &&
    (sourceBranchId !== destinationBranchId || sourceWarehouseId !== destinationWarehouseId) &&
    lines.length > 0 &&
    lines.every((line) => line.inventoryItemId && Number(line.quantity) > 0) &&
    new Set(lines.map((line) => line.inventoryItemId)).size === lines.length;

  return (
    <Panel className="mb-4">
      <PanelHead title="Request stock transfer" sub="Stock moves only when the transfer is sent." />
      <div className="grid gap-3 p-4 md:grid-cols-4">
        <Field label="Source branch">
          <select
            value={sourceBranchId}
            onChange={(event) => setSourceBranch(event.target.value)}
            className={inputClass}
          >
            {branches.map((row) => (
              <option key={row.branchId} value={row.branchId}>
                {row.branchId}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Source warehouse">
          <select
            value={sourceWarehouseId}
            onChange={(event) => setSourceWarehouseId(event.target.value)}
            className={inputClass}
          >
            {(sourceBranch?.warehouses ?? []).map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Destination branch">
          <select
            value={destinationBranchId}
            onChange={(event) => setDestinationBranch(event.target.value)}
            className={inputClass}
          >
            {branches.map((row) => (
              <option key={row.branchId} value={row.branchId}>
                {row.branchId}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Destination warehouse">
          <select
            value={destinationWarehouseId}
            onChange={(event) => setDestinationWarehouseId(event.target.value)}
            className={inputClass}
          >
            {(destinationBranch?.warehouses ?? []).map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div className="border-t border-border px-4 py-3">
        <div className="mb-2 flex items-center justify-between">
          <div className="text-[12px] font-semibold">Transfer items</div>
          <Btn
            onClick={() =>
              setLines((current) => [
                ...current,
                { inventoryItemId: sourceBranch?.items[0]?.id ?? "", quantity: "" },
              ])
            }
          >
            Add item
          </Btn>
        </div>
        <div className="grid gap-2">
          {lines.map((line, index) => (
            <div key={index} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_160px_auto]">
              <select
                value={line.inventoryItemId}
                onChange={(event) =>
                  setLines((current) =>
                    current.map((value, rowIndex) =>
                      rowIndex === index
                        ? { ...value, inventoryItemId: event.target.value }
                        : value,
                    ),
                  )
                }
                className={inputClass}
              >
                {(sourceBranch?.items ?? []).map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} · {qty(item.quantity_available_minor)}{" "}
                    {item.base_unit_symbol ?? "unit"} available
                  </option>
                ))}
              </select>
              <input
                type="number"
                min="0.001"
                step="0.001"
                value={line.quantity}
                onChange={(event) =>
                  setLines((current) =>
                    current.map((value, rowIndex) =>
                      rowIndex === index ? { ...value, quantity: event.target.value } : value,
                    ),
                  )
                }
                className={inputClass}
                placeholder="Quantity"
              />
              <Btn
                disabled={lines.length === 1}
                onClick={() =>
                  setLines((current) => current.filter((_, rowIndex) => rowIndex !== index))
                }
              >
                Remove
              </Btn>
            </div>
          ))}
        </div>
      </div>
      <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
        <Btn onClick={onCancel}>Cancel</Btn>
        <Btn
          variant="primary"
          disabled={!valid || busy}
          onClick={() =>
            void onSubmit({
              sourceBranchId,
              sourceWarehouseId,
              destinationBranchId,
              destinationWarehouseId,
              idempotencyKey: crypto.randomUUID(),
              lines: lines.map((line) => ({
                inventoryItemId: line.inventoryItemId,
                quantityMicro: Math.round(Number(line.quantity) * 1_000_000),
              })),
            })
          }
        >
          Create transfer request
        </Btn>
      </div>
    </Panel>
  );
}

function ReceiptForm({
  lines,
  busy,
  onSubmit,
}: {
  lines: TransferDetail["lines"];
  busy: boolean;
  onSubmit: (body: Record<string, unknown>) => Promise<void>;
}) {
  const initial = useMemo(
    () =>
      lines.map((line) => {
        const exception =
          Number(line.damaged_quantity_micro ?? 0) +
          Number(line.rejected_quantity_micro ?? 0) +
          Number(line.missing_quantity_micro ?? 0);
        const outstanding = Math.max(
          0,
          Number(line.sent_quantity_minor ?? 0) -
            Number(line.received_quantity_minor ?? 0) -
            exception,
        );
        return {
          transferLineId: line.id,
          name: line.name,
          unit: line.unit_symbol ?? "unit",
          outstanding,
          received: String(outstanding / 1_000_000),
          damaged: "0",
          rejected: "0",
          missing: "0",
        };
      }),
    [lines],
  );
  const [receiptReference, setReceiptReference] = useState(
    `RCV-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`,
  );
  const [values, setValues] = useState(initial);
  const [final, setFinal] = useState(true);

  const update = (
    index: number,
    key: "received" | "damaged" | "rejected" | "missing",
    value: string,
  ) =>
    setValues((current) =>
      current.map((row, rowIndex) => (rowIndex === index ? { ...row, [key]: value } : row)),
    );

  const valid =
    receiptReference.trim().length > 0 &&
    values.length > 0 &&
    values.every((row) => {
      const accounted =
        micro(row.received) + micro(row.damaged) + micro(row.rejected) + micro(row.missing);
      return accounted > 0 && accounted <= row.outstanding;
    });

  return (
    <div>
      <Field label="Receipt reference">
        <input
          className={inputClass}
          value={receiptReference}
          onChange={(event) => setReceiptReference(event.target.value)}
        />
      </Field>
      <div className="mt-3 grid gap-3">
        {values.map((row, index) => (
          <div key={row.transferLineId} className="rounded-lg border border-border p-3">
            <div className="mb-2 flex items-center justify-between text-[11px]">
              <span className="font-semibold">{row.name}</span>
              <span className="text-muted-foreground">
                {qty(row.outstanding)} {row.unit} still to come
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <MiniField
                label="Received"
                value={row.received}
                onChange={(value) => update(index, "received", value)}
              />
              <MiniField
                label="Damaged"
                value={row.damaged}
                onChange={(value) => update(index, "damaged", value)}
              />
              <MiniField
                label="Rejected"
                value={row.rejected}
                onChange={(value) => update(index, "rejected", value)}
              />
              <MiniField
                label="Missing"
                value={row.missing}
                onChange={(value) => update(index, "missing", value)}
              />
            </div>
          </div>
        ))}
      </div>
      <label className="mt-3 flex items-center gap-2 text-[11px] text-muted-foreground">
        <input
          type="checkbox"
          checked={final}
          onChange={(event) => setFinal(event.target.checked)}
        />
        Everything is accounted for; nothing else is coming
      </label>
      <div className="mt-3 flex justify-end">
        <Btn
          variant="primary"
          disabled={!valid || busy}
          onClick={() =>
            void onSubmit({
              receiptReference: receiptReference.trim(),
              idempotencyKey: crypto.randomUUID(),
              final,
              lines: values.map((row) => ({
                transferLineId: row.transferLineId,
                receivedQuantityMicro: micro(row.received),
                damagedQuantityMicro: micro(row.damaged),
                rejectedQuantityMicro: micro(row.rejected),
                missingQuantityMicro: micro(row.missing),
              })),
            })
          }
        >
          Save delivery
        </Btn>
      </div>
    </div>
  );
}

function MiniField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="grid gap-1 text-[10px] text-muted-foreground">
      {label}
      <input
        type="number"
        min="0"
        step="0.001"
        className={inputClass}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1 text-[11px] font-semibold text-muted-foreground">
      {label}
      {children}
    </label>
  );
}
function Notice({ children }: { children: ReactNode }) {
  return (
    <div className="mb-4 rounded-lg border border-border bg-secondary/40 px-3 py-2 text-[12px] text-muted-foreground">
      {children}
    </div>
  );
}
function qty(value: number) {
  return (Number(value ?? 0) / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 3 });
}
function micro(value: string) {
  return Math.round(Math.max(0, Number(value || 0)) * 1_000_000);
}
const inputClass =
  "h-9 w-full rounded-md border border-border bg-background px-3 text-[12px] text-foreground outline-none focus:border-primary";
