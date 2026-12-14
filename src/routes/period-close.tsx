import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { Btn, InfoTip, Metric, Panel, PanelHead, Status, TD, TH } from "@/components/app/ui";
import { MarketplaceClosing } from "@/components/app/MarketplaceClosing";
import { DailyClosingPanel } from "@/components/app/DailyClosingPanel";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { FinanceFetchState, FinanceQuality, NeedsAttention } from "@/finance/finance-ui";
import { useFinanceReport, type FinanceStatement } from "@/finance/use-finance-report";
import { humanize } from "@/finance/finance-labels";
import { useAppContext } from "@/lib/app-context";
import { ManagementReadModelState } from "@/management/ui";
import { useManagementIntelligence } from "@/management/use-management-intelligence";
import { permissions } from "@/platform/permissions";
import { canAccessPath, moduleDecision } from "@/platform/module-access-registry";
import { cn } from "@/lib/utils";
import { businessDateForTimestamp } from "@/lib/business-date";
import { formatMinor, sumMinor } from "@/payments/money";
import {
  canUseUnifiedDailyClose,
  confirmedDailySnapshots,
  reviewPeriodBounds,
  scopedClosingDays,
  type PeriodReviewKind,
} from "@/finance/period-close-review";

const tabs = [
  { id: "daily", label: "Daily" },
  { id: "monthly", label: "Monthly" },
  { id: "quarterly", label: "Quarterly" },
  { id: "annual", label: "Annual" },
  { id: "history", label: "History" },
] as const;
type Tab = (typeof tabs)[number]["id"];

export const Route = createFileRoute("/period-close")({
  validateSearch: (search: Record<string, unknown>): { tab: Tab } => ({
    tab: tabs.some((item) => item.id === search["tab"]) ? (search["tab"] as Tab) : "daily",
  }),
  head: () => ({ meta: [{ title: "Period Close - Seramet" }] }),
  component: PeriodClose,
});

function PeriodClose() {
  const { activeTenantId, branchId, currentUser, isAllBranches } = useAppContext();
  return (
    <PeriodCloseWorkspace
      key={`${activeTenantId}:${branchId}:${currentUser.id}:${isAllBranches}`}
    />
  );
}

function PeriodCloseWorkspace() {
  const {
    branchLabel,
    branchId,
    activeTenantId,
    platformState,
    hasPermission,
    permissions: granted,
    moduleAccess,
    isAllBranches,
    timeZone,
  } = useAppContext();
  const engine = useTransactionEngine();
  const { tab: requestedTab } = Route.useSearch();
  const navigate = useNavigate();
  // Payment and finance staff reach this page to close the day; the monthly, quarterly and
  // annual finance reviews stay with accounting access.
  const canReviewPeriods = moduleDecision(moduleAccess, "accounting")?.route === true;
  const visibleTabs = tabs.filter(
    (item) => canReviewPeriods || item.id === "daily" || item.id === "history",
  );
  const tab = visibleTabs.some((item) => item.id === requestedTab) ? requestedTab : "daily";
  const [date, setDate] = useState<string>();
  const management = useManagementIntelligence();
  const readiness = management.control?.closeReadiness;
  const canDaily = canUseUnifiedDailyClose(moduleAccess, granted);
  const canReadHistory = canDaily && hasPermission(permissions.reconciliationView);
  const canMarketplace = hasPermission(permissions.financeView);
  const branch = platformState.branches.find(
    (item) => item.tenantId === activeTenantId && item.id === branchId,
  );
  const currentDate = businessDateForTimestamp(
    new Date(),
    branch?.timezone ?? timeZone,
    Number(branch?.metadata["businessDayCutoffMinutes"] ?? 0),
  );
  const deliveryProviders = new Set(
    platformState.providers
      .filter((provider) => provider.category === "DELIVERY")
      .map((provider) => provider.id),
  );
  const connections = platformState.connections.filter(
    (connection) =>
      connection.tenantId === activeTenantId &&
      (!connection.branchId || connection.branchId === branchId) &&
      deliveryProviders.has(connection.providerId),
  );
  return (
    <AppShell
      title="Period close"
      subtitle={branchLabel}
      actions={
        <Btn
          onClick={() => {
            void management.refresh();
            void engine.syncFromBackend().catch(() => undefined);
          }}
        >
          Refresh
        </Btn>
      }
    >
      <div role="tablist" aria-label="Closing periods" className="mb-4 flex gap-1 overflow-x-auto">
        {visibleTabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => void navigate({ to: "/period-close", search: { tab: item.id } })}
            className={cn(
              "h-9 shrink-0 rounded-md px-3 text-[12px] font-semibold",
              tab === item.id ? "bg-primary text-primary-foreground" : "hover:bg-secondary",
            )}
          >
            {item.label}
          </button>
        ))}
      </div>
      {isAllBranches ? (
        <Panel>
          <PanelHead
            title="Select a branch"
            info="Closing and report reviews are branch-specific. No business day can be closed in all-branches scope."
          />
          <p className="p-4 text-sm text-muted-foreground">
            Pick one branch in the branch selector.
          </p>
        </Panel>
      ) : tab === "daily" ? (
        <div className="space-y-4">
          <ManagementReadModelState
            status={management.status}
            error={management.error}
            empty={!readiness}
          />
          {management.status === "ready" &&
            readiness &&
            (!date || date === readiness.businessDate) && (
              <>
                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                  <Metric label="Business date" value={readiness.businessDate} />
                  <Metric label="Must fix" value={readiness.blockerCount} invert />
                  <Metric label="Should review" value={readiness.warningCount} invert />
                  <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
                    <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                      Readiness
                    </div>
                    <div className="mt-2">
                      <Status>{humanize(readiness.status)}</Status>
                    </div>
                  </div>
                </div>
                <Panel>
                  <PanelHead
                    title="Before closing"
                    info="Current business-day checks. The closing engine makes the final decision."
                  />
                  <NeedsAttention
                    blockers={readiness.blockers}
                    empty="No reported blockers. Review the closing details before confirming."
                  />
                </Panel>
              </>
            )}
          {canDaily ? (
            <Panel>
              <PanelHead
                title="Daily closing"
                info="Cashier shifts, reconciliation and confirmation."
              />
              <DailyClosingPanel
                engine={engine}
                selectedBusinessDate={date}
                onBusinessDateChange={setDate}
              />
            </Panel>
          ) : (
            <Panel>
              <PanelHead title="Daily closing" />
              <p className="p-4 text-sm text-muted-foreground">
                Your current access does not include the daily closing workspace.
              </p>
            </Panel>
          )}
          {canMarketplace && (!canDaily || date) && (
            <Panel className="p-4">
              <MarketplaceClosing
                engine={engine}
                connections={connections}
                businessDate={canDaily ? date : undefined}
              />
            </Panel>
          )}
        </div>
      ) : !canReadHistory ? (
        <Panel>
          <PanelHead
            title="Closing reports unavailable"
            info="Reconciliation viewing permission and existing daily closing access are required."
          />
          <p className="p-4 text-sm text-muted-foreground">You don&apos;t have access.</p>
        </Panel>
      ) : tab === "history" ? (
        <Panel>
          <PanelHead
            title="Closing history"
            info="Saved daily report revisions and delivery status."
          />
          <DailyClosingPanel engine={engine} historyOnly />
        </Panel>
      ) : (
        <PeriodReview kind={tab} currentDate={currentDate} engine={engine} />
      )}
    </AppShell>
  );
}

