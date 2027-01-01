import { ResponsiveTable } from "@/components/app/ResponsiveTable";
import { createFileRoute, Link } from "@tanstack/react-router";
import { downloadCsv } from "@/lib/csv-download";
import { useMemo, useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { buttonClass } from "@/components/app/button-class";
import { AppShell } from "@/components/app/AppShell";
import {
  Btn,
  InfoTip,
  LoadingRecords,
  Metric,
  Panel,
  PanelHead,
  Segmented,
  Status,
  TD,
  TH,
} from "@/components/app/ui";
import { formatMoney } from "@/lib/currency";
import { useAppContext } from "@/lib/app-context";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { deriveBranchOperations } from "@/lib/restaurant-operations";
import { permissions } from "@/platform/permissions";
import { canAccessPath } from "@/platform/module-access-registry";
import { buildDashboardFinancials } from "@/lib/dashboard-financials";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Seramet" },
      {
        name: "description",
        content:
          "Live sales, products, payments, alerts and branch performance for the active tenant.",
      },
      { property: "og:title", content: "Seramet - Home Dashboard" },
      {
        property: "og:description",
        content: "Sales, product performance, payments and alerts in one view.",
      },
    ],
  }),
  component: Home,
});

const sevTone: Record<string, string> = {
  critical: "bg-danger-soft text-danger",
  warning: "bg-warning-soft text-warning",
  info: "bg-info-soft text-info",
};

