import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Plus, Trash2 } from "lucide-react";
import { AppShell } from "@/components/app/AppShell";
import { useReasonPrompt } from "@/components/app/ReasonDialog";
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
import { useQuietRefresh } from "@/hooks/use-quiet-refresh";
import { Field, FormDialog, PageNote, fieldClass, useRequestKey } from "@/inventory/inventory-ui";
import { amount, dayWords, typedAmount, whenWords } from "@/inventory/inventory-words";
import { getSerametAccessToken } from "@/lib/access-token";
import { useAppContext } from "@/lib/app-context";
import { formatMoney, toMajor } from "@/lib/currency";
import { matchesSearch } from "@/lib/matches-search";
import { cn } from "@/lib/utils";
import { permissions } from "@/platform/permissions";

export const Route = createFileRoute("/store-issues")({
  head: () => ({
    meta: [
      { title: "Store Issues - Seramet" },
      {
        name: "description",
        content:
          "Request items from the store, record items already taken, and approve and issue them.",
      },
    ],
  }),
  component: StoreIssues,
});

type Workspace = {
  warehouses: { id: string; name: string; location_type: string }[];
  items: {
    id: string;
    code: string;
    sku: string | null;
    name: string;
    unit_symbol: string | null;
  }[];
  balances: {
    warehouse_id: string;
    item_id: string;
    quantity_minor: number;
    average_unit_cost_minor: number;
  }[];
  departments: { id: string; code: string; name: string }[];
  canApprove: boolean;
  canViewAll: boolean;
};

type IssueLine = {
  id: string;
  line_number: number;
  inventory_item_id: string;
  item_name: string;
  sku: string | null;
  code: string;
  unit_symbol: string | null;
  requested_quantity_minor: number;
  approved_quantity_minor: number | null;
  issued_quantity_minor: number;
  unit_cost_minor: number | null;
  total_cost_minor: number;
  movement_id: string | null;
  reversal_movement_id: string | null;
};

type Issue = {
  id: string;
  branch_id: string;
  warehouse_id: string;
  warehouse_name: string | null;
  issue_number: string;
  kind: "REQUEST" | "DIRECT";
  status: string;
  department_code: string;
  department_name: string;
  reason: string;
  notes: string | null;
  requested_by: string;
  approved_by: string | null;
  issued_by: string | null;
  reviewed_by: string | null;
  rejected_by: string | null;
  decision_reason: string | null;
  total_cost_minor: number;
  business_date: string;
  created_at: string;
  lines: IssueLine[];
};

/** Used when the restaurant has not set up departments yet. */
const defaultDepartments = [
  { code: "KITCHEN", name: "Kitchen" },
  { code: "BAR", name: "Bar" },
  { code: "HOUSEKEEPING", name: "Housekeeping" },
  { code: "FRONT_OF_HOUSE", name: "Front of house" },
  { code: "MAINTENANCE", name: "Maintenance" },
  { code: "ADMIN", name: "Admin & office" },
];

const openStatuses = new Set(["REQUESTED", "APPROVED", "PENDING_REVIEW"]);
const statusLabel: Record<string, string> = {
  REQUESTED: "To approve",
  APPROVED: "To hand over",
  ISSUED: "Given out",
  PENDING_REVIEW: "To review",
  REVIEWED: "Confirmed",
  REJECTED: "Rejected",
  CANCELLED: "Cancelled",
};

const tabs = [
  { key: "open", label: "Open" },
  { key: "history", label: "Done" },
] as const;
type Tab = (typeof tabs)[number]["key"];
type FormKind = "REQUEST" | "DIRECT";
type Decision = { issue: Issue; action: "approve" | "issue" };

