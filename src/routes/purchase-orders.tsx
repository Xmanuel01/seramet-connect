import { createFileRoute } from "@tanstack/react-router";
import { InventoryActionLink } from "@/inventory/inventory-action-link";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ClipboardCheck, Download, PackageCheck, Plus, RefreshCw, Trash2 } from "lucide-react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordFacts, RecordLines, RecordList, RecordSearch } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatDate, formatNumber, formatMoney, toMajor, toMinor } from "@/lib/currency";
import { useAppContext } from "@/lib/app-context";
import { matchesSearch } from "@/lib/matches-search";
import { majorFromMinor } from "@/payments/money";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import {
  type ProcurementOrderRow,
  type ProcurementRequisitionRow,
  useInventoryControlCentre,
} from "@/inventory/use-inventory-control-centre";

export const Route = createFileRoute("/purchase-orders")({
  head: () => ({
    meta: [
      { title: "Purchase Orders - Seramet" },
      {
        name: "description",
        content:
          "Authoritative purchase order approvals, supplier commitments and receiving progress.",
      },
    ],
  }),
  component: PurchaseOrders,
});

const orderViews = [
  { key: "all", label: "All" },
  { key: "approve", label: "To approve" },
  { key: "coming", label: "On the way" },
  { key: "done", label: "Done" },
] as const;
type OrderView = (typeof orderViews)[number]["key"];