function greeting() {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

function Home() {
  const [period, setPeriod] = useState("Today");
  const [productRank, setProductRank] = useState("Quantity");
  const {
    branch,
    branchLabel,
    branchRecords,
    matchesBranch,
    role,
    currentUser,
    hasPermission,
    moduleAccess,
    locale,
    timeZone,
    activeTenantId,
    currency,
  } = useAppContext();
  const { state, loading } = useTransactionEngine();
  const operations = deriveBranchOperations(state, branch);
  const canViewDashboard = hasPermission(permissions.dashboardView);
  const report = useMemo(
    () =>
      buildDashboardFinancials({
        state,
        tenantId: activeTenantId,
        branches: branchRecords.filter((record) => matchesBranch(record.id)),
        period: period as "Today" | "Yesterday" | "Week" | "Month",
        now: new Date(),
        currency,
        fallbackTimeZone: timeZone,
        locale,
      }),
    [activeTenantId, branchRecords, currency, locale, matchesBranch, period, state, timeZone],
  );
  const grossProfit = report.netSales - report.cost;
  const scopedKpis = [
    { label: "Gross Sales", value: report.grossSales, money: true },
    { label: "Net Sales", value: report.netSales, money: true },
    { label: "Deliveries", value: report.deliveries, money: true },
    { label: "Orders", value: report.orders.length },
    {
      label: "Avg Order Value",
      value: report.orders.length ? Math.round(report.orderValue / report.orders.length) : 0,
      money: true,
    },
    { label: "Gross Profit", value: grossProfit, money: true },
    {
      label: "Gross Margin",
      value: report.netSales ? Math.round((grossProfit / report.netSales) * 1000) / 10 : 0,
      suffix: "%",
    },
    {
      label: "Food Cost",
      value: report.netSales ? Math.round((report.cost / report.netSales) * 1000) / 10 : 0,
      suffix: "%",
      invert: true,
    },
    { label: "Unmatched", value: operations.unreadablePayments, invert: true },
    { label: "Collected", value: report.collected, money: true },
  ];
  const scopedTrend = report.trend;
  const scopedSalesByHour = report.hourly;
  const scopedSalesByChannel = report.channels;
  const scopedBranches = report.branches;
  const scopedAlerts = operations.actions;
  const topProducts = [...report.topProducts]
    .sort(
      (a, b) =>
        (productRank === "Quantity" ? b.quantity - a.quantity : b.value - a.value) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, 5);
  if (!canViewDashboard) {
    return (
      <AppShell title="Dashboard restricted" subtitle={`${role} - ${branchLabel}`}>
        <Panel className="p-5">
          <div className="max-w-xl">
            <div className="flex items-center gap-1.5 text-[15px] font-bold">
              Managers only
              <InfoTip label="Why can't I see this?">
                This dashboard contains management-only business data. Your account opens only the
                modules assigned to your role and branch. A manager can change page privileges from
                Settings when the restaurant wants this role to see more areas.
              </InfoTip>
            </div>
          </div>
        </Panel>
      </AppShell>
    );
  }

  return (
    <AppShell
      title={`${greeting()}, ${currentUser.name.split(" ")[0]}`}
      subtitle={`${branchLabel}  -  ${new Date().toLocaleDateString(locale, {
        weekday: "long",
        day: "numeric",
        month: "long",
        timeZone,
        year: "numeric",
      })}`}
      actions={
        <>
          <Segmented
            options={["Today", "Yesterday", "Week", "Month"]}
            value={period}
            onChange={setPeriod}
          />
          <Btn
            disabled={Boolean(loading) || scopedBranches.length === 0}
            onClick={() =>
              downloadCsv(`branch-performance-${period.toLowerCase()}.csv`, [
                ["Branch", "Sales", "Orders", "Margin %", "Food cost %", "Status"],
                ...scopedBranches.map((b) => [
                  b.branch,
                  b.sales,
                  b.orders,
                  b.margin,
                  b.foodCost,
                  b.status,
                ]),
              ])
            }
          >
            Export
          </Btn>
          {canAccessPath(moduleAccess, "/pos") && (
            <Link to="/pos" className={buttonClass("primary")}>
              Open POS
            </Link>
          )}
        </>
      }
    >
      <div className="seramet-dashboard-kpis grid grid-cols-2 gap-3 md:grid-cols-5">
        {scopedKpis.map((k) => (
          <Metric key={k.label} {...k} loading={loading} />
        ))}
      </div>

      <p className="mt-2 text-[12px] text-muted-foreground">
        Gross sales include tax; net sales don't. Delivery is counted on its own, in neither.
      </p>

      {loading ? (
        <LoadingRecords failed={loading === "failed"} />
      ) : (
        <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
          <div className="grid gap-4">
            <Panel>
              <PanelHead
                title="Revenue vs cost of sales"
                sub={`Last 7 business days  -  ${branchLabel.toLowerCase()}`}
              />
              <div className="h-[240px] p-3">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={scopedTrend} margin={{ left: -18, right: 8, top: 8 }}>
                    <defs>
                      <linearGradient id="g1" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="var(--color-primary)" stopOpacity={0.35} />
                        <stop offset="100%" stopColor="var(--color-primary)" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid stroke="var(--color-border)" vertical={false} />
                    <XAxis
                      dataKey="d"
                      tickLine={false}
                      axisLine={false}
                      fontSize={11}
                      stroke="var(--color-muted-foreground)"
                    />
                    <YAxis
                      tickFormatter={(v) => `${v / 1000}k`}
                      tickLine={false}
                      axisLine={false}
                      fontSize={11}
                      stroke="var(--color-muted-foreground)"
                    />
                    <Tooltip
                      formatter={(v: number) => formatMoney(v)}
                      contentStyle={{
                        borderRadius: 10,
                        border: "1px solid var(--color-border)",
                        fontSize: 12,
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey="sales"
                      stroke="var(--color-primary)"
                      strokeWidth={2}
                      fill="url(#g1)"
                    />
                    <Area
                      type="monotone"
                      dataKey="cost"
                      stroke="var(--color-warning)"
                      strokeWidth={1.5}
                      fill="none"
                      strokeDasharray="4 4"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </Panel>

            <div className="grid gap-4 lg:grid-cols-2">
              <Panel>
                <PanelHead
                  title="Ordered by hour"
                  sub={
                    scopedSalesByHour.length ? "Recorded order activity" : "No sales in this period"
                  }
                />
                <div className="h-[190px] p-3">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={scopedSalesByHour} margin={{ left: -22, right: 8, top: 6 }}>
                      <CartesianGrid stroke="var(--color-border)" vertical={false} />
                      <XAxis
                        dataKey="h"
                        tickLine={false}
                        axisLine={false}
                        fontSize={11}
                        stroke="var(--color-muted-foreground)"
                      />
                      <YAxis
                        tickFormatter={(v) => `${v / 1000}k`}
                        tickLine={false}
                        axisLine={false}
                        fontSize={11}
                        stroke="var(--color-muted-foreground)"
                      />
                      <Tooltip
                        formatter={(v: number) => formatMoney(v)}
                        contentStyle={{ borderRadius: 10, fontSize: 12 }}
                      />
                      <Bar
                        dataKey="v"
                        fill="var(--color-primary)"
                        radius={[4, 4, 0, 0]}
                        maxBarSize={26}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </Panel>
              <Panel>
                <PanelHead title="Ordered by channel" sub={period} />
                <div className="seramet-channel-summary flex items-center gap-2 p-3">
                  <div className="h-[170px] w-[170px] shrink-0">
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={scopedSalesByChannel}
                          dataKey="value"
                          innerRadius={44}
                          outerRadius={70}
                          paddingAngle={2}
                          stroke="none"
                        >
                          {scopedSalesByChannel.map((_, i) => (
                            <Cell key={i} fill={`var(--color-chart-${i + 1})`} />
                          ))}
                        </Pie>
                        <Tooltip
                          formatter={(v: number) => formatMoney(v)}
                          contentStyle={{ borderRadius: 10, fontSize: 12 }}
                        />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>
                  <ul className="min-w-0 flex-1 space-y-2">
                    {scopedSalesByChannel.map((c, i) => (
                      <li key={c.name} className="flex items-center gap-2 text-[13px]">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-sm"
                          style={{ background: `var(--color-chart-${i + 1})` }}
                        />
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">
                          {c.name}
                        </span>
                        <span className="num font-semibold">{formatMoney(c.value)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </Panel>
            </div>

            <Panel>
              <PanelHead title="Branch performance" sub={`${period} - branch totals`} />
              <div className="grid gap-3 p-3 md:hidden">
                {scopedBranches.map((b) => (
                  <article
                    key={b.branch}
                    className="rounded-lg border border-border bg-card p-3 shadow-card"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="text-[13px] font-bold">{b.branch}</div>
                        <div className="num mt-1 text-[16px] font-bold">{formatMoney(b.sales)}</div>
                      </div>
                      <Status>{b.status}</Status>
                    </div>
                    <div className="mt-3 grid grid-cols-3 gap-2 text-[12px]">
                      <div className="rounded-md bg-secondary/60 px-2 py-1.5">
                        <span className="block text-muted-foreground">Orders</span>
                        <span className="num font-semibold">{b.orders}</span>
                      </div>
                      <div className="rounded-md bg-secondary/60 px-2 py-1.5">
                        <span className="block text-muted-foreground">Margin</span>
                        <span className="num font-semibold">{b.margin}%</span>
                      </div>
                      <div className="rounded-md bg-secondary/60 px-2 py-1.5">
                        <span className="block text-muted-foreground">Food cost</span>
                        <span className="num font-semibold">{b.foodCost}%</span>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full min-w-[640px]">
                  <thead>
                    <tr>
                      <TH>Branch</TH>
                      <TH className="text-right">Sales</TH>
                      <TH className="text-right">Orders</TH>
                      <TH className="text-right">Margin</TH>
                      <TH className="text-right">Food cost</TH>
                      <TH>Status</TH>
                    </tr>
                  </thead>
                  <tbody>
                    {scopedBranches.map((b) => (
                      <tr key={b.branch} className="hover:bg-secondary/50">
                        <TD className="font-semibold">{b.branch}</TD>
                        <TD className="num text-right font-semibold">{formatMoney(b.sales)}</TD>
                        <TD className="num text-right">{b.orders}</TD>
                        <TD className="num text-right">{b.margin}%</TD>
                        <TD className="num text-right">{b.foodCost}%</TD>
                        <TD>
                          <Status>{b.status}</Status>
                        </TD>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          </div>

          <div className="grid content-start gap-4">
            <Panel>
              <PanelHead
                title="Top-selling products"
                sub={period}
                right={
                  <Segmented
                    options={["Quantity", "Value"]}
                    value={productRank}
                    onChange={setProductRank}
                  />
                }
              />
              {topProducts.length ? (
                <div className="overflow-x-auto">
                  <ResponsiveTable className="w-full">
                    <thead>
                      <tr>
                        <TH>Product</TH>
                        <TH className="text-right">Qty</TH>
                        <TH className="text-right">Item value</TH>
                      </tr>
                    </thead>
                    <tbody>
                      {topProducts.map((product) => (
                        <tr key={product.id} className="hover:bg-secondary/50">
                          <TD className="font-medium">{product.name}</TD>
                          <TD className="num text-right">{product.quantity}</TD>
                          <TD className="num whitespace-nowrap text-right font-semibold">
                            {formatMoney(product.value)}
                          </TD>
                        </tr>
                      ))}
                    </tbody>
                  </ResponsiveTable>
                </div>
              ) : (
                <p className="px-4 py-5 text-[13px] text-muted-foreground">
                  No settled product sales in this period.
                </p>
              )}
            </Panel>

            <Panel>
              <PanelHead title="Payment breakdown" sub={`${period} - recorded collections`} />
              {report.paymentBreakdown.length ? (
                <ul className="divide-y divide-border">
                  {report.paymentBreakdown.map((payment) => (
                    <li
                      key={payment.method}
                      className="flex items-center justify-between gap-3 px-4 py-2.5 text-[13px]"
                    >
                      <span className="min-w-0 break-words text-muted-foreground">
                        {payment.method === "MPESA" ? "M-Pesa" : payment.method.replace(/_/g, " ")}
                      </span>
                      <span className="num shrink-0 font-semibold">
                        {formatMoney(payment.value)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="px-4 py-5 text-[13px] text-muted-foreground">
                  No payments recorded in this period.
                </p>
              )}
              <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3 text-[13px]">
                <span className="font-semibold">Total collected</span>
                <span className="num shrink-0 font-semibold">{formatMoney(report.collected)}</span>
              </div>
              <div className="border-t border-border px-4 py-3">
                <div className="flex items-center justify-between gap-3 text-[13px]">
                  <span className="flex items-center gap-1 font-medium">
                    Outstanding app payouts
                  </span>
                  <span className="num shrink-0 font-semibold text-primary">
                    {formatMoney(report.marketplaceOutstanding)}
                  </span>
                </div>
              </div>
            </Panel>

            <Panel>
              <PanelHead
                title="Management alerts"
                sub={`${scopedAlerts.length} open`}
                right={
                  <Link to="/approvals" className="text-[12px] font-semibold text-primary">
                    View all
                  </Link>
                }
              />
              <ul className="divide-y divide-border">
                {scopedAlerts.map((a) => (
                  <li key={a.title} className="px-4 py-3">
                    <div className="flex items-start gap-2">
                      <span
                        className={`mt-0.5 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${sevTone[a.sev]}`}
                      >
                        {a.sev}
                      </span>
                      <div className="min-w-0">
                        <div className="text-[13px] font-semibold leading-snug">{a.title}</div>
                        <div className="mt-0.5 text-[12px] text-muted-foreground">{a.detail}</div>
                        <div className="mt-1.5 flex items-center gap-2 text-[11px] text-muted-foreground">
                          <span>{a.branch}</span>
                          <span> - </span>
                          <span>{a.time}</span>
                          <Link
                            to={a.to as never}
                            className="ml-auto font-semibold text-primary hover:underline"
                          >
                            {a.action}
                          </Link>
                        </div>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </Panel>
          </div>
        </div>
      )}
    </AppShell>
  );
}
