import { ResponsiveTable } from "@/components/app/ResponsiveTable";
import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AppShell } from "@/components/app/AppShell";
import { Btn, InfoTip, Metric, Panel, PanelHead, Status, TD, TH } from "@/components/app/ui";
import { MarketplaceClosing } from "@/components/app/MarketplaceClosing";
import { ClosingReports } from "@/components/app/closing/ClosingReports";
import { DailyClosingPanel } from "@/components/app/DailyClosingPanel";
import { MonthClosePanel } from "@/finance/MonthClosePanel";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { FinanceFetchState, FinanceQuality, NeedsAttention } from "@/finance/finance-ui";
import {
  financeQueryRoot,
  useFinanceReport,
  type FinanceStatement,
} from "@/finance/use-finance-report";
import { humanize } from "@/finance/finance-labels";
import { useAppContext } from "@/lib/app-context";
import { useManagementIntelligence } from "@/management/use-management-intelligence";
import { permissions } from "@/platform/permissions";
import { canAccessPath, moduleDecision } from "@/platform/module-access-registry";
import { cn } from "@/lib/utils";
import { businessDateForTimestamp } from "@/lib/business-date";
import { formatMinor, sumMinor } from "@/payments/money";
import type { DayClose } from "@/payments/types";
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
  validateSearch: (search: Record<string, unknown>): { tab: Tab; date?: string } => ({
    tab: tabs.some((item) => item.id === search["tab"]) ? (search["tab"] as Tab) : "daily",
    // The day to open on the Daily tab, for links from the month's list of unclosed days.
    ...(typeof search["date"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(search["date"])
      ? { date: search["date"] }
      : {}),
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
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const [reviewRefresh, setReviewRefresh] = useState(0);
  const [dailyRefresh, setDailyRefresh] = useState(0);
  const [refreshError, setRefreshError] = useState(false);
  const { tab: requestedTab, date: requestedDate } = Route.useSearch();
  const navigate = useNavigate();
  // Payment and finance staff reach this page to close the day; the monthly, quarterly and
  // annual finance reviews stay with accounting access.
  const canReviewPeriods = moduleDecision(moduleAccess, "accounting")?.route === true;
  const visibleTabs = tabs.filter(
    (item) => canReviewPeriods || item.id === "daily" || item.id === "history",
  );
  const tab = visibleTabs.some((item) => item.id === requestedTab) ? requestedTab : "daily";
  const [date, setDate] = useState<string | undefined>(requestedDate);
  useEffect(() => {
    if (requestedDate) setDate(requestedDate);
  }, [requestedDate]);
  const showReadiness =
    tab === "daily" && !isAllBranches && hasPermission(permissions.managementView);
  const management = useManagementIntelligence(showReadiness);
  const readiness = management.control?.closeReadiness;
  // Refunds are already listed with what stops the close.
  const otherBlockers = (readiness?.blockers ?? []).filter((row) => row.code !== "PENDING_REFUND");
  const canDaily = canUseUnifiedDailyClose(moduleAccess, granted);
  const canReadHistory = canDaily && hasPermission(permissions.reconciliationView);
  const canMarketplace = hasPermission(permissions.financeView);
  const refresh = async () => {
    if (refreshing || isAllBranches) return;
    setRefreshing(true);
    setRefreshError(false);
    try {
      const reads: Promise<unknown>[] = [engine.syncFromBackend()];
      if (showReadiness) reads.push(management.refresh());
      if (tab === "daily" || tab === "history") {
        setDailyRefresh((value) => value + 1);
        reads.push(
          queryClient.refetchQueries({
            type: "active",
            queryKey: ["trading-report", activeTenantId, branchId],
          }),
        );
      } else if (canReadHistory) {
        if (tab === "monthly") setReviewRefresh((value) => value + 1);
        reads.push(
          queryClient.refetchQueries({
            type: "active",
            queryKey: [financeQueryRoot, activeTenantId, branchId, "statement"],
          }),
        );
      }
      await Promise.all(reads);
    } catch {
      setRefreshError(true);
    } finally {
      setRefreshing(false);
    }
  };
  const branch = platformState.branches.find(
    (item) => item.tenantId === activeTenantId && item.id === branchId,
  );
  const currentDate = businessDateForTimestamp(
    new Date(),
    branch?.timezone ?? timeZone,
    branchCutoffMinutes(branch),
  );
  return (
    <AppShell
      title="Period close"
      subtitle={branchLabel}
      actions={
        <Btn disabled={isAllBranches || refreshing} onClick={() => void refresh()}>
          {refreshing ? "Refreshing..." : "Refresh"}
        </Btn>
      }
    >
      {refreshError && <p role="alert">Closing data could not be refreshed. Try again.</p>}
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
          <PanelHead title="Select a branch" />
          <p className="p-4 text-sm text-muted-foreground">
            Pick one branch in the branch selector.
          </p>
        </Panel>
      ) : tab === "daily" ? (
        <div className="space-y-4">
          {canDaily ? (
            <DailyClosingPanel
              engine={engine}
              {...(date ? { selectedBusinessDate: date } : {})}
              onBusinessDateChange={setDate}
              refreshVersion={dailyRefresh}
              otherChecks={
                management.status === "ready" && readiness && otherBlockers.length
                  ? {
                      businessDate: readiness.businessDate,
                      content: <NeedsAttention blockers={otherBlockers} empty="" />,
                    }
                  : undefined
              }
            />
          ) : (
            <>
              <Panel>
                <PanelHead title="Daily closing" />
                <p className="p-4 text-sm text-muted-foreground">
                  Your current access does not include the daily closing workspace.
                </p>
              </Panel>
              {canMarketplace && (
                <Panel>
                  <MarketplaceClosing engine={engine} />
                </Panel>
              )}
            </>
          )}
        </div>
      ) : !canReadHistory ? (
        <Panel>
          <PanelHead title="Closing reports unavailable" />
          <p className="p-4 text-sm text-muted-foreground">You don&apos;t have access.</p>
        </Panel>
      ) : tab === "history" ? (
        <Panel>
          <PanelHead title="Closing history" />
          <ClosingHistory
            days={(engine.state.paymentOperations?.dayCloses ?? []).filter(
              (day) => day.tenantId === activeTenantId && day.branchId === branchId,
            )}
          />
        </Panel>
      ) : (
        <PeriodReview
          kind={tab}
          currentDate={currentDate}
          engine={engine}
          reviewRefresh={reviewRefresh}
        />
      )}
    </AppShell>
  );
}

