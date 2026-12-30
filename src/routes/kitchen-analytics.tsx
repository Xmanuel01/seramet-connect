import { ResponsiveTable } from "@/components/app/ResponsiveTable";
import { createFileRoute } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip } from "@/components/app/page-parts";
import { Btn, Panel, PanelHead, Status, TD, TH } from "@/components/app/ui";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { type KitchenAnalyticsPeriod, useKitchenAnalytics } from "@/kitchen/use-kitchen-analytics";
import { useAppContext } from "@/lib/app-context";
import { formatFilterDate } from "@/lib/date-filters";
import { formatDuration } from "@/management/ui";

export const Route = createFileRoute("/kitchen-analytics")({
  head: () => ({
    meta: [
      { title: "Kitchen Analytics - Seramet" },
      {
        name: "description",
        content: "How fast the kitchen works, what runs late and what is holding prep up.",
      },
    ],
  }),
  component: KitchenAnalytics,
});

function KitchenAnalytics() {
  const { activeTenantId, branchId, currentUser, isAllBranches } = useAppContext();
  return (
    <KitchenAnalyticsWorkspace
      key={`${activeTenantId}:${branchId}:${currentUser.id}:${isAllBranches}`}
    />
  );
}

function KitchenAnalyticsWorkspace() {
  const { branchLabel, isAllBranches } = useAppContext();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const [allNumbers, setAllNumbers] = useState(false);
  const [periodDays, setPeriodDays] = useState<KitchenAnalyticsPeriod>(7);
  const analytics = useKitchenAnalytics(authoritative && !isAllBranches, periodDays);
  const overview = analytics.overview?.periodDays === periodDays ? analytics.overview : null;

  return (
    <AppShell
      title="Kitchen analytics"
      subtitle={
        overview
          ? `${formatFilterDate(overview.periodStart, overview.periodEnd)}${
              overview.periodStart === overview.periodEnd ? "" : " to today"
            } · ${branchLabel}`
          : branchLabel
      }
      actions={
        <>
          <div className="flex rounded-md border border-border bg-card p-0.5">
            {[1, 7, 30].map((days) => (
              <button
                key={days}
                type="button"
                aria-pressed={periodDays === days}
                onClick={() => setPeriodDays(days as KitchenAnalyticsPeriod)}
                className={
                  "min-h-10 rounded px-3 text-[13px] font-semibold md:min-h-8 " +
                  (periodDays === days
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:bg-secondary")
                }
              >
                {days === 1 ? "Today" : days + " days"}
              </button>
            ))}
          </div>
          <Btn
            disabled={!authoritative || isAllBranches || analytics.status === "loading"}
            onClick={() => void analytics.refresh()}
          >
            <RefreshCw className="h-4 w-4" /> Refresh
          </Btn>
        </>
      }
    >
      {(analytics.error || !authoritative || isAllBranches) && (
        <div className="mb-4 rounded-md border border-border bg-secondary/50 px-3 py-2 text-[12px] text-muted-foreground">
          {analytics.error ||
            (!authoritative
              ? "Can't reach Seramet right now. Check your connection, then refresh."
              : "Choose one branch at the top of the page first.")}
        </div>
      )}

      {analytics.status === "loading" && !overview ? (
        <Panel>
          <div className="p-10 text-center text-[12px] text-muted-foreground">Loading…</div>
        </Panel>
      ) : null}

      {overview ? (
        <>
          <TotalsStrip
            items={[
              { label: "Kitchen orders", value: overview.summary.ticketCount },
              {
                label: "Finished",
                value: share(overview.summary.ticketCount, overview.summary.completionBps),
              },
              {
                label: "Late",
                value: overview.summary.ticketCount
                  ? `${overview.summary.lateCount} (${percentage(overview.summary.lateBps)}%)`
                  : "—",
                warn: overview.summary.lateCount > 0,
              },
              { label: "Average cooking time", value: duration(overview.summary.averagePrepMs) },
              {
                label: "Prep done",
                value: share(
                  overview.prep.taskCount - overview.prep.dismissedCount,
                  overview.prep.completionBps,
                ),
              },
              {
                label: "Recipes with no method",
                value: overview.cookbook.missingCount,
                warn: overview.cookbook.missingCount > 0,
              },
              ...(allNumbers
                ? [
                    {
                      label: "Prep waiting for approval",
                      value: overview.prep.awaitingApprovalCount,
                    },
                    { label: "Production finished", value: overview.production.completedCount },
                    { label: "Production cancelled", value: overview.production.cancelledCount },
                    {
                      label: "Made, against plan",
                      value: formatBps(overview.production.averageYieldVarianceBps),
                    },
                    {
                      label: "Made over 5% too little",
                      value: overview.production.belowTargetCount,
                      warn: overview.production.belowTargetCount > 0,
                    },
                    { label: "Recipes in use", value: overview.cookbook.recipeCount },
                  ]
                : []),
            ]}
          />
          <button
            type="button"
            aria-expanded={allNumbers}
            onClick={() => setAllNumbers((shown) => !shown)}
            className="mt-1 min-h-11 text-[13px] font-semibold text-primary underline-offset-2 hover:underline md:min-h-9"
          >
            {allNumbers ? "Fewer numbers" : "All numbers"}
          </button>

          <Panel className="mt-2">
            <PanelHead title="Today's prep that is held up" />
            {overview.currentPrep.blockers.length ? (
              <ul className="divide-y divide-border">
                {overview.currentPrep.blockers.map((blocker) => (
                  <li key={blocker.id} className="flex items-start justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold">{blocker.recipeName}</div>
                      <div className="mt-0.5 text-[12px] text-muted-foreground">
                        {blocker.reasons.map(formatRisk).join(" · ")}
                      </div>
                    </div>
                    <Status>{blocker.status}</Status>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-4 py-3 text-[13px] text-muted-foreground">
                Nothing is holding up today's prep.
              </p>
            )}
          </Panel>

          <div className="mt-4 grid items-start gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <Panel className="overflow-x-auto">
              <PanelHead title="By station" />
              <ResponsiveTable
                className="w-full min-w-[560px]"
                phoneRow={{ end: 1, under: [2, 3] }}
              >
                <thead>
                  <tr>
                    <TH>Station</TH>
                    <TH className="text-right">Orders</TH>
                    <TH className="text-right">Late</TH>
                    <TH className="text-right">Cooking time</TH>
                    <TH className="text-right">Wait for pickup</TH>
                    <TH className="text-right">Per hour</TH>
                  </tr>
                </thead>
                <tbody>
                  {overview.stations.map((station) => (
                    <tr key={station.stationId}>
                      <TD className="font-semibold">
                        {station.stationName}
                        {station.quality === "INSUFFICIENT_DATA" && (
                          <div className="text-[12px] font-normal text-muted-foreground">
                            Too few orders to judge
                          </div>
                        )}
                      </TD>
                      <TD className="num text-right">
                        {station.completedCount} of {station.ticketCount} done
                      </TD>
                      <TD
                        className={`num whitespace-nowrap text-right ${station.lateCount ? "text-warning" : ""}`}
                      >
                        {late(station.lateCount, station.lateBps)}
                      </TD>
                      <TD className="num text-right">{duration(station.averagePrepMs)}</TD>
                      <TD className="num text-right">{duration(station.averageReadyPickupMs)}</TD>
                      <TD className="num text-right">
                        {station.throughputPerHourMilli === null
                          ? "—"
                          : (station.throughputPerHourMilli / 1_000).toFixed(1)}
                      </TD>
                    </tr>
                  ))}
                  {!overview.stations.length ? (
                    <tr>
                      <TD colSpan={6} className="py-6 text-center text-muted-foreground">
                        No station times yet for these days.
                      </TD>
                    </tr>
                  ) : null}
                </tbody>
              </ResponsiveTable>
            </Panel>

            <Panel className="overflow-x-auto">
              <PanelHead title="By day" />
              <ResponsiveTable
                className="w-full min-w-[360px]"
                phoneRow={{ end: 1, under: [2, 3] }}
              >
                <thead>
                  <tr>
                    <TH>Day</TH>
                    <TH className="text-right">Orders</TH>
                    <TH className="text-right">Late</TH>
                    <TH className="text-right">Cooking time</TH>
                  </tr>
                </thead>
                <tbody>
                  {overview.daily.map((day) => (
                    <tr key={day.businessDate}>
                      <TD className="whitespace-nowrap font-semibold">
                        {formatFilterDate(day.businessDate, overview.periodEnd)}
                      </TD>
                      <TD className="num text-right">
                        {day.completedCount} of {day.ticketCount} done
                      </TD>
                      <TD
                        className={`num whitespace-nowrap text-right ${day.lateCount ? "text-warning" : ""}`}
                      >
                        {late(day.lateCount, day.lateBps)}
                      </TD>
                      <TD className="num text-right">{duration(day.averagePrepMs)}</TD>
                    </tr>
                  ))}
                  {!overview.daily.length ? (
                    <tr>
                      <TD colSpan={4} className="py-6 text-center text-muted-foreground">
                        No cooking times yet for these days.
                      </TD>
                    </tr>
                  ) : null}
                </tbody>
              </ResponsiveTable>
            </Panel>
          </div>
        </>
      ) : null}
    </AppShell>
  );
}

function duration(milliseconds: number | null) {
  return milliseconds === null ? "—" : formatDuration(milliseconds);
}

/** A share of something, or a dash when there was nothing to share. */
function share(of: number, bps: number) {
  return of > 0 ? `${percentage(bps)}%` : "—";
}

function late(count: number, bps: number) {
  return count ? `${count} (${percentage(bps)}%)` : "None";
}

function percentage(value: number) {
  return Number((value / 100).toFixed(1));
}

function formatBps(value: number | null) {
  if (value === null) return "—";
  const percent = value / 100;
  return (percent > 0 ? "+" : "") + percent.toFixed(1) + "%";
}

function formatRisk(value: string) {
  if (value === "RECIPE_VERSION_CHANGED") return "The recipe has changed";
  if (value === "COOKBOOK_NOT_PUBLISHED") return "The recipe has no method yet";
  return value.replaceAll("_", " ").toLowerCase();
}
