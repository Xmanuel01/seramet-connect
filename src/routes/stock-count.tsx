import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { useReasonPrompt } from "@/components/app/ReasonDialog";
import { TotalsStrip } from "@/components/app/page-parts";
import { RecordFacts, RecordList } from "@/components/app/RecordList";
import { Btn, LoadingRecords, Status } from "@/components/app/ui";
import { useQuietRefresh } from "@/hooks/use-quiet-refresh";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { CountSheet } from "@/inventory/CountSheet";
import {
  Field,
  FormDialog,
  PageNote,
  fieldClass,
  openStores,
  useAction,
  useBranchNames,
  useRequestKey,
} from "@/inventory/inventory-ui";
import { amount, countReasons, reasonWords, whenWords } from "@/inventory/inventory-words";
import { useInventoryControlCentre } from "@/inventory/use-inventory-control-centre";
import { useStockCounts, type CountDetail, type CountSummary } from "@/inventory/use-stock-counts";
import { useAppContext } from "@/lib/app-context";
import { formatMoney, toMajor } from "@/lib/currency";
import { permissions } from "@/platform/permissions";

export const Route = createFileRoute("/stock-count")({
  validateSearch: (search: Record<string, unknown>): { count?: string } =>
    typeof search.count === "string" && search.count ? { count: search.count } : {},
  head: () => ({
    meta: [
      { title: "Stock counts - Seramet" },
      {
        name: "description",
        content: "Count what is in a store, then have someone approve the corrections.",
      },
    ],
  }),
  component: StockCounts,
});

const counting = (row: { status: string }) => ["DRAFT", "COUNTING"].includes(row.status);
const waiting = (row: { status: string }) => ["SUBMITTED", "REVIEW"].includes(row.status);

function CountStatus({ row }: { row: { status: string } }) {
  const [label, tone] = counting(row)
    ? ["Counting", "bg-info-soft text-info"]
    : waiting(row)
      ? ["To approve", "bg-warning-soft text-warning"]
      : row.status === "POSTED"
        ? ["Done", "bg-success-soft text-success"]
        : ["Cancelled", "bg-secondary text-muted-foreground"];
  return <Status className={tone}>{label}</Status>;
}