function PeriodReview({
  kind,
  currentDate,
  engine,
}: {
  kind: PeriodReviewKind;
  currentDate: string;
  engine: ReturnType<typeof useTransactionEngine>;
}) {
  const { activeTenantId, branchId, moduleAccess } = useAppContext();
  const [month, setMonth] = useState(currentDate.slice(0, 7));
  const bounds = reviewPeriodBounds(kind, month);
  const reportEnd = bounds && bounds.end < currentDate ? bounds.end : currentDate;
  const report = useFinanceReport<FinanceStatement>("statement", bounds?.start ?? "", reportEnd, {
    enabled: Boolean(bounds && bounds.start <= reportEnd),
  });
  const statement = report.report;
  const scopedStatement =
    statement &&
    statement.scope.from === bounds?.start &&
    statement.scope.to === reportEnd &&
    statement.scope.branchIds.length === 1 &&
    statement.scope.branchIds[0] === branchId
      ? statement
      : null;
  const days =
    bounds && engine.state.tenantId === activeTenantId
      ? scopedClosingDays(
          engine.state.paymentOperations?.dayCloses ?? [],
          activeTenantId,
          branchId,
          bounds,
        )
      : [];
  const snapshots = confirmedDailySnapshots(days);
  const currencies = [...new Set(snapshots.map((snapshot) => snapshot.currency))];
  const label = kind === "monthly" ? "Monthly" : kind === "quarterly" ? "Quarterly" : "Annual";
  return (
    <div className="space-y-4">
      <Panel>
        <PanelHead
          title={`${label} review`}
          sub="View only"
          info="Built from saved daily closings. Calendar periods only. These figures cover confirmed daily report snapshots, not all financial activity. Missing dates do not establish whether the branch traded."
        />
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-end gap-3">
            <label className="grid gap-1 text-sm">
              {kind === "monthly"
                ? "Month"
                : kind === "quarterly"
                  ? "Month within quarter"
                  : "Month within year"}
              <input
                type="month"
                aria-label="Review month"
                value={month}
                max={currentDate.slice(0, 7)}
                onChange={(event) => setMonth(event.target.value)}
                className="h-9 rounded-md border border-border bg-card px-3"
              />
            </label>
            {bounds && (
              <Status>
                {bounds.start} to {bounds.end}
              </Status>
            )}
          </div>

          {engine.backendStatus !== "synced" && (
            <p role="status" className="text-sm text-muted-foreground">
              The latest server state is unavailable. Review may be incomplete.
            </p>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Metric label="Confirmed daily reports" value={snapshots.length} />
            <Metric label="Other closing records" value={days.length - snapshots.length} />
          </div>
          {currencies.map((currency) => {
            const rows = snapshots.filter((snapshot) => snapshot.currency === currency);
            return (
              <div key={currency} className="grid grid-cols-2 gap-3">
                <Metric
                  label={`Invoiced in saved days (${currency})`}
                  value={formatMinor(sumMinor(rows.map((row) => row.invoicedMinor)), currency)}
                />
                <Metric
                  label={`Collected in saved days (${currency})`}
                  value={formatMinor(sumMinor(rows.map((row) => row.collectedMinor)), currency)}
                />
              </div>
            );
          })}
          <div className="flex items-center gap-1.5">
            <Btn disabled>Finalize {label.toLowerCase()} period</Btn>
            <InfoTip label="Why is this off?">
              Period finalisation and accounting locks are not available until independently
              verified. No financial records will be changed from this review.
            </InfoTip>
          </div>
        </div>
      </Panel>
      <Panel>
        <PanelHead
          title="Financial statement"
          info="Posted accounting records for the selected period, through the current business date."
        />
        <div className="space-y-3 p-4">
          {bounds && bounds.start <= reportEnd ? (
            <FinanceFetchState status={report.status} error={report.error} retry={report.refresh} />
          ) : (
            <p className="text-sm text-muted-foreground">
              Choose a valid elapsed or current period.
            </p>
          )}
          {scopedStatement && (
            <>
              <FinanceQuality quality={scopedStatement.quality} issues={scopedStatement.issues} />
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
                <Metric
                  label="Income"
                  value={formatMinor(
                    scopedStatement.incomeStatement.incomeMinor,
                    scopedStatement.scope.currency,
                  )}
                />
                <Metric
                  label="Expenses"
                  value={formatMinor(
                    scopedStatement.incomeStatement.expenseMinor,
                    scopedStatement.scope.currency,
                  )}
                />
                <Metric
                  label="Net result"
                  value={formatMinor(
                    scopedStatement.incomeStatement.netResultMinor,
                    scopedStatement.scope.currency,
                  )}
                />
              </div>
              <p className="text-sm text-muted-foreground">
                Report dates: {scopedStatement.scope.from} to {scopedStatement.scope.to}. This is a
                live statement, not a finalized period.
              </p>
            </>
          )}
          {report.status === "ready" && !scopedStatement && (
            <p role="status" className="text-sm text-muted-foreground">
              The returned statement does not match this branch and date range.
            </p>
          )}
        </div>
      </Panel>
      <Panel>
        <PanelHead title="Daily closings" sub="Latest status of recorded business dates" />
        <div className="overflow-x-auto">
          <table aria-label="Daily closings in this period" className="w-full">
            <thead>
              <tr>
                <TH>Business date</TH>
                <TH>Status</TH>
                <TH>Report revision</TH>
              </tr>
            </thead>
            <tbody>
              {days.map((day) => (
                <tr key={day.id}>
                  <TD>{day.businessDate}</TD>
                  <TD>
                    <Status>{humanize(day.status)}</Status>
                  </TD>
                  <TD>{day.snapshot?.revision ?? "—"}</TD>
                </tr>
              ))}
              {!days.length && (
                <tr>
                  <TD colSpan={3}>No closing records in this period.</TD>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Panel>
      <Panel>
        <PanelHead
          title="Review financial controls"
          info="Open existing authorised financial workspaces."
        />
        <div className="flex flex-wrap gap-3 p-4 text-sm">
          {canAccessPath(moduleAccess, "/statements") && (
            <Link to="/statements" search={{ tab: "profit-loss" }} className="text-primary">
              Financial statements
            </Link>
          )}
          {canAccessPath(moduleAccess, "/payment-control") && (
            <Link to="/payment-control" search={{ tab: "bank" }} className="text-primary">
              Bank reconciliation
            </Link>
          )}
          {canAccessPath(moduleAccess, "/payment-control") && (
            <Link to="/payment-control" search={{ tab: "settlements" }} className="text-primary">
              Marketplace settlements
            </Link>
          )}
          {canAccessPath(moduleAccess, "/receivables") && (
            <Link to="/receivables" className="text-primary">
              Receivables
            </Link>
          )}
          {canAccessPath(moduleAccess, "/payables") && (
            <Link to="/payables" className="text-primary">
              Payables
            </Link>
          )}
          {canAccessPath(moduleAccess, "/general-ledger") && (
            <Link to="/general-ledger" className="text-primary">
              General ledger
            </Link>
          )}
          <Link to="/period-close" search={{ tab: "history" }} className="text-primary">
            Closing history
          </Link>
        </div>
      </Panel>
    </div>
  );
}
