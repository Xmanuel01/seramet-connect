import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordFacts, RecordLines, RecordList, RecordSearch } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Plus, Trash2 } from "lucide-react";
import { useQuietRefresh } from "@/hooks/use-quiet-refresh";
import {
  BranchField,
  Field,
  FormDialog,
  PageNote,
  fieldClass,
  openStores,
  useAction,
  useRequestKey,
} from "@/inventory/inventory-ui";
import { amount, typedAmount } from "@/inventory/inventory-words";
import { useInventoryOperations, type TransferRow } from "@/inventory/use-inventory-operations";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { formatDate, formatMoney, toMajor } from "@/lib/currency";
import { permissions } from "@/platform/permissions";
import { cn } from "@/lib/utils";
import { matchesSearch } from "@/lib/matches-search";
import { useReasonPrompt } from "@/components/app/ReasonDialog";

export const Route = createFileRoute("/transfers")({
  validateSearch: (search: Record<string, unknown>): { item?: string } =>
    typeof search.item === "string" && search.item ? { item: search.item } : {},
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
  const { hasPermission } = useAppContext();
  const navigate = useNavigate({ from: "/transfers" });
  const { item: startItemId = "" } = Route.useSearch();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const operations = useInventoryOperations(authoritative);
  useQuietRefresh(operations.refresh, authoritative);
  const asking = useAction();
  const [pressed, setPressed] = useState(false);
  const showForm = pressed || Boolean(startItemId);
  const closeForm = () => {
    setPressed(false);
    if (startItemId) void navigate({ search: {}, replace: true });
  };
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
    <AppShell title="Transfers">
      <div className="grid gap-3">
        <TotalsStrip
          items={[
            { label: "To approve", value: awaitingApproval, warn: awaitingApproval > 0 },
            { label: "To send", value: toSend, warn: toSend > 0 },
            { label: "On the way", value: inTransit, warn: inTransit > 0 },
          ]}
        />
        {hasPermission(permissions.inventoryTransfer) && (
          <Btn
            variant="primary"
            className="sm:justify-self-start"
            disabled={!authoritative || operations.control.status !== "ready"}
            onClick={() => {
              setNotice("");
              asking.clear();
              setPressed(true);
            }}
          >
            New transfer
          </Btn>
        )}
        <PageNote>{notice || operations.error || operations.control.error}</PageNote>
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
          sheetHidden={showReceipt || showForm}
        />
      </div>
      {showForm && operations.control.data.length > 0 && (
        <TransferRequestForm
          branches={operations.control.data}
          startItemId={startItemId}
          busy={asking.busy}
          problem={asking.problem}
          onClose={closeForm}
          onSubmit={async (body) => {
            const asked = await asking.run(
              () => operations.command("/api/seramet/inventory/transfers/request", body),
              "",
            );
            if (!asked) return;
            setNotice("Asked. Nothing has moved yet.");
            closeForm();
          }}
        />
      )}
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
  startItemId,
  busy,
  problem,
  onClose,
  onSubmit,
}: {
  branches: ReturnType<typeof useInventoryOperations>["control"]["data"];
  /** Already on the list, for "Move stock" on the item's page. */
  startItemId: string;
  busy: boolean;
  problem: string;
  onClose: () => void;
  onSubmit: (body: object) => Promise<void>;
}) {
  const keyFor = useRequestKey();
  const branchIds = branches.map((row) => row.branchId);
  const dataOf = (branchId: string) => branches.find((row) => row.branchId === branchId);
  const storesOf = (branchId: string) => openStores(dataOf(branchId)?.warehouses);
  const start =
    branches.find((row) => row.items.some((item) => item.id === startItemId)) ?? branches[0];
  const [fromBranch, setFromBranch] = useState(start?.branchId ?? "");
  // The item's own store, or else the main one.
  const usual = start?.items.find((item) => item.id === startItemId)?.default_warehouse_id;
  const [fromStore, setFromStore] = useState(() => {
    const stores = storesOf(fromBranch);
    const first =
      stores.find((store) => store.id === usual) ??
      stores.find((store) => store.location_type === "MAIN") ??
      stores[0];
    return first?.id ?? "";
  });
  const [toBranch, setToBranch] = useState(
    storesOf(fromBranch).length > 1
      ? fromBranch
      : (branchIds.find((id) => id !== fromBranch) ?? fromBranch),
  );
  const [toStore, setToStore] = useState(
    storesOf(toBranch).find((store) => store.id !== fromStore)?.id ?? "",
  );
  const items = dataOf(fromBranch)?.items ?? [];
  const [lines, setLines] = useState([
    {
      key: crypto.randomUUID(),
      itemId: items.some((item) => item.id === startItemId) ? startItemId : "",
      quantity: "",
    },
  ]);
  const change = (key: string, next: { itemId?: string; quantity?: string }) =>
    setLines((current) => current.map((row) => (row.key === key ? { ...row, ...next } : row)));
  const duplicate = new Set(lines.map((line) => line.itemId)).size !== lines.length;
  const storeSelect = (
    label: string,
    branchId: string,
    value: string,
    onChange: (id: string) => void,
  ) => (
    <Field label={label}>
      <select
        className={fieldClass}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">Choose</option>
        {storesOf(branchId).map((store) => (
          <option key={store.id} value={store.id}>
            {store.name}
          </option>
        ))}
      </select>
    </Field>
  );

  return (
    <FormDialog
      title="New transfer"
      submit="Ask for transfer"
      busy={busy}
      problem={
        problem ||
        (fromStore && fromStore === toStore
          ? "Choose two different stores."
          : duplicate && lines.every((line) => line.itemId)
            ? "Each item can be listed once."
            : "")
      }
      ready={
        Boolean(fromStore && toStore) &&
        fromStore !== toStore &&
        !duplicate &&
        lines.every((line) => line.itemId && typedAmount(line.quantity))
      }
      onClose={onClose}
      onSubmit={() => {
        const body = {
          sourceBranchId: fromBranch,
          sourceWarehouseId: fromStore,
          destinationBranchId: toBranch,
          destinationWarehouseId: toStore,
          lines: lines.map((line) => ({
            inventoryItemId: line.itemId,
            quantityMicro: typedAmount(line.quantity),
          })),
        };
        void onSubmit({ ...body, idempotencyKey: keyFor(body) });
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <div className="grid content-start gap-3">
          <BranchField
            label="From branch"
            branchIds={branchIds}
            value={fromBranch}
            onChange={(next) => {
              setFromBranch(next);
              setFromStore(storesOf(next)[0]?.id ?? "");
              setLines([{ key: crypto.randomUUID(), itemId: "", quantity: "" }]);
            }}
          />
          {storeSelect("From", fromBranch, fromStore, setFromStore)}
        </div>
        <div className="grid content-start gap-3">
          <BranchField
            label="To branch"
            branchIds={branchIds}
            value={toBranch}
            onChange={(next) => {
              setToBranch(next);
              setToStore(storesOf(next).find((store) => store.id !== fromStore)?.id ?? "");
            }}
          />
          {storeSelect("To", toBranch, toStore, setToStore)}
        </div>
      </div>
      <div role="group" aria-label="Items" className="grid gap-2">
        <span className="text-[12px] font-semibold">Items</span>
        {lines.map((line, index) => (
          <div key={line.key} className="flex items-center gap-2">
            <select
              aria-label={`Item ${index + 1}`}
              className={fieldClass}
              value={line.itemId}
              onChange={(event) => change(line.key, { itemId: event.target.value })}
            >
              <option value="">Choose</option>
              {items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {amount(item.quantity_available_minor, item.base_unit_symbol)} in
                  stock
                </option>
              ))}
            </select>
            <input
              aria-label={`Amount ${index + 1}`}
              inputMode="decimal"
              autoComplete="off"
              placeholder={items.find((item) => item.id === line.itemId)?.base_unit_symbol ?? ""}
              className={cn(fieldClass, "num w-24 shrink-0")}
              value={line.quantity}
              onChange={(event) => change(line.key, { quantity: event.target.value })}
            />
            {lines.length > 1 && (
              <button
                type="button"
                aria-label={`Remove item ${index + 1}`}
                className="grid h-11 w-8 shrink-0 place-items-center text-muted-foreground hover:text-danger sm:h-10"
                onClick={() => setLines((rows) => rows.filter((row) => row.key !== line.key))}
              >
                <Trash2 className="h-4 w-4" aria-hidden />
              </button>
            )}
          </div>
        ))}
        <Btn
          className="justify-self-start"
          onClick={() =>
            setLines((rows) => [...rows, { key: crypto.randomUUID(), itemId: "", quantity: "" }])
          }
        >
          <Plus className="h-4 w-4" aria-hidden /> Add item
        </Btn>
      </div>
    </FormDialog>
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
          className={fieldClass}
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
        className={fieldClass}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}
function qty(value: number) {
  return (Number(value ?? 0) / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 3 });
}
function micro(value: string) {
  return Math.round(Math.max(0, Number(value || 0)) * 1_000_000);
}