function StockCounts() {
  const { branchId, hasPermission, isAllBranches } = useAppContext();
  const branchName = useBranchNames();
  const navigate = useNavigate({ from: "/stock-count" });
  const { count: countId = "" } = Route.useSearch();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const control = useInventoryControlCentre(authoritative);
  const stock = useStockCounts(
    authoritative,
    control.data.map((branch) => branch.branchId).join("|"),
    control.headers,
  );
  useQuietRefresh(stock.refresh, authoritative);
  const action = useAction();
  const [openId, setOpenId] = useState("");
  const [detail, setDetail] = useState<CountDetail | null>(null);
  const [starting, setStarting] = useState(false);
  const [askReason, reasonDialog] = useReasonPrompt();
  const mayCount = authoritative && hasPermission(permissions.inventoryCount);
  const mayApprove = authoritative && hasPermission(permissions.inventoryCountApprove);

  const readDetail = stock.detail;
  const openStatus = stock.counts.find((row) => row.id === openId)?.status;
  const { setProblem } = action;
  useEffect(() => {
    setDetail(null);
    if (!openId) return;
    let current = true;
    readDetail(openId).then(
      (next) => current && setDetail(next),
      (error: Error) => current && setProblem(error.message),
    );
    return () => {
      current = false;
    };
  }, [openId, openStatus, readDetail, setProblem]);

  const progress = (row: CountSummary) =>
    counting(row)
      ? `${row.counted_count} of ${row.item_count} counted`
      : row.variance_count === null
        ? ""
        : row.variance_count === 0
          ? "All match"
          : `${row.variance_count} ${row.variance_count === 1 ? "differs" : "differ"}`;
  const change = (minor: number | null) =>
    minor ? `${minor > 0 ? "+" : ""}${formatMoney(toMajor(minor))}` : "";
  const loading =
    stock.status === "error" || control.status === "error" ? "failed" : stock.status === "loading";
  const openCount = (id: string) => void navigate({ search: { count: id } });

  const approve = async (row: CountSummary, shown: CountDetail) => {
    const unexplained = shown.lines.some(
      (line) => Number(line.variance_quantity_minor ?? 0) !== 0 && !line.reason?.trim(),
    );
    // The server wants a reason for differences that nobody explained.
    const reason = unexplained
      ? await askReason({
          title: "Why do they differ?",
          suggestions: ["Counted again, it is right", "Not recorded at the time"],
          confirmLabel: "Approve",
        })
      : "";
    if (reason === null) return;
    await action.run(
      () => stock.send(`${encodeURIComponent(row.id)}/approve`, reason ? { reason } : {}),
      "Approved. Stock is updated.",
    );
  };
  const reject = async (row: CountSummary) => {
    const reason = await askReason({
      title: `Reject the ${row.warehouse_name} count?`,
      description: "Stock stays as it was. Start a new count to count again.",
      confirmLabel: "Reject",
      destructive: true,
    });
    if (!reason) return;
    await action.run(
      () => stock.send(`${encodeURIComponent(row.id)}/cancel`, { reason }),
      "Rejected. Stock stays as it was.",
    );
  };

  if (countId)
    return (
      <AppShell title="Stock count">
        <CountSheet
          key={countId}
          id={countId}
          stock={stock}
          ready={authoritative}
          mayCount={mayCount}
          onDone={(message) => {
            action.clear();
            if (message) action.setNotice(message);
            void navigate({ search: {} });
          }}
        />
      </AppShell>
    );

  const stores = openStores(control.data.find((row) => row.branchId === branchId)?.warehouses);
  return (
    <AppShell title="Stock counts">
      {reasonDialog}
      <div className="grid gap-3">
        <TotalsStrip
          items={[
            {
              label: "Not finished",
              value: stock.counts.filter(counting).length,
              warn: stock.counts.some(counting),
            },
            {
              label: "To approve",
              value: stock.counts.filter(waiting).length,
              warn: stock.counts.some(waiting),
            },
            {
              label: "Changed by counts",
              value:
                change(
                  stock.counts
                    .filter((row) => row.status === "POSTED")
                    .reduce((sum, row) => sum + Number(row.variance_value_minor ?? 0), 0),
                ) || formatMoney(0),
            },
          ]}
          loading={loading}
        />
        {mayCount && (
          <Btn
            variant="primary"
            className="sm:justify-self-start"
            disabled={control.status !== "ready" || isAllBranches}
            onClick={() => {
              action.clear();
              setStarting(true);
            }}
          >
            Start count
          </Btn>
        )}
        <PageNote>
          {action.notice ||
            action.problem ||
            control.error ||
            (isAllBranches ? "Choose one branch to start a count." : "")}
        </PageNote>
        <RecordList
          label="Stock counts"
          one="count"
          rows={stock.counts}
          name={(row) => row.warehouse_name}
          nameLabel="Store"
          openId={openId}
          onOpen={(id) => {
            action.clear();
            const row = stock.counts.find((candidate) => candidate.id === id);
            if (row && counting(row)) openCount(id);
            else setOpenId(id);
          }}
          columns={[
            {
              label: "Day",
              cell: (row) => whenWords(row.business_date),
              className: "text-muted-foreground",
            },
            ...(isAllBranches
              ? [{ label: "Branch", cell: (row: CountSummary) => branchName(row.branch_id) }]
              : []),
            { label: "Counted", cell: progress },
            { label: "Difference", right: true, cell: (row) => change(row.variance_value_minor) },
            { label: "Status", cell: (row) => <CountStatus row={row} /> },
          ]}
          phone={(row) => ({
            title: row.warehouse_name,
            sub: [
              whenWords(row.business_date),
              isAllBranches && branchName(row.branch_id),
              progress(row),
            ]
              .filter(Boolean)
              .join(" · "),
            amount: change(row.variance_value_minor),
            status: <CountStatus row={row} />,
          })}
          heading={(row) => ({
            title: row.warehouse_name,
            description: whenWords(row.business_date),
          })}
          emptyText="No stock counts yet."
          loading={loading}
          notice={action.notice || action.problem}
          details={(row) =>
            detail?.session.id === row.id ? (
              <Differences detail={detail} change={change} />
            ) : (
              <LoadingRecords failed={Boolean(action.problem)} />
            )
          }
          actions={(row) =>
            waiting(row) && mayApprove && detail?.session.id === row.id ? (
              <div className="grid grid-cols-2 gap-2">
                <Btn
                  variant="primary"
                  disabled={action.busy}
                  onClick={() => void approve(row, detail)}
                >
                  Approve
                </Btn>
                <Btn variant="danger" disabled={action.busy} onClick={() => void reject(row)}>
                  Reject
                </Btn>
              </div>
            ) : waiting(row) && !mayApprove ? (
              <p className="text-[13px] text-muted-foreground">Waiting for a manager to approve.</p>
            ) : null
          }
        />
      </div>
      {starting && (
        <StartCount
          stores={stores}
          busy={action.busy}
          problem={action.problem}
          onClose={() => setStarting(false)}
          onStart={async (body) => {
            let id = "";
            const started = await action.run(async () => {
              const answer = await stock.send("start", { branchId, ...body });
              id = answer.count?.id ?? "";
            }, "Count started.");
            if (!started) return;
            setStarting(false);
            if (id) openCount(id);
          }}
        />
      )}
    </AppShell>
  );
}