function ClosingHistory({ days }: { days: DayClose[] }) {
  const [notice, setNotice] = useState("");
  return (
    <section aria-label="Closing history">
      {notice && (
        <p role="status" className="px-4 pt-4 text-sm">
          {notice}
        </p>
      )}
      <ClosingReports days={days} onNotice={setNotice} />
    </section>
  );
}

function PeriodReview({
  kind,
  currentDate,
  engine,
  reviewRefresh,
}: {
  reviewRefresh: number;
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
        <PanelHead title={`${label} review`} />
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
          {kind === "monthly" ? (
            <MonthClosePanel key={month} month={month} refreshVersion={reviewRefresh} />
          ) : (
            <div className="flex items-center gap-1.5 text-sm">
              <Link to="/period-close" search={{ tab: "monthly" }} className="text-primary">
                Close each month on the Monthly tab
              </Link>
              <InfoTip label={`How is a ${kind === "quarterly" ? "quarter" : "year"} closed?`}>
                A {kind === "quarterly" ? "quarter" : "year"} is closed when every month in it is
                closed. Months close in order, each once its days are closed and its books balance.
              </InfoTip>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Metric label="Days closed" value={snapshots.length} />
            <Metric label="Days reopened or not finished" value={days.length - snapshots.length} />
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
        </div>
      </Panel>
      <Panel>
        <PanelHead title="Financial statement" />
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
          <ResponsiveTable aria-label="Daily closings in this period" className="w-full">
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
                  <TD>
                    <Link
                      to="/period-close"
                      search={{ tab: "daily", date: day.businessDate }}
                      className="font-semibold text-primary"
                    >
                      {day.businessDate}
                    </Link>
                  </TD>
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
          </ResponsiveTable>
        </div>
      </Panel>
      <Panel>
        <PanelHead title="Review financial controls" />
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
