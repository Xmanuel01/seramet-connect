import { createFileRoute } from "@tanstack/react-router";
import { InventoryActionLink } from "@/inventory/inventory-action-link";
import { useEffect, useMemo, useRef, useState } from "react";
import { ClipboardCheck, Download, Plus, RefreshCw, Trash2 } from "lucide-react";
import { requisitionCsv } from "@/inventory/requisition-export";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip, ViewChips } from "@/components/app/page-parts";
import { RecordFacts, RecordLines, RecordList, RecordSearch } from "@/components/app/RecordList";
import { Btn, Status } from "@/components/app/ui";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatDate, formatNumber } from "@/lib/currency";
import { useAppContext } from "@/lib/app-context";
import { matchesSearch } from "@/lib/matches-search";
import { StaffStockRequests } from "@/components/app/StaffStockRequests";
import { permissions } from "@/platform/permissions";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import {
  type ProcurementRequisitionRow,
  useInventoryControlCentre,
} from "@/inventory/use-inventory-control-centre";

export const Route = createFileRoute("/requisitions")({
  head: () => ({
    meta: [
      { title: "Requisitions - Seramet" },
      {
        name: "description",
        content:
          "Create, approve and track internal purchase requisitions before purchase ordering.",
      },
    ],
  }),
  component: RequisitionEntry,
});
function RequisitionEntry() {
  const { hasPermission } = useAppContext();
  return hasPermission(permissions.procurementView) ? <Requisitions /> : <StaffStockRequests />;
}

function Requisitions() {
  const { activeTenantId, branchId, currentUser, isAllBranches } = useAppContext();
  return (
    <RequisitionWorkspace
      key={`${activeTenantId}:${branchId}:${currentUser.id}:${isAllBranches}`}
    />
  );
}

const requestViews = [
  { key: "all", label: "All" },
  { key: "approve", label: "To approve" },
  { key: "order", label: "To order" },
  { key: "done", label: "Done" },
] as const;
type RequestView = (typeof requestViews)[number]["key"];