/** Only what differs; the rest is one line. */
function Differences({
  detail,
  change,
}: {
  detail: CountDetail;
  change: (minor: number | null) => string;
}) {
  const differ = detail.lines.filter((line) => Number(line.variance_quantity_minor ?? 0) !== 0);
  const match = detail.lines.length - differ.length;
  const total = differ.reduce((sum, line) => sum + Number(line.variance_value_minor ?? 0), 0);
  return (
    <div className="grid gap-3 text-[13px]">
      <ul aria-label="Differences" className="divide-y divide-border border-y border-border">
        {differ.map((line) => (
          <li key={line.id} className="flex justify-between gap-3 py-2">
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-semibold">{line.name}</span>
              <span className="block text-[12px] text-muted-foreground">
                {[
                  `${amount(line.counted_quantity_minor, line.unit_symbol)}, expected ${amount(line.expected_quantity_minor)}`,
                  reasonWords(countReasons, line.reason),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </span>
            <span className="num shrink-0 font-semibold">{change(line.variance_value_minor)}</span>
          </li>
        ))}
        {match > 0 && (
          <li className="py-2 text-muted-foreground">
            {differ.length
              ? `${match} ${match === 1 ? "other matches" : "others match"}`
              : "All match"}
          </li>
        )}
      </ul>
      <RecordFacts
        facts={[
          ["Difference", total ? change(total) : undefined],
          ["Approved because", detail.session.approval_reason ?? undefined],
          ["Cancelled because", detail.session.cancellation_reason ?? undefined],
        ]}
      />
    </div>
  );
}

function StartCount({
  stores,
  busy,
  problem,
  onClose,
  onStart,
}: {
  stores: { id: string; name: string }[];
  busy: boolean;
  problem: string;
  onClose: () => void;
  onStart: (body: object) => Promise<void>;
}) {
  const keyFor = useRequestKey();
  const [storeId, setStoreId] = useState(stores[0]?.id ?? "");
  const [blindCount, setBlindCount] = useState(true);
  return (
    <FormDialog
      title="Start a count"
      submit="Start"
      busy={busy}
      problem={problem}
      ready={Boolean(storeId)}
      onClose={onClose}
      onSubmit={() => {
        const body = { warehouseId: storeId, blindCount };
        void onStart({ ...body, idempotencyKey: keyFor(body) });
      }}
    >
      <Field label="Store">
        <select
          className={fieldClass}
          value={storeId}
          onChange={(event) => setStoreId(event.target.value)}
        >
          {!stores.length && <option value="">No stores yet</option>}
          {stores.map((store) => (
            <option key={store.id} value={store.id}>
              {store.name}
            </option>
          ))}
        </select>
      </Field>
      <label className="flex min-h-11 items-center gap-2 text-[13px]">
        <input
          type="checkbox"
          checked={blindCount}
          onChange={(event) => setBlindCount(event.target.checked)}
          className="h-5 w-5 shrink-0 accent-primary"
        />
        Hide expected amounts while counting
      </label>
    </FormDialog>
  );
}