function StoreIssues() {
  const { activeTenantId, branchId, branchLabel, currentUser, hasPermission, isAllBranches } =
    useAppContext();
  const canRequest = hasPermission(permissions.inventoryIssueRequest);
  const scope = JSON.stringify([activeTenantId, branchId, currentUser.id]);
  const active = useRef(scope);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [tab, setTab] = useState<Tab>("open");
  const [form, setForm] = useState<FormKind | null>(null);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [askReason, reasonDialog] = useReasonPrompt();

  const headers = useMemo(() => {
    const token = getSerametAccessToken();
    return {
      "content-type": "application/json",
      "x-seramet-tenant-id": activeTenantId,
      "x-seramet-branch-id": branchId,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
  }, [activeTenantId, branchId]);

  const latest = useRef(0);
  const load = useCallback(
    async ({ quiet = false } = {}) => {
      // Only the newest read is shown, so a slow older one can't put old records back.
      const turn = ++latest.current;
      const current = () => active.current === scope && latest.current === turn;
      const query = `branchId=${encodeURIComponent(branchId)}`;
      if (!quiet) setLoading(true);
      try {
        const [ws, list] = await Promise.all([
          getJson<{ workspace: Workspace }>(
            `/api/seramet/inventory/store-issues/workspace?${query}`,
            headers,
          ),
          getJson<{ issues: Issue[] }>(
            `/api/seramet/inventory/store-issues?${query}&limit=200`,
            headers,
          ),
        ]);
        if (!current()) return;
        setWorkspace(ws.workspace);
        setIssues(list.issues);
      } catch (error) {
        if (current() && !quiet)
          setNotice(
            error instanceof Error ? error.message : "Store issues didn't load. Try again.",
          );
      } finally {
        if (current()) setLoading(false);
      }
    },
    [branchId, headers, scope],
  );

  useEffect(() => {
    active.current = scope;
    setWorkspace(null);
    setIssues([]);
    setNotice("");
    setForm(null);
    setDecision(null);
    setOpenId("");
    void load();
    return () => {
      active.current = "";
    };
  }, [load, scope]);

  useQuietRefresh(load, true);

  const post = async (path: string, body: unknown, success: string) => {
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch(path, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => ({}))) as { message?: string };
      if (!response.ok) throw new Error(payload.message ?? "That didn't work. Try again.");
      setNotice(success);
      await load();
      return true;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "That didn't work. Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const simpleAction = async (
    issue: Issue,
    action: "review" | "reject" | "cancel",
    title: string,
    success: string,
  ) => {
    const reason = await askReason({
      title,
      defaultValue: action === "review" ? "Checked with the department" : "",
      confirmLabel:
        action === "review" ? "Confirm" : action === "cancel" ? "Cancel request" : "Reject",
      destructive: action !== "review",
    });
    if (!reason) return;
    await post(
      `/api/seramet/inventory/store-issues/${encodeURIComponent(issue.id)}/${action}`,
      { reason: reason.trim() },
      success,
    );
  };

  const openRows = issues.filter((row) => openStatuses.has(row.status));
  const historyRows = issues.filter((row) => !openStatuses.has(row.status));
  const rows = tab === "open" ? openRows : historyRows;
  const count = (status: string) => issues.filter((row) => row.status === status).length;
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState("");
  const itemsOf = (row: Issue) => {
    const [first, ...rest] = row.lines;
    return first
      ? `${first.item_name}${rest.length ? ` and ${rest.length} more` : ""}`
      : "No items";
  };
  const statusOf = (row: Issue) => <Status>{statusLabel[row.status] ?? row.status}</Status>;
  const costOf = (row: Issue) =>
    row.total_cost_minor ? formatMoney(toMajor(row.total_cost_minor)) : "—";
  const visible = rows.filter((row) =>
    matchesSearch(search, [
      row.issue_number,
      row.reason,
      row.department_name,
      ...row.lines.map((line) => line.item_name),
    ]),
  );
  const ready = !!workspace && !loading;

  return (
    <AppShell title="Store issues">
      {reasonDialog}
      <div className="grid gap-3">
        <TotalsStrip
          items={[
            { label: "To approve", value: count("REQUESTED"), warn: count("REQUESTED") > 0 },
            { label: "To hand over", value: count("APPROVED"), warn: count("APPROVED") > 0 },
            {
              label: "To review",
              value: count("PENDING_REVIEW"),
              warn: count("PENDING_REVIEW") > 0,
            },
          ]}
        />
        {canRequest && (
          <div className="grid grid-cols-2 gap-2 sm:flex">
            <Btn
              variant="primary"
              disabled={!ready || busy}
              onClick={() => {
                setNotice("");
                setForm("REQUEST");
              }}
            >
              Ask for items
            </Btn>
            <Btn
              disabled={!ready || busy}
              onClick={() => {
                setNotice("");
                setForm("DIRECT");
              }}
            >
              Already taken
            </Btn>
          </div>
        )}
        <PageNote>
          {notice ||
            (isAllBranches
              ? `Showing ${branchLabel}. Choose a branch to see another branch's stores.`
              : "")}
        </PageNote>
        <RecordSearch
          label="store issues"
          placeholder="Item, reason or department"
          value={search}
          onChange={setSearch}
        />
        <ViewChips
          label="Which issues"
          views={tabs}
          value={tab}
          onChange={(next) => {
            setTab(next);
            setOpenId("");
          }}
        />
        {workspace && !workspace.canViewAll && (
          <p className="text-xs text-muted-foreground">
            You see your own requests and the items you recorded.
          </p>
        )}
        <RecordList
          label="Store issues"
          one="issue"
          rows={visible}
          name={(row) => row.issue_number}
          openId={openId}
          onOpen={setOpenId}
          columns={[
            {
              label: "Items",
              cell: (row) => (
                <>
                  <div className="font-medium">{itemsOf(row)}</div>
                  <div className="text-[12px] text-muted-foreground">{row.reason}</div>
                </>
              ),
            },
            {
              label: "Department",
              cell: (row) => row.department_name,
              className: "text-muted-foreground",
            },
            {
              label: "Day",
              cell: (row) => dayWords(row.business_date),
              className: "whitespace-nowrap text-muted-foreground",
            },
            { label: "Status", cell: statusOf },
            { label: "Cost", cell: costOf, right: true },
          ]}
          phone={(row) => ({
            title: itemsOf(row),
            sub: `${row.department_name} · ${whenWords(row.business_date)}`,
            amount: row.total_cost_minor ? costOf(row) : "",
            status: statusOf(row),
          })}
          heading={(row) => ({
            title: row.department_name,
            description: `${row.issue_number} · ${row.kind === "DIRECT" ? "Already taken" : "Request"} · ${whenWords(row.business_date)}`,
          })}
          details={(row) => (
            <div className="space-y-3 text-[13px]">
              {statusOf(row)}
              <RecordLines
                lines={row.lines.map((line) => {
                  const given =
                    line.issued_quantity_minor ||
                    (line.approved_quantity_minor ?? line.requested_quantity_minor);
                  return {
                    id: line.id,
                    name: line.item_name,
                    quantity: `${formatQuantity(given)} ${line.unit_symbol ?? ""}`.trim(),
                    note:
                      given === line.requested_quantity_minor
                        ? undefined
                        : `Asked for ${formatQuantity(line.requested_quantity_minor)}`,
                  };
                })}
                {...(row.total_cost_minor ? { total: costOf(row) } : {})}
              />
              <RecordFacts
                facts={[
                  ["Reason", row.reason],
                  ["Note", row.notes ?? undefined],
                  ["Store", row.warehouse_name ?? undefined],
                  ["Decision", row.decision_reason ?? undefined],
                ]}
              />
            </div>
          )}
          actions={(row) => (
            <RowActions
              row={row}
              canApprove={!!workspace?.canApprove}
              isRequester={row.requested_by === currentUser.id}
              canRequest={canRequest}
              busy={busy}
              onDecision={(action) => {
                setNotice("");
                setDecision({ issue: row, action });
              }}
              onAction={(action, title, success) => void simpleAction(row, action, title, success)}
            />
          )}
          emptyText={
            !ready
              ? "Loading…"
              : search.trim()
                ? "Nothing matches this search."
                : tab === "open"
                  ? "Nothing waiting."
                  : "No store issues yet."
          }
          notice={notice}
          sheetHidden={Boolean(decision || form)}
        />
      </div>
      {form && workspace && (
        <IssueForm
          kind={form}
          workspace={workspace}
          busy={busy}
          problem={busy ? "" : notice}
          onCancel={() => setForm(null)}
          onSubmit={async (body) => {
            const ok = await post(
              "/api/seramet/inventory/store-issues",
              { ...body, branchId, kind: form },
              form === "DIRECT"
                ? "Recorded. Stock has gone down; a storekeeper will check it."
                : "Sent. Stock goes down when the items are handed over.",
            );
            if (ok) setForm(null);
          }}
        />
      )}
      <Dialog open={Boolean(decision)} onOpenChange={(open) => !open && setDecision(null)}>
        <DialogContent className="max-h-[90dvh] max-w-xl overflow-y-auto">
          {decision && (
            <DecisionForm
              decision={decision}
              busy={busy}
              onCancel={() => setDecision(null)}
              onSubmit={async (body) => {
                const ok = await post(
                  `/api/seramet/inventory/store-issues/${encodeURIComponent(decision.issue.id)}/${decision.action}`,
                  body,
                  decision.action === "issue"
                    ? "Handed over. Stock is updated."
                    : "Approved. Press Hand over when the items are given.",
                );
                if (ok) setDecision(null);
              }}
            />
          )}
          {/* The page's own message is behind this pop-up. */}
          {decision && !busy && notice && (
            <p role="alert" className="text-[13px] text-danger">
              {notice}
            </p>
          )}
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}

function RowActions({
  row,
  canApprove,
  isRequester,
  canRequest,
  busy,
  onDecision,
  onAction,
}: {
  row: Issue;
  canApprove: boolean;
  isRequester: boolean;
  canRequest: boolean;
  busy: boolean;
  onDecision: (action: "approve" | "issue") => void;
  onAction: (action: "review" | "reject" | "cancel", title: string, success: string) => void;
}) {
  const buttons: ReactNode[] = [];
  const link = (key: string, label: string, onClick: () => void, danger = false) => (
    <Btn
      key={key}
      variant={danger ? "danger" : buttons.length ? "default" : "primary"}
      disabled={busy}
      onClick={onClick}
    >
      {label}
    </Btn>
  );
  if (canApprove && row.status === "REQUESTED")
    buttons.push(link("approve", "Approve", () => onDecision("approve")));
  if (canApprove && (row.status === "REQUESTED" || row.status === "APPROVED"))
    buttons.push(link("issue", "Hand over", () => onDecision("issue")));
  if (canApprove && row.status === "PENDING_REVIEW")
    buttons.push(
      link("review", "Confirm", () => onAction("review", "Confirm items taken", "Confirmed.")),
    );
  if (canApprove && ["REQUESTED", "APPROVED"].includes(row.status))
    buttons.push(
      link(
        "reject",
        "Reject",
        () => onAction("reject", "Reject store request", "Request rejected. No stock moved."),
        true,
      ),
    );
  if (canApprove && row.status === "PENDING_REVIEW")
    buttons.push(
      link(
        "reject",
        "Reject",
        () =>
          onAction(
            "reject",
            "Reject and put the stock back",
            "Rejected. The stock is back in the store and the expense is reversed.",
          ),
        true,
      ),
    );
  if (row.status === "REQUESTED" && (canApprove || (isRequester && canRequest)))
    buttons.push(
      link(
        "cancel",
        "Cancel",
        () => onAction("cancel", "Cancel store request", "Request cancelled."),
        true,
      ),
    );
  return buttons.length ? <div className="grid grid-cols-2 gap-2">{buttons}</div> : null;
}

type DraftLine = { key: string; itemId: string; quantity: string };

function IssueForm({
  kind,
  workspace,
  busy,
  problem,
  onCancel,
  onSubmit,
}: {
  kind: FormKind;
  workspace: Workspace;
  busy: boolean;
  problem: string;
  onCancel: () => void;
  onSubmit: (body: Record<string, unknown>) => Promise<void>;
}) {
  const departments = workspace.departments.length
    ? workspace.departments.map((row) => ({ value: `id:${row.id}`, label: row.name }))
    : defaultDepartments.map((row) => ({ value: `code:${row.code}`, label: row.name }));
  const [warehouseId, setWarehouseId] = useState(
    (workspace.warehouses.find((row) => row.location_type === "MAIN") ?? workspace.warehouses[0])
      ?.id ?? "",
  );
  const [department, setDepartment] = useState(departments[0]?.value ?? "");
  const [otherDepartment, setOtherDepartment] = useState("");
  const [reason, setReason] = useState(kind === "DIRECT" ? "Taken for service" : "");
  const [notes, setNotes] = useState("");
  const keyFor = useRequestKey();
  const [lines, setLines] = useState<DraftLine[]>([
    { key: crypto.randomUUID(), itemId: "", quantity: "" },
  ]);

  const balance = (itemId: string) =>
    workspace.balances.find((row) => row.warehouse_id === warehouseId && row.item_id === itemId);
  const estimated = lines.reduce((sum, line) => {
    const row = balance(line.itemId);
    return sum + Number(line.quantity || 0) * toMajor(Number(row?.average_unit_cost_minor ?? 0));
  }, 0);
  const chosen = lines.filter((line) => line.itemId);
  const duplicate = new Set(chosen.map((line) => line.itemId)).size !== chosen.length;
  const valid =
    !!warehouseId &&
    !!reason.trim() &&
    chosen.length > 0 &&
    !duplicate &&
    chosen.every((line) => Number(line.quantity) > 0) &&
    (department !== "other" || !!otherDepartment.trim());

  const departmentBody = () => {
    if (department.startsWith("id:")) return { departmentId: department.slice(3) };
    if (department.startsWith("code:")) {
      const code = department.slice(5);
      return {
        departmentCode: code,
        departmentName: defaultDepartments.find((row) => row.code === code)?.name ?? code,
      };
    }
    const name = otherDepartment.trim();
    return {
      departmentCode:
        name
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .slice(0, 40) || "OTHER",
      departmentName: name,
    };
  };

  const body = {
    warehouseId,
    ...departmentBody(),
    reason: reason.trim(),
    ...(notes.trim() ? { notes: notes.trim() } : {}),
    lines: chosen.map((line) => ({
      inventoryItemId: line.itemId,
      quantityMicro: typedAmount(line.quantity),
    })),
  };
  const change = (key: string, next: Partial<DraftLine>) =>
    setLines((current) =>
      current.map((entry) => (entry.key === key ? { ...entry, ...next } : entry)),
    );

  return (
    <FormDialog
      title={kind === "DIRECT" ? "Items already taken" : "Ask for items"}
      submit={kind === "DIRECT" ? "Save" : "Send"}
      busy={busy}
      problem={problem || (duplicate ? "Each item can be listed once." : "")}
      ready={valid}
      onClose={onCancel}
      onSubmit={() => void onSubmit({ ...body, idempotencyKey: keyFor(body) })}
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="From">
          <select
            className={fieldClass}
            value={warehouseId}
            onChange={(event) => setWarehouseId(event.target.value)}
          >
            {workspace.warehouses.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="For">
          <select
            className={fieldClass}
            value={department}
            onChange={(event) => setDepartment(event.target.value)}
          >
            {departments.map((row) => (
              <option key={row.value} value={row.value}>
                {row.label}
              </option>
            ))}
            <option value="other">Other…</option>
          </select>
        </Field>
      </div>
      {department === "other" && (
        <Field label="Which department?">
          <input
            className={fieldClass}
            value={otherDepartment}
            maxLength={60}
            onChange={(event) => setOtherDepartment(event.target.value)}
          />
        </Field>
      )}
      <div role="group" aria-label="Items" className="grid gap-2">
        <span className="text-[12px] font-semibold">Items</span>
        {lines.map((line, index) => {
          const held = balance(line.itemId)?.quantity_minor ?? 0;
          const unit = workspace.items.find((item) => item.id === line.itemId)?.unit_symbol;
          const over = Boolean(line.itemId) && (typedAmount(line.quantity) ?? 0) > held;
          return (
            <div key={line.key} className="grid gap-1">
              <div className="flex items-center gap-2">
                <select
                  aria-label={`Item ${index + 1}`}
                  className={fieldClass}
                  value={line.itemId}
                  onChange={(event) => change(line.key, { itemId: event.target.value })}
                >
                  <option value="">Choose</option>
                  {workspace.items.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} · {amount(balance(item.id)?.quantity_minor, item.unit_symbol)}{" "}
                      there
                    </option>
                  ))}
                </select>
                <input
                  aria-label={`Amount ${index + 1}`}
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={unit ?? "Amount"}
                  className={cn(fieldClass, "num w-24 shrink-0")}
                  value={line.quantity}
                  onChange={(event) => change(line.key, { quantity: event.target.value })}
                />
                {lines.length > 1 && (
                  <button
                    type="button"
                    aria-label={`Remove item ${index + 1}`}
                    className="grid h-11 w-8 shrink-0 place-items-center text-muted-foreground hover:text-danger sm:h-10"
                    onClick={() =>
                      setLines((current) => current.filter((entry) => entry.key !== line.key))
                    }
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </button>
                )}
              </div>
              {over && <p className="text-[12px] text-danger">More than is there.</p>}
            </div>
          );
        })}
        <Btn
          className="justify-self-start"
          disabled={lines.length >= 100}
          onClick={() =>
            setLines((current) => [
              ...current,
              { key: crypto.randomUUID(), itemId: "", quantity: "" },
            ])
          }
        >
          <Plus className="h-4 w-4" aria-hidden /> Add item
        </Btn>
      </div>
      <Field label="Why?">
        <input
          className={fieldClass}
          value={reason}
          maxLength={160}
          placeholder="Lunch prep, cleaning, event"
          onChange={(event) => setReason(event.target.value)}
        />
      </Field>
      <Field label="Note (optional)">
        <input
          className={fieldClass}
          value={notes}
          maxLength={500}
          onChange={(event) => setNotes(event.target.value)}
        />
      </Field>
      {estimated > 0 && (
        <p className="flex justify-between text-[13px]">
          <span className="text-muted-foreground">Cost about</span>
          <span className="num font-semibold">{formatMoney(estimated)}</span>
        </p>
      )}
      {kind === "DIRECT" && (
        <p className="text-[13px] text-muted-foreground">Stock goes down now.</p>
      )}
    </FormDialog>
  );
}