function RequisitionWorkspace() {
  const { branchId, branchLabel, isAllBranches, hasPermission } = useAppContext();
  const { persistenceMode, backendStatus } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const control = useInventoryControlCentre(authoritative);
  const [selectedId, setSelectedId] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [approveOpen, setApproveOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const actionLock = useRef(false);
  const requestId = useRef("");

  const data = control.data.find((row) => row.branchId === branchId);
  const rows = useMemo(() => data?.procurement.requisitions ?? [], [data]);
  const selected = rows.find((row) => row.id === selectedId);
  const [search, setSearch] = useState("");
  const [view, setView] = useState<RequestView>("all");
  const itemsOf = (row: (typeof rows)[number]) => {
    const [first, ...rest] = row.lines;
    return first
      ? `${first.item_name}${rest.length ? ` and ${rest.length} more` : ""}`
      : "No items";
  };
  const visible = rows.filter(
    (row) =>
      (view === "all" ||
        (view === "approve" && row.status === "SUBMITTED") ||
        (view === "order" && ["APPROVED", "PARTIALLY_ORDERED"].includes(row.status)) ||
        (view === "done" && ["ORDERED", "REJECTED", "CANCELLED"].includes(row.status))) &&
      matchesSearch(search, [row.requisition_number, ...row.lines.map((line) => line.item_name)]),
  );

  useEffect(() => {
    if (selectedId && !rows.some((row) => row.id === selectedId)) setSelectedId("");
  }, [rows, selectedId]);

  const submitted = rows.filter((row) => row.status === "SUBMITTED").length;
  const approved = rows.filter((row) => row.status === "APPROVED").length;
  const critical = rows.filter(
    (row) =>
      row.required_at &&
      new Date(row.required_at).getTime() <= Date.now() + 24 * 60 * 60 * 1000 &&
      !["ORDERED", "REJECTED", "CANCELLED"].includes(row.status),
  ).length;

  const exportRequests = () => {
    const url = URL.createObjectURL(
      new Blob([requisitionCsv(rows)], { type: "text/csv;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `seramet-requisitions-${branchId.replace(/[^a-zA-Z0-9_-]/g, "_")}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const run = async (operation: () => Promise<unknown>, success: string) => {
    if (actionLock.current) return false;
    actionLock.current = true;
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
      actionLock.current = false;
      setBusy(false);
    }
  };

  const message = !authoritative
    ? "Can't reach Seramet right now. Check your connection, then refresh."
    : notice || control.error;

  return (
    <AppShell
      title="Stock requests"
      subtitle={branchLabel}
      actions={
        <>
          <Btn disabled={!authoritative} onClick={() => void control.refresh()}>
            <RefreshCw className="h-4 w-4" /> Refresh
          </Btn>
          <InventoryActionLink to="/purchase-orders">Purchase orders</InventoryActionLink>
          <Btn
            disabled={control.status !== "ready" || !rows.length}
            title="Export loaded requests for the selected branch"
            onClick={exportRequests}
          >
            <Download className="h-4 w-4" />
            Export requests
          </Btn>
          <Btn
            variant="primary"
            disabled={
              !authoritative ||
              control.status !== "ready" ||
              busy ||
              isAllBranches ||
              !hasPermission(permissions.procurementRequisitionCreate)
            }
            onClick={() => {
              requestId.current = crypto.randomUUID();
              setCreateOpen(true);
            }}
          >
            <Plus className="h-4 w-4" /> New request
          </Btn>
        </>
      }
    >
      <div className="grid gap-3">
        <TotalsStrip
          items={[
            { label: "To approve", value: submitted, warn: submitted > 0 },
            { label: "Approved, not ordered", value: approved },
            { label: "Needed within a day", value: critical, warn: critical > 0 },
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
          label="stock requests"
          placeholder="Request or item"
          value={search}
          onChange={setSearch}
        />
        <ViewChips
          label="Which requests"
          views={requestViews}
          value={view}
          onChange={(next) => {
            setView(next);
            setSelectedId("");
          }}
        />
        <RecordList
          label="Stock requests"
          one="request"
          rows={visible}
          name={(row) => row.requisition_number}
          openId={selectedId}
          onOpen={setSelectedId}
          columns={[
            { label: "Items", cell: itemsOf, className: "font-medium" },
            {
              label: "Needed by",
              cell: (row) => (row.required_at ? formatDate(row.required_at) : "—"),
              className: "text-muted-foreground",
            },
            {
              label: "Asked",
              cell: (row) => formatDate(row.created_at),
              className: "text-muted-foreground",
            },
            { label: "Status", cell: (row) => <Status>{displayStatus(row.status)}</Status> },
          ]}
          phone={(row) => ({
            title: itemsOf(row),
            sub: `${row.requisition_number} · ${
              row.required_at
                ? `Needed by ${formatDate(row.required_at)}`
                : `Asked ${formatDate(row.created_at)}`
            }`,
            amount: "",
            status: <Status>{displayStatus(row.status)}</Status>,
          })}
          heading={(row) => ({
            title: row.requisition_number,
            description: `${displayStatus(row.source_type)} · ${formatDate(row.created_at)}`,
          })}
          details={(row) => (
            <div className="space-y-3 text-[13px]">
              <Status>{displayStatus(row.status)}</Status>
              <RecordLines
                lines={row.lines.map((line) => ({
                  id: line.id,
                  name: line.item_name,
                  quantity:
                    `${quantity(line.requested_quantity_minor)} ${line.unit_symbol ?? ""}`.trim(),
                  note:
                    [
                      Number(line.ordered_quantity_minor) > 0
                        ? `${quantity(line.ordered_quantity_minor)} ordered`
                        : "",
                      line.notes ?? "",
                    ]
                      .filter(Boolean)
                      .join(" · ") || undefined,
                }))}
              />
              <RecordFacts
                facts={[
                  ["Store", warehouseName(data, row.warehouse_id)],
                  ["Needed by", row.required_at ? formatDate(row.required_at) : "No date set"],
                  ["Asked by", row.requested_by],
                  ["Approved", row.approved_at ? formatDate(row.approved_at) : undefined],
                  ["Approval note", row.approval_reason ?? undefined],
                ]}
              />
            </div>
          )}
          actions={(row) => (
            <div className="grid gap-2">
              {row.status === "SUBMITTED" &&
                hasPermission(permissions.procurementRequisitionApprove) && (
                  <Btn
                    variant="primary"
                    disabled={!authoritative || control.status !== "ready" || busy || isAllBranches}
                    onClick={() => setApproveOpen(true)}
                  >
                    <ClipboardCheck className="h-4 w-4" /> Approve
                  </Btn>
                )}
              {row.status === "APPROVED" && (
                <InventoryActionLink to="/purchase-orders">
                  Make a purchase order
                </InventoryActionLink>
              )}
            </div>
          )}
          emptyText={rows.length ? "No requests match this view." : "No stock requests yet."}
          notice={notice}
          sheetHidden={approveOpen}
        />
      </div>

      <CreateRequisitionDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        data={data}
        branchId={branchId}
        busy={busy}
        onSubmit={(body) =>
          run(
            () =>
              control.command("/api/seramet/procurement/requisitions", {
                ...(body as Record<string, unknown>),
                id: requestId.current,
              }),
            "Request sent for approval.",
          ).then((succeeded) => {
            if (succeeded) setCreateOpen(false);
          })
        }
      />

      <ApproveRequisitionDialog
        open={approveOpen}
        onOpenChange={setApproveOpen}
        requisition={selected}
        busy={busy}
        onSubmit={(reason) =>
          selected
            ? run(
                () =>
                  control.command(
                    `/api/seramet/procurement/requisitions/${encodeURIComponent(selected.id)}/approve`,
                    reason.trim() ? { reason: reason.trim() } : {},
                  ),
                `${selected.requisition_number} approved. You can order it now.`,
              ).then((succeeded) => {
                if (succeeded) setApproveOpen(false);
              })
            : Promise.resolve()
        }
      />
    </AppShell>
  );
}

type BranchData = ReturnType<typeof useInventoryControlCentre>["data"][number];
type DraftLine = { key: string; itemId: string; unitId: string; quantity: string; notes: string };

function CreateRequisitionDialog({
  open,
  onOpenChange,
  data,
  branchId,
  busy,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: BranchData | undefined;
  branchId: string;
  busy: boolean;
  onSubmit: (body: unknown) => Promise<void>;
}) {
  const [warehouseId, setWarehouseId] = useState("");
  const [requiredAt, setRequiredAt] = useState("");
  const [sourceType, setSourceType] = useState<"MANUAL_REQUEST" | "LOW_STOCK" | "FORECAST">(
    "MANUAL_REQUEST",
  );
  const [lines, setLines] = useState<DraftLine[]>([
    { key: crypto.randomUUID(), itemId: "", unitId: "", quantity: "1", notes: "" },
  ]);

  useEffect(() => {
    if (!open || !data) return;
    const warehouse = data.warehouses.find((row) => row.active) ?? data.warehouses[0];
    setWarehouseId((current) => current || warehouse?.id || "");
    setLines((current) =>
      current.map((line) => {
        const item = data.items.find((row) => row.id === line.itemId) ?? data.items[0];
        return {
          ...line,
          itemId: item?.id ?? "",
          unitId: line.unitId || item?.base_unit_id || "",
        };
      }),
    );
  }, [data, open]);

  const normalized = useMemo(
    () =>
      lines.map((line) => {
        const item = data?.items.find((row) => row.id === line.itemId);
        return {
          ...line,
          item,
          unitId: line.unitId || item?.base_unit_id || "",
          quantityNumber: Number(line.quantity),
        };
      }),
    [data?.items, lines],
  );
  const valid =
    Boolean(data?.warehouses.some((row) => row.id === warehouseId && row.active)) &&
    normalized.length > 0 &&
    new Set(normalized.map((line) => line.itemId)).size === normalized.length &&
    normalized.every(
      (line) =>
        line.item &&
        line.unitId &&
        Number.isSafeInteger(Math.round(line.quantityNumber * 1_000_000)) &&
        Math.round(line.quantityNumber * 1_000_000) > 0,
    );

  const updateLine = (key: string, patch: Partial<DraftLine>) =>
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>New stock request</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Warehouse">
            <select
              value={warehouseId}
              onChange={(e) => setWarehouseId(e.target.value)}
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
          <Field label="Source">
            <select
              value={sourceType}
              onChange={(e) => setSourceType(e.target.value as typeof sourceType)}
              className={inputClass}
            >
              <option value="MANUAL_REQUEST">Manual request</option>
              <option value="LOW_STOCK">Low stock</option>
              <option value="FORECAST">Forecast</option>
            </select>
          </Field>
          <Field label="Required at">
            <input
              type="datetime-local"
              value={requiredAt}
              onChange={(e) => setRequiredAt(e.target.value)}
              className={inputClass}
            />
          </Field>
        </div>

        <div className="mt-2 space-y-3">
          {normalized.map((line, index) => (
            <div
              key={line.key}
              className="grid gap-2 rounded-lg border border-border p-3 md:grid-cols-[1.5fr_110px_140px_1fr_auto]"
            >
              <Field label={`Item ${index + 1}`}>
                <select
                  value={line.itemId}
                  onChange={(e) => {
                    const item = data?.items.find((row) => row.id === e.target.value);
                    updateLine(line.key, {
                      itemId: e.target.value,
                      unitId: item?.base_unit_id ?? "",
                    });
                  }}
                  className={inputClass}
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
                  onChange={(e) => updateLine(line.key, { quantity: e.target.value })}
                  className={inputClass}
                />
              </Field>
              <Field label="Unit">
                <select
                  value={line.unitId}
                  onChange={(e) => updateLine(line.key, { unitId: e.target.value })}
                  className={inputClass}
                >
                  {data?.units.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.symbol}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Notes">
                <input
                  value={line.notes}
                  onChange={(e) => updateLine(line.key, { notes: e.target.value })}
                  className={inputClass}
                  placeholder="Optional"
                />
              </Field>
              <div className="flex items-end">
                <Btn
                  disabled={lines.length === 1}
                  onClick={() =>
                    setLines((current) => current.filter((row) => row.key !== line.key))
                  }
                >
                  <Trash2 className="h-4 w-4" />
                </Btn>
              </div>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap justify-between gap-2">
          <Btn
            onClick={() =>
              setLines((current) => [
                ...current,
                {
                  key: crypto.randomUUID(),
                  itemId: data?.items[0]?.id ?? "",
                  unitId: data?.items[0]?.base_unit_id ?? "",
                  quantity: "1",
                  notes: "",
                },
              ])
            }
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
                  sourceType,
                  ...(requiredAt ? { requiredAt: new Date(requiredAt).toISOString() } : {}),
                  lines: normalized.map((line) => ({
                    inventoryItemId: line.item!.id,
                    requestedQuantityMicro: Math.round(line.quantityNumber * 1_000_000),
                    unitId: line.unitId,
                    ...(line.notes.trim() ? { notes: line.notes.trim() } : {}),
                  })),
                })
              }
            >
              Submit requisition
            </Btn>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ApproveRequisitionDialog({
  open,
  onOpenChange,
  requisition,
  busy,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  requisition: ProcurementRequisitionRow | undefined;
  busy: boolean;
  onSubmit: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  useEffect(() => {
    if (!open) setReason("");
  }, [open]);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Approve {requisition?.requisition_number ?? "requisition"}</DialogTitle>
        </DialogHeader>
        <Field label="Approval note">
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className={`${inputClass} min-h-24 py-2`}
            placeholder="Optional approval context"
            maxLength={500}
          />
        </Field>
        <div className="flex justify-end gap-2">
          <Btn onClick={() => onOpenChange(false)}>Cancel</Btn>
          <Btn
            variant="primary"
            disabled={!requisition || busy}
            onClick={() => void onSubmit(reason)}
          >
            Approve requisition
          </Btn>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="grid gap-1 text-[12px] font-semibold">
      <span>{label}</span>
      {children}
    </label>
  );
}

function warehouseName(data: BranchData | undefined, id: string) {
  return data?.warehouses.find((row) => row.id === id)?.name ?? id;
}

function quantity(value: number) {
  return formatNumber(Number(value) / 1_000_000, { maximumFractionDigits: 3 });
}

function displayStatus(value: string) {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

const inputClass =
  "h-9 w-full rounded-md border border-border bg-card px-3 text-[12px] outline-none focus:border-primary";