function PurchaseOrders() {
  const { branchId, branchLabel, currency } = useAppContext();
  const { persistenceMode, backendStatus } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const control = useInventoryControlCentre(authoritative);
  const data = control.data.find((row) => row.branchId === branchId);
  const rows = useMemo(() => data?.procurement.purchaseOrders ?? [], [data]);

  const [selectedId, setSelectedId] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [action, setAction] = useState<"approve" | "cancel" | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (selectedId && !rows.some((row) => row.id === selectedId)) setSelectedId("");
  }, [rows, selectedId]);

  const selected = rows.find((row) => row.id === selectedId);
  const [search, setSearch] = useState("");
  const [view, setView] = useState<OrderView>("all");
  const visible = rows.filter(
    (row) =>
      (view === "all" ||
        (view === "approve" && row.status === "SUBMITTED") ||
        (view === "coming" && ["APPROVED", "PARTIALLY_RECEIVED"].includes(row.status)) ||
        (view === "done" && ["RECEIVED", "CANCELLED"].includes(row.status))) &&
      matchesSearch(search, [
        row.purchase_order_number,
        row.supplier_name,
        ...row.lines.map((line) => line.item_name),
      ]),
  );
  const money = (row: ProcurementOrderRow, minor: number) =>
    formatMoney(toMajor(Number(minor), row.currency), row.currency);
  const openRows = rows.filter((row) => !["RECEIVED", "CANCELLED"].includes(row.status));
  const submitted = rows.filter((row) => row.status === "SUBMITTED").length;
  const expected = rows.filter((row) =>
    ["APPROVED", "PARTIALLY_RECEIVED"].includes(row.status),
  ).length;
  const commitmentCurrencies = Array.from(new Set(openRows.map((row) => row.currency)));
  const commitmentValue =
    commitmentCurrencies.length > 1
      ? "Multiple currencies"
      : formatMoney(
          majorFromMinor(
            openRows.reduce((sum, row) => sum + Number(row.total_minor), 0),
            commitmentCurrencies[0] ?? currency,
          ),
          commitmentCurrencies[0] ?? currency,
        );

  const run = async (operation: () => Promise<unknown>, success: string) => {
    setBusy(true);
    setNotice("");
    try {
      await operation();
      setNotice(success);
      return true;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "That didn't work. Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const exportCsv = () => {
    const header = [
      "Purchase Order",
      "Supplier",
      "Status",
      "Requisition",
      "Created",
      "Expected",
      "Currency",
      "Total",
      "Received %",
    ];
    const lines = rows.map((row) => [
      row.purchase_order_number,
      row.supplier_name,
      row.status,
      requisitionNumber(data, row.requisition_id),
      row.created_at,
      row.expected_at ?? "",
      row.currency,
      toMajor(Number(row.total_minor)).toFixed(2),
      receivedPercent(row).toFixed(1),
    ]);
    const csv = [header, ...lines].map((line) => line.map(csvCell).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `seramet-purchase-orders-${branchId}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const message = !authoritative
    ? "Can't reach Seramet right now. Check your connection, then refresh."
    : notice || control.error;

  return (
    <AppShell
      title="Purchase orders"
      subtitle={branchLabel}
      actions={
        <>
          <InventoryActionLink to="/requisitions">Stock requests</InventoryActionLink>
          <Btn disabled={!rows.length} onClick={exportCsv}>
            <Download className="h-4 w-4" /> Export
          </Btn>
          <Btn disabled={!authoritative} onClick={() => void control.refresh()}>
            <RefreshCw className="h-4 w-4" /> Refresh
          </Btn>
          <Btn
            variant="primary"
            disabled={!authoritative || busy}
            onClick={() => setCreateOpen(true)}
          >
            <Plus className="h-4 w-4" /> New purchase order
          </Btn>
        </>
      }
    >
      <div className="grid gap-3">
        <TotalsStrip
          items={[
            { label: "To approve", value: submitted, warn: submitted > 0 },
            { label: "Deliveries expected", value: expected },
            { label: "On order", value: commitmentValue },
          ]}
        />
        {message && (
          <p
            role="status"
            className="rounded-md border border-border bg-card px-3 py-2 text-[13px]"
          >
            {message}
          </p>
        )}
        <RecordSearch
          label="purchase orders"
          placeholder="Order, supplier or item"
          value={search}
          onChange={setSearch}
        />
        <ViewChips
          label="Which orders"
          views={orderViews}
          value={view}
          onChange={(next) => {
            setView(next);
            setSelectedId("");
          }}
        />
        <RecordList
          label="Purchase orders"
          one="order"
          rows={visible}
          name={(row) => row.purchase_order_number}
          openId={selectedId}
          onOpen={setSelectedId}
          columns={[
            { label: "Supplier", cell: (row) => row.supplier_name, className: "font-medium" },
            {
              label: "Expected",
              cell: (row) => (row.expected_at ? formatDate(row.expected_at) : "—"),
              className: "text-muted-foreground",
            },
            {
              label: "Status",
              cell: (row) => (
                <>
                  <Status>{displayStatus(row.status)}</Status>
                  {receivedPercent(row) > 0 && (
                    <div className="mt-1 text-[12px] text-muted-foreground">
                      {receivedPercent(row).toFixed(0)}% received
                    </div>
                  )}
                </>
              ),
            },
            { label: "Total", cell: (row) => money(row, row.total_minor), right: true },
          ]}
          phone={(row) => ({
            title: row.supplier_name,
            sub: `${row.purchase_order_number} · ${receivedPercent(row).toFixed(0)}% received`,
            amount: money(row, row.total_minor),
            status: <Status>{displayStatus(row.status)}</Status>,
          })}
          heading={(row) => ({
            title: row.supplier_name,
            description: `${row.purchase_order_number} · ${formatDate(row.created_at)}`,
          })}
          details={(row) => (
            <div className="space-y-3 text-[13px]">
              <Status>{displayStatus(row.status)}</Status>
              <RecordLines
                lines={row.lines.map((line) => ({
                  id: line.id,
                  name: line.item_name,
                  quantity:
                    `${quantity(line.ordered_quantity_minor)} ${line.unit_symbol ?? ""}`.trim(),
                  amount: money(row, line.line_total_minor),
                  note: `${money(row, line.unit_price_minor)} each · ${quantity(line.received_purchase_quantity_minor)} received`,
                }))}
                total={money(row, row.total_minor)}
              />
              <RecordFacts
                facts={[
                  ["Store", warehouseName(data, row.warehouse_id)],
                  ["Expected", row.expected_at ? formatDate(row.expected_at) : "No date set"],
                  ["From request", requisitionNumber(data, row.requisition_id) || "None"],
                  ["Approved", row.approved_at ? formatDate(row.approved_at) : undefined],
                  ["Approval note", row.approval_reason ?? undefined],
                ]}
              />
            </div>
          )}
          actions={(row) => (
            <div className="grid gap-2">
              {row.status === "SUBMITTED" && (
                <Btn
                  variant="primary"
                  disabled={!authoritative || busy}
                  onClick={() => setAction("approve")}
                >
                  <ClipboardCheck className="h-4 w-4" /> Approve
                </Btn>
              )}
              {["APPROVED", "PARTIALLY_RECEIVED"].includes(row.status) && (
                <InventoryActionLink to="/receiving">
                  <PackageCheck className="h-4 w-4" /> Receive delivery
                </InventoryActionLink>
              )}
              {["SUBMITTED", "APPROVED"].includes(row.status) && (
                <Btn
                  variant="danger"
                  disabled={!authoritative || busy}
                  onClick={() => setAction("cancel")}
                >
                  Cancel order
                </Btn>
              )}
            </div>
          )}
          emptyText={rows.length ? "No orders match this view." : "No purchase orders yet."}
          notice={notice}
          sheetHidden={action !== null}
        />
      </div>

      <CreatePurchaseOrderDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        data={data}
        branchId={branchId}
        currency={currency}
        busy={busy}
        onSubmit={(body) =>
          run(
            () => control.command("/api/seramet/procurement/purchase-orders", body),
            "Purchase order submitted for approval.",
          ).then((succeeded) => {
            if (succeeded) setCreateOpen(false);
          })
        }
      />

      <OrderActionDialog
        open={action !== null}
        onOpenChange={(open) => !open && setAction(null)}
        action={action}
        order={selected}
        busy={busy}
        onSubmit={(reason) => {
          if (!selected || !action) return Promise.resolve();
          const endpoint =
            action === "approve"
              ? `/api/seramet/procurement/purchase-orders/${encodeURIComponent(selected.id)}/approve`
              : `/api/seramet/procurement/purchase-orders/${encodeURIComponent(selected.id)}/cancel`;
          return run(
            () => control.command(endpoint, reason.trim() ? { reason: reason.trim() } : {}),
            action === "approve"
              ? `${selected.purchase_order_number} approved. Receive it when it arrives.`
              : `${selected.purchase_order_number} cancelled.`,
          ).then((succeeded) => {
            if (succeeded) setAction(null);
          });
        }}
      />
    </AppShell>
  );
}

type BranchData = ReturnType<typeof useInventoryControlCentre>["data"][number];
type DraftLine = {
  key: string;
  itemId: string;
  quantity: string;
  unitPrice: string;
  tax: string;
  discount: string;
};

function CreatePurchaseOrderDialog({
  open,
  onOpenChange,
  data,
  branchId,
  currency,
  busy,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: BranchData | undefined;
  branchId: string;
  currency: string;
  busy: boolean;
  onSubmit: (body: unknown) => Promise<void>;
}) {
  const approvedRequisitions =
    data?.procurement.requisitions.filter((row) =>
      ["APPROVED", "PARTIALLY_ORDERED"].includes(row.status),
    ) ?? [];
  const [supplierId, setSupplierId] = useState("");
  const [requisitionId, setRequisitionId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [expectedAt, setExpectedAt] = useState("");
  const [overReceiptPolicy, setOverReceiptPolicy] = useState<
    "REJECT_OVER_RECEIPT" | "ALLOW_WITH_APPROVAL" | "ALLOW_WITH_TOLERANCE"
  >("REJECT_OVER_RECEIPT");
  const [tolerancePercent, setTolerancePercent] = useState("0");
  const [lines, setLines] = useState<DraftLine[]>([
    {
      key: crypto.randomUUID(),
      itemId: "",
      quantity: "1",
      unitPrice: "0",
      tax: "0",
      discount: "0",
    },
  ]);

  useEffect(() => {
    if (!open || !data) return;
    const supplier = data.procurement.suppliers[0];
    const warehouse = data.warehouses.find((row) => row.active) ?? data.warehouses[0];
    const item = data.items.find((row) => row.purchase_unit_id) ?? data.items[0];
    setSupplierId((current) => current || supplier?.id || "");
    setWarehouseId((current) => current || warehouse?.id || "");
    setLines((current) =>
      current.map((line) => ({
        ...line,
        itemId: line.itemId || item?.id || "",
      })),
    );
  }, [data, open]);

  const selectedRequisition = approvedRequisitions.find((row) => row.id === requisitionId);

  useEffect(() => {
    if (!selectedRequisition || !data) return;
    setWarehouseId(selectedRequisition.warehouse_id);
    setLines(
      selectedRequisition.lines.map((line) => {
        const item = data.items.find((row) => row.id === line.inventory_item_id);
        const canCarryQuantity = item?.purchase_unit_id === line.unit_id;
        return {
          key: crypto.randomUUID(),
          itemId: line.inventory_item_id,
          quantity: canCarryQuantity
            ? String(Number(line.requested_quantity_minor) / 1_000_000)
            : "",
          unitPrice: "0",
          tax: "0",
          discount: "0",
        };
      }),
    );
  }, [data, selectedRequisition]);

  const supplier =
    data?.procurement.suppliers.find((row) => row.id === supplierId) ??
    data?.procurement.suppliers[0];

  const normalized = useMemo(
    () =>
      lines.map((line) => {
        const item = data?.items.find((row) => row.id === line.itemId);
        return {
          ...line,
          item,
          quantityNumber: Number(line.quantity),
          unitPriceNumber: Number(line.unitPrice),
          taxNumber: Number(line.tax),
          discountNumber: Number(line.discount),
        };
      }),
    [data?.items, lines],
  );

  const tolerance = Number(tolerancePercent);
  const valid =
    Boolean(supplier && warehouseId) &&
    normalized.length > 0 &&
    normalized.every(
      (line) =>
        line.item?.purchase_unit_id &&
        line.quantityNumber > 0 &&
        line.unitPriceNumber >= 0 &&
        line.taxNumber >= 0 &&
        line.discountNumber >= 0,
    ) &&
    (overReceiptPolicy !== "ALLOW_WITH_TOLERANCE" ||
      (Number.isFinite(tolerance) && tolerance >= 0 && tolerance <= 100));

  const updateLine = (key: string, patch: Partial<DraftLine>) =>
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>New purchase order</DialogTitle>
        </DialogHeader>

        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-4">
          <Field label="Approved requisition">
            <select
              value={requisitionId}
              onChange={(event) => setRequisitionId(event.target.value)}
              className={inputClass}
            >
              <option value="">Direct purchase</option>
              {approvedRequisitions.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.requisition_number}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Supplier">
            <select
              value={supplier?.id ?? ""}
              onChange={(event) => setSupplierId(event.target.value)}
              className={inputClass}
            >
              {data?.procurement.suppliers.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Warehouse">
            <select
              value={warehouseId}
              onChange={(event) => setWarehouseId(event.target.value)}
              disabled={Boolean(selectedRequisition)}
              className={inputClass}
            >
              {data?.warehouses
                .filter((row) => row.active)
                .map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name}
                  </option>
                ))}
            </select>
          </Field>
          <Field label="Expected delivery">
            <input
              type="datetime-local"
              value={expectedAt}
              onChange={(event) => setExpectedAt(event.target.value)}
              className={inputClass}
            />
          </Field>
        </div>

        <div className="mt-3 grid gap-3 md:grid-cols-2">
          <Field label="Over-receipt policy">
            <select
              value={overReceiptPolicy}
              onChange={(event) =>
                setOverReceiptPolicy(event.target.value as typeof overReceiptPolicy)
              }
              className={inputClass}
            >
              <option value="REJECT_OVER_RECEIPT">Reject over-receipt</option>
              <option value="ALLOW_WITH_APPROVAL">Allow with approval</option>
              <option value="ALLOW_WITH_TOLERANCE">Allow within tolerance</option>
            </select>
          </Field>
          {overReceiptPolicy === "ALLOW_WITH_TOLERANCE" && (
            <Field label="Tolerance %">
              <input
                inputMode="decimal"
                value={tolerancePercent}
                onChange={(event) => setTolerancePercent(event.target.value)}
                className={inputClass}
              />
            </Field>
          )}
        </div>

        <div className="mt-4 space-y-3">
          {normalized.map((line, index) => (
            <div
              key={line.key}
              className="grid gap-2 rounded-lg border border-border p-3 md:grid-cols-[minmax(180px,1.6fr)_110px_130px_100px_100px_auto]"
            >
              <Field label={`Item ${index + 1}`}>
                <select
                  value={line.itemId}
                  onChange={(event) => updateLine(line.key, { itemId: event.target.value })}
                  className={inputClass}
                  disabled={Boolean(selectedRequisition)}
                >
                  {data?.items.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Quantity">
                <input
                  inputMode="decimal"
                  value={line.quantity}
                  onChange={(event) => updateLine(line.key, { quantity: event.target.value })}
                  className={inputClass}
                  placeholder="0"
                />
              </Field>
              <Field label={`Price / ${purchaseUnitSymbol(data, line.itemId)}`}>
                <input
                  inputMode="decimal"
                  value={line.unitPrice}
                  onChange={(event) => updateLine(line.key, { unitPrice: event.target.value })}
                  className={inputClass}
                />
              </Field>
              <Field label="Tax">
                <input
                  inputMode="decimal"
                  value={line.tax}
                  onChange={(event) => updateLine(line.key, { tax: event.target.value })}
                  className={inputClass}
                />
              </Field>
              <Field label="Discount">
                <input
                  inputMode="decimal"
                  value={line.discount}
                  onChange={(event) => updateLine(line.key, { discount: event.target.value })}
                  className={inputClass}
                />
              </Field>
              <div className="flex items-end">
                <Btn
                  disabled={Boolean(selectedRequisition) || lines.length === 1}
                  onClick={() =>
                    setLines((current) => current.filter((row) => row.key !== line.key))
                  }
                >
                  <Trash2 className="h-4 w-4" />
                </Btn>
              </div>
              {!line.item?.purchase_unit_id && (
                <div className="md:col-span-6 text-[11px] text-warning">
                  {line.item?.name ?? "This item"} has no purchase unit configured. Fix the
                  inventory item before ordering it.
                </div>
              )}
              {selectedRequisition &&
                selectedRequisition.lines[index] &&
                selectedRequisition.lines[index]!.unit_id !== line.item?.purchase_unit_id && (
                  <div className="md:col-span-6 text-[11px] text-muted-foreground">
                    Requisition quantity was requested in{" "}
                    {selectedRequisition.lines[index]!.unit_symbol ?? "another unit"}. Enter the
                    quantity to buy in {purchaseUnitSymbol(data, line.itemId)}; Seramet converts it
                    for you.
                  </div>
                )}
            </div>
          ))}
        </div>

        <div className="flex flex-wrap justify-between gap-2">
          <Btn
            disabled={Boolean(selectedRequisition)}
            onClick={() => {
              const item = data?.items.find((row) => row.purchase_unit_id) ?? data?.items[0];
              setLines((current) => [
                ...current,
                {
                  key: crypto.randomUUID(),
                  itemId: item?.id ?? "",
                  quantity: "1",
                  unitPrice: "0",
                  tax: "0",
                  discount: "0",
                },
              ]);
            }}
          >
            <Plus className="h-4 w-4" /> Add line
          </Btn>
          <div className="flex gap-2">
            <Btn onClick={() => onOpenChange(false)}>Close</Btn>
            <Btn
              variant="primary"
              disabled={!valid || busy}
              onClick={() =>
                valid &&
                void onSubmit({
                  branchId,
                  warehouseId,
                  supplierId: supplier!.id,
                  ...(requisitionId ? { requisitionId } : {}),
                  currency: supplier!.currency || currency,
                  ...(expectedAt ? { expectedAt: new Date(expectedAt).toISOString() } : {}),
                  overReceiptPolicy,
                  ...(overReceiptPolicy === "ALLOW_WITH_TOLERANCE"
                    ? { overReceiptToleranceBps: Math.round(tolerance * 100) }
                    : {}),
                  lines: normalized.map((line) => ({
                    inventoryItemId: line.item!.id,
                    purchaseUnitId: line.item!.purchase_unit_id!,
                    quantityMicro: Math.round(line.quantityNumber * 1_000_000),
                    unitPriceMinor: toMinor(line.unitPriceNumber, supplier!.currency || currency),
                    taxMinor: toMinor(line.taxNumber, supplier!.currency || currency),
                    discountMinor: toMinor(line.discountNumber, supplier!.currency || currency),
                  })),
                })
              }
            >
              Submit PO
            </Btn>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function OrderActionDialog({
  open,
  onOpenChange,
  action,
  order,
  busy,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  action: "approve" | "cancel" | null;
  order: ProcurementOrderRow | undefined;
  busy: boolean;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (!open) setReason("");
  }, [open]);

  const cancellation = action === "cancel";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {cancellation ? "Cancel" : "Approve"} {order?.purchase_order_number ?? "purchase order"}
          </DialogTitle>
        </DialogHeader>
        <Field label={cancellation ? "Cancellation reason" : "Approval note"}>
          <textarea
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            className={`${inputClass} min-h-24 py-2`}
            placeholder={cancellation ? "Required" : "Optional"}
            maxLength={500}
          />
        </Field>
        <div className="flex justify-end gap-2">
          <Btn onClick={() => onOpenChange(false)}>Close</Btn>
          <Btn
            variant="primary"
            disabled={!order || busy || (cancellation && reason.trim().length === 0)}
            onClick={() => void onSubmit(reason)}
          >
            {cancellation ? "Cancel PO" : "Approve PO"}
          </Btn>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1 text-[12px] font-semibold">
      <span>{label}</span>
      {children}
    </label>
  );
}

function quantity(value: number) {
  return formatNumber(Number(value) / 1_000_000, { maximumFractionDigits: 3 });
}

function receivedPercent(order: ProcurementOrderRow) {
  const ordered = order.lines.reduce((sum, line) => sum + Number(line.ordered_quantity_minor), 0);
  const received = order.lines.reduce(
    (sum, line) => sum + Number(line.received_purchase_quantity_minor),
    0,
  );
  return ordered > 0 ? Math.min(100, (received / ordered) * 100) : 0;
}

function displayStatus(value: string) {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function requisitionNumber(data: BranchData | undefined, id: string | null) {
  if (!id) return "";
  return data?.procurement.requisitions.find((row) => row.id === id)?.requisition_number ?? id;
}

function warehouseName(data: BranchData | undefined, id: string) {
  return data?.warehouses.find((row) => row.id === id)?.name ?? id;
}

function purchaseUnitSymbol(data: BranchData | undefined, itemId: string) {
  const item = data?.items.find((row) => row.id === itemId);
  const unit = data?.units.find((row) => row.id === item?.purchase_unit_id);
  return unit?.symbol ?? "unit";
}

function csvCell(value: string) {
  const escaped = value.replaceAll('"', '""');
  return `"${escaped}"`;
}

const inputClass =
  "h-9 w-full rounded-md border border-border bg-card px-3 text-[12px] outline-none focus:border-primary disabled:cursor-not-allowed disabled:opacity-60";