function DecisionForm({
  decision,
  busy,
  onCancel,
  onSubmit,
}: {
  decision: Decision;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (body: Record<string, unknown>) => Promise<void>;
}) {
  const { issue, action } = decision;
  const limitOf = (line: IssueLine) =>
    action === "issue"
      ? (line.approved_quantity_minor ?? line.requested_quantity_minor)
      : line.requested_quantity_minor;
  const [quantities, setQuantities] = useState<Record<string, string>>(() =>
    Object.fromEntries(issue.lines.map((line) => [line.id, String(limitOf(line) / 1_000_000)])),
  );
  const [reason, setReason] = useState(action === "approve" ? "Approved" : "");
  const parsed = issue.lines.map((line) => ({
    line,
    micro: Math.round(Number(quantities[line.id] || 0) * 1_000_000),
  }));
  const valid =
    parsed.every(({ line, micro }) => micro >= 0 && micro <= limitOf(line)) &&
    (action === "approve" ? !!reason.trim() : parsed.some(({ micro }) => micro > 0));

  return (
    <>
      <DialogHeader>
        <DialogTitle>{`${action === "issue" ? "Hand over to" : "Approve for"} ${issue.department_name}`}</DialogTitle>
        <DialogDescription>
          {action === "issue"
            ? "Stock goes down now."
            : "Change an amount to approve less. Stock goes down when the items are handed over."}
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-2">
        {parsed.map(({ line, micro }) => (
          <div key={line.id} className="grid items-center gap-2 md:grid-cols-[minmax(0,1fr)_160px]">
            <div className="text-[13px]">
              <span className="font-semibold">{line.item_name}</span>{" "}
              <span className="text-muted-foreground">
                asked {formatQuantity(line.requested_quantity_minor)} {line.unit_symbol ?? ""}
                {line.approved_quantity_minor !== null &&
                  `, approved ${formatQuantity(line.approved_quantity_minor)}`}
              </span>
            </div>
            <input
              className={cn(fieldClass, micro > limitOf(line) && "border-danger")}
              type="number"
              min="0"
              step="0.001"
              aria-label={`${line.item_name} quantity`}
              value={quantities[line.id] ?? ""}
              onChange={(event) =>
                setQuantities((current) => ({ ...current, [line.id]: event.target.value }))
              }
            />
          </div>
        ))}
        <Field label={action === "approve" ? "Approval note" : "Note (optional)"}>
          <input
            className={fieldClass}
            value={reason}
            maxLength={160}
            onChange={(event) => setReason(event.target.value)}
          />
        </Field>
      </div>
      <div className="flex justify-end gap-2 border-t border-border pt-3">
        <Btn onClick={onCancel}>Cancel</Btn>
        <Btn
          variant="primary"
          disabled={busy || !valid}
          onClick={() =>
            void onSubmit({
              ...(reason.trim() ? { reason: reason.trim() } : {}),
              lines: parsed.map(({ line, micro }) => ({ lineId: line.id, quantityMicro: micro })),
            })
          }
        >
          {action === "issue" ? "Hand over" : "Approve"}
        </Btn>
      </div>
    </>
  );
}

async function getJson<T>(path: string, headers: Record<string, string>) {
  const response = await fetch(path, { headers, signal: AbortSignal.timeout(15000) });
  const payload = (await response.json().catch(() => ({}))) as T & { message?: string };
  if (!response.ok) throw new Error(payload.message ?? "Store issues didn't load. Try again.");
  return payload;
}

function formatQuantity(value: number) {
  return (value / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 3 });
}
