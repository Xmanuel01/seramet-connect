import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ShieldCheck } from "lucide-react";
import { CashDrawers, type DrawerAction } from "@/components/app/closing/CashDrawers";
import { countKey, type CashCounts } from "@/components/app/closing/cash-counts";
import { CloseDayDialog } from "@/components/app/closing/CloseDayDialog";
import { ClosingReports } from "@/components/app/closing/ClosingReports";
import { ClosingSettings } from "@/components/app/closing/ClosingSettings";
import { DayCloseTasks } from "@/components/app/closing/DayCloseTasks";
import { DayMoney } from "@/components/app/closing/DayMoney";
import { EndOfDayReport } from "@/components/app/EndOfDayReport";
import { MarketplaceClosing } from "@/components/app/MarketplaceClosing";
import { MpesaDaySummaryView } from "@/components/app/MpesaDaySummaryView";
import { Btn, Metric, Panel, PanelHead } from "@/components/app/ui";
import type { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { getSerametAccessToken } from "@/lib/access-token";
import { useAppContext } from "@/lib/app-context";
import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { formatDate, formatDateTime } from "@/lib/currency";
import { projectFinancialLifecycle } from "@/lib/financial-lifecycle";
import { plainStatus } from "@/lib/plain-status";
import { cn } from "@/lib/utils";
import { closingPolicy, drawersForDay, type DrawerCount } from "@/payments/daily-closing";
import {
  dayCloseChecklist,
  dayMoneyReceived,
  unclosedTradingDays,
} from "@/payments/day-close-checklist";
import { marketplaceDaySummary } from "@/payments/marketplace-day-summary";
import { formatMinor, parseMajorAmount, sumMinor } from "@/payments/money";
import {
  CUSTOMER_CREDIT_TENDER,
  overpaymentDaySummary,
  overpaymentRows,
} from "@/payments/overpayments";
import { tipDaySummary, tipRows } from "@/payments/tip-payouts";
import { mpesaDaySummary } from "@/payments/mpesa-day-summary";
import type { CashDrawerSession } from "@/payments/types";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

type Engine = ReturnType<typeof useTransactionEngine>;

/** Close one business day: what still stops it, the day's money, the drawers and the reports. */
export function DailyClosingPanel({
  engine,
  selectedBusinessDate,
  onBusinessDateChange,
  refreshVersion = 0,
  otherChecks,
}: {
  engine: Engine;
  selectedBusinessDate?: string;
  onBusinessDateChange?: (date: string) => void;
  /** Changes when the page is refreshed, so the business date is read again. */
  refreshVersion?: number;
  /** Checks that do not stop the close, for the date they were made on. */
  otherChecks?: { businessDate: string; content: ReactNode } | undefined;
}) {
  const {
    activeTenantId,
    branchId,
    branchLabel,
    currentUser,
    hasPermission,
    isAllBranches,
    timeZone,
  } = useAppContext();
  const { state, mutate, backendStatus, pendingSyncCount, activeMutationCount } = engine;
  const repository = getConfigurationRepository();
  const branch = repository.getBranch(activeTenantId, branchId);
  const currency = repository.getTenant(activeTenantId).defaultCurrency;
  const zone = branch.timezone ?? timeZone;
  const cutoff = branchCutoffMinutes(branch);
  const policy = closingPolicy(state, activeTenantId, branchId);
  const [currentDate, setCurrentDate] = useState("");
  const [localDate, setDate] = useState("");
  const date = selectedBusinessDate ?? localDate;
  const [open, setOpen] = useState(false);
  const [targetShift, setTargetShift] = useState<string | null>(null);
  const [counts, setCounts] = useState<CashCounts>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [mpesaReason, setMpesaReason] = useState("");
  const [confirmFingerprint, setConfirmFingerprint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const lock = useRef(false);
  useEffect(() => {
    if (localDate && selectedBusinessDate === undefined) onBusinessDateChange?.(localDate);
  }, [localDate, selectedBusinessDate, onBusinessDateChange]);
  useEffect(() => {
    setCounts({});
    setReasons({});
    setMpesaReason("");
    setOpen(false);
    setConfirmFingerprint(null);
  }, [date, activeTenantId, branchId]);
  useEffect(() => {
    const controller = new AbortController();
    const token = getSerametAccessToken();
    void fetch("/api/seramet/daily-closing/context", {
      signal: controller.signal,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "x-seramet-tenant-id": activeTenantId,
        "x-seramet-branch-id": branchId,
      },
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("The business date could not be loaded. Refresh.");
        const context = (await response.json()) as { branchId: string; businessDate: string };
        if (context.branchId !== branchId || !/^\d{4}-\d{2}-\d{2}$/.test(context.businessDate))
          throw new Error("The business date is for another branch. Refresh.");
        if (!controller.signal.aborted) {
          setCurrentDate(context.businessDate);
          setDate((selected) => selected || context.businessDate);
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setNotice(
            error instanceof Error ? error.message : "The business date could not be loaded.",
          );
      });
    return () => controller.abort();
  }, [activeTenantId, branchId, refreshVersion]);

  const canCloseDay = hasPermission(permissions.reconciliationApprove);
  const canSeeApps = hasPermission(permissions.financeView);
  const canSeeReport = hasPermission(permissions.reconciliationView);
  const dayScope = {
    tenantId: activeTenantId,
    branchId,
    businessDate: date,
    currency,
    timeZone: zone,
    businessDayCutoffMinutes: cutoff,
  };
  const days = (state.paymentOperations?.dayCloses ?? []).filter(
    (day) => day.branchId === branchId && day.tenantId === activeTenantId,
  );
  const closedDay = days.find((day) => day.businessDate === date && day.status === "CLOSED");
  const saved = closedDay?.snapshot;
  const drawers = drawersForDay(state, activeTenantId, branchId, date);
  // A drawer opened on an earlier day and never ended blocks every later close, and it is not
  // on the selected day's list, so it is offered here for a supervisor to count and end.
  const earlierOpenDrawers = (state.paymentOperations?.drawerSessions ?? []).filter(
    (drawer) =>
      drawer.tenantId === activeTenantId &&
      drawer.branchId === branchId &&
      drawer.status === "OPEN" &&
      !drawers.some((day) => day.id === drawer.id),
  );
  const selectedDrawers = targetShift
    ? [...drawers, ...earlierOpenDrawers].filter((drawer) => drawer.id === targetShift)
    : drawers;
  const countsNeeded = selectedDrawers.filter((drawer) => drawer.status === "OPEN");
  const openDrawerCount = drawers.filter((drawer) => drawer.status === "OPEN").length;
  // A closed day shows the figures saved with it.
  const projection = saved ?? projectFinancialLifecycle(state, dayScope);
  const mpesa = saved?.dailyReport ? saved.dailyReport.mpesa : mpesaDaySummary(state, dayScope);
  const extraMoney = saved?.dailyReport
    ? saved.dailyReport.overpayments
    : overpaymentDaySummary(state, dayScope);
  const tips = saved?.dailyReport ? saved.dailyReport.tips : tipDaySummary(state, dayScope);
  const methods = repository.listPaymentMethods(activeTenantId, false);
  const money = dayMoneyReceived(state, dayScope, projection.tenders, methods);
  const { tasks, unpaidInvoices } = dayCloseChecklist(state, { ...dayScope, mode: policy.mode });
  const taskCount = sumMinor(tasks.map((task) => task.items.length));
  const marketplace =
    canSeeApps && date && state.tenantId === activeTenantId
      ? (saved?.dailyReport?.marketplace ??
        marketplaceDaySummary(state, {
          tenantId: activeTenantId,
          branchId,
          businessDate: date,
          timeZone: zone,
          cutoffMinutes: cutoff,
          currency,
          connections: repository.listMarketplaceNames(activeTenantId, branchId),
        }))
      : [];
  const appsOweMinor = sumMinor(
    marketplace
      .filter((row) => row.currency === currency)
      .map((row) => row.carriedOutstandingMinor),
  );
  const openDays = currentDate
    ? unclosedTradingDays(state, {
        tenantId: activeTenantId,
        branchId,
        today: currentDate,
        timeZone: zone,
        businessDayCutoffMinutes: cutoff,
      }).filter((day) => day !== date)
    : [];
  const fingerprint = JSON.stringify({
    date,
    tasks,
    unpaidInvoices,
    mpesa,
    marketplace,
    money,
    projection: { ...projection, calculatedAt: undefined },
    drawers,
    earlierOpenDrawers,
  });
  const unavailable =
    !currentDate ||
    !date ||
    isAllBranches ||
    backendStatus !== "synced" ||
    pendingSyncCount > 0 ||
    activeMutationCount > 0;
  const loading = !currentDate || !date;
  const nameOf = (userId: string) =>
    saved?.dailyReport?.operatorNames?.[userId] ??
    repository.snapshot().users.find((user) => user.id === userId)?.name ??
    "Cashier";
  const methodName = (method: string) =>
    (method === CUSTOMER_CREDIT_TENDER ? "Customer credit" : undefined) ??
    methods.find((item) => item.id === method || item.code === method)?.displayName ??
    plainStatus(method);
  const amount = (minor: number) => formatMinor(minor, currency);
  // Only someone who may see the expected cash is told what it leaves out.
  const appCash =
    money.appCashMinor > 0 &&
    openDrawerCount > 0 &&
    !drawers.some((drawer) => drawer.expectedHidden)
      ? amount(money.appCashMinor)
      : undefined;
  const drawerAction = (drawer: CashDrawerSession, earlier: boolean): DrawerAction => {
    if (drawer.status !== "OPEN") return undefined;
    if (earlier) return canCloseDay ? "Count and end" : undefined;
    if (policy.mode !== "MULTI_CASHIER_SHIFTS" && !(openDrawerCount > 1 && canCloseDay))
      return undefined;
    return drawer.employeeId === currentUser.id || canCloseDay ? "End Shift" : undefined;
  };

  function startCount(drawerId: string | null) {
    setTargetShift(drawerId);
    setConfirmFingerprint(null);
    setNotice("");
    setOpen(true);
  }
  function readCounts(): DrawerCount[] {
    return countsNeeded.map((drawer) => ({
      drawerSessionId: drawer.id,
      varianceReason: reasons[drawer.id],
      countedByCurrency: Object.fromEntries(
        Object.keys(drawer.currencyBalances).map((code) => {
          const value = counts[countKey(drawer.id, code)];
          if (!value?.trim()) throw new Error(`Enter the ${code} cash you counted`);
          const minor = parseMajorAmount(value, code);
          if (minor < 0) throw new Error("Cash count cannot be negative");
          return [code, minor];
        }),
      ),
    }));
  }
  function review() {
    try {
      if (targetShift || policy.mode === "SUPERVISOR_DAILY_CLOSE")
        for (const [index, count] of readCounts().entries()) {
          const drawer = countsNeeded[index]!;
          const differs =
            !drawer.expectedHidden &&
            Object.entries(count.countedByCurrency).some(
              ([code, counted]) => counted !== drawer.currencyBalances[code]!.expectedCashMinor,
            );
          if (differs && !count.varianceReason?.trim())
            throw new Error("Say why the cash is different from the expected amount");
        }
      if (!targetShift && mpesa?.stillToMatch.length && mpesaReason.trim().length < 5)
        throw new Error("Say why the M-Pesa payments not on a bill are being carried over");
      setConfirmFingerprint(fingerprint);
      setNotice("");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Check the cash counts");
    }
  }
  async function submit() {
    if (lock.current || unavailable || confirmFingerprint !== fingerprint) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      const entries = targetShift || policy.mode === "SUPERVISOR_DAILY_CLOSE" ? readCounts() : [];
      if (targetShift) await mutate("closeCashierShift", entries[0]);
      else
        await mutate("closeBusinessDay", {
          businessDate: date,
          drawerCounts: policy.mode === "SUPERVISOR_DAILY_CLOSE" ? entries : [],
          confirmed: true,
          ...(mpesa?.stillToMatch.length ? { mpesaCarryOverReason: mpesaReason.trim() } : {}),
        });
      setOpen(false);
      setConfirmFingerprint(null);
      setCounts({});
      setReasons({});
      setMpesaReason("");
      setNotice(
        targetShift
          ? "Shift closed. The day is still open."
          : "Day closed. The report is under Closing reports.",
      );
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Closing failed");
      setConfirmFingerprint(null);
      const authoritative = await engine.syncFromBackend().catch(() => undefined);
      const shiftConfirmed =
        !!targetShift &&
        authoritative?.state.paymentOperations?.drawerSessions.some(
          (drawer) => drawer.id === targetShift && ["CLOSED", "APPROVED"].includes(drawer.status),
        );
      if (
        shiftConfirmed ||
        (!targetShift &&
          authoritative?.state.paymentOperations?.dayCloses.some(
            (day) =>
              day.tenantId === activeTenantId &&
              day.branchId === branchId &&
              day.businessDate === date &&
              day.status === "CLOSED",
          ))
      ) {
        setOpen(false);
        setNotice(
          shiftConfirmed ? "Shift closed." : "Day closed. The report is under Closing reports.",
        );
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function handOver(orderIds: string[]) {
    if (lock.current || !orderIds.length) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    let done = 0;
    try {
      for (const orderId of orderIds) {
        await mutate("markOrderServed", { orderId });
        done += 1;
      }
      setNotice(done === 1 ? "1 order marked handed over." : `${done} orders marked handed over.`);
    } catch (error) {
      setNotice(
        `${done ? `${done} marked handed over. ` : ""}${
          error instanceof Error ? error.message : "The order could not be marked handed over."
        }`,
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const status = loading
    ? { tone: "text-muted-foreground", text: "Loading the day..." }
    : closedDay
      ? {
          tone: "text-success",
          text: `Closed${
            saved
              ? ` by ${nameOf(saved.closedBy)}, ${formatDateTime(saved.closedAt, undefined, undefined, zone)}`
              : ""
          }`,
        }
      : taskCount
        ? {
            tone: "text-warning",
            text: `${taskCount} to finish`,
          }
        : { tone: "text-success", text: "Ready to close" };

  const drawersPanel = (
    <Panel>
      <PanelHead title="Cash drawers" />
      <CashDrawers
        drawers={drawers}
        earlier={earlierOpenDrawers}
        zone={zone}
        nameOf={nameOf}
        actionFor={drawerAction}
        disabled={unavailable || busy || !hasPermission(permissions.cashClose)}
        onCount={startCount}
        {...(appCash ? { appCash } : {})}
      />
    </Panel>
  );

  return (
    <section className="space-y-4" aria-label="Daily closing">
      <Panel className="space-y-4 p-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-lg font-bold tracking-tight">
              {date
                ? formatDate(`${date}T12:00:00Z`, { dateStyle: "full" }, undefined, "UTC")
                : "Business day"}
            </h2>
            <p className={cn("mt-1 flex items-center gap-2 text-sm font-semibold", status.tone)}>
              <span className="h-2 w-2 shrink-0 rounded-full bg-current" />
              {status.text}
            </p>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <input
              aria-label="Closing business date"
              type="date"
              max={currentDate}
              value={date}
              onChange={(event) => {
                setDate(event.target.value);
                onBusinessDateChange?.(event.target.value);
              }}
              className="h-9 rounded-md border border-border bg-card px-3 text-[13px]"
            />
            <Btn
              variant="primary"
              disabled={unavailable || busy || !!closedDay || taskCount > 0 || !canCloseDay}
              onClick={() => startCount(null)}
            >
              <ShieldCheck className="h-4 w-4" />
              Close Business Day
            </Btn>
          </div>
        </div>
        {notice && !open && (
          <p role="status" className="rounded-md bg-secondary px-3 py-2 text-sm">
            {notice}
          </p>
        )}
        {isAllBranches ? (
          <p className="text-sm text-muted-foreground">Choose one branch before closing.</p>
        ) : (
          !loading &&
          unavailable &&
          !busy && <p className="text-sm text-muted-foreground">Waiting for unsaved work.</p>
        )}
        {!loading && !closedDay && !canCloseDay && (
          <p className="text-sm text-muted-foreground">
            You don&apos;t have access to close the day.
          </p>
        )}
        {openDays.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <span className="text-muted-foreground">Earlier days not closed:</span>
            {openDays.slice(0, 7).map((day) => (
              <button
                key={day}
                type="button"
                onClick={() => {
                  setDate(day);
                  onBusinessDateChange?.(day);
                }}
                className="rounded-full border border-border px-3 py-1 font-semibold hover:bg-secondary"
              >
                {formatDate(
                  `${day}T12:00:00Z`,
                  { day: "numeric", month: "short" },
                  undefined,
                  "UTC",
                )}
              </button>
            ))}
            {openDays.length > 7 && (
              <span className="text-muted-foreground">and {openDays.length - 7} more</span>
            )}
          </div>
        )}
      </Panel>

      {!loading && !closedDay && (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
          <Panel>
            <PanelHead title="Before you close" />
            <DayCloseTasks
              key={date}
              tasks={tasks}
              currency={currency}
              canHandOver={hasPermission(permissions.ordersServe)}
              busy={busy || unavailable}
              onHandOver={(ids) => void handOver(ids)}
            />
            {unpaidInvoices.count > 0 && (
              <p className="border-t border-border px-4 py-3 text-[13px] text-muted-foreground">
                {unpaidInvoices.count} unpaid {unpaidInvoices.count === 1 ? "invoice" : "invoices"}{" "}
                ({amount(unpaidInvoices.amountMinor)}) can wait.{" "}
                <Link to="/invoices" className="font-semibold text-primary">
                  View
                </Link>
              </p>
            )}
            {otherChecks?.businessDate === date && (
              <details className="border-t border-border">
                <summary className="cursor-pointer px-4 py-3 text-[13px] font-semibold">
                  Optional checks
                </summary>
                {otherChecks.content}
              </details>
            )}
          </Panel>
          {drawersPanel}
        </div>
      )}

      {canSeeReport ? (
        !loading && (
          <Panel>
            <EndOfDayReport
              key={[activeTenantId, branchId, date, zone, cutoff, refreshVersion, !!closedDay].join(
                ":",
              )}
              date={date}
              cutoff={cutoff}
              zone={zone}
            />
          </Panel>
        )
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Metric
              label="Invoiced"
              value={amount(projection.invoicedMinor)}
              info="Every invoice issued for this day, paid or not, with tax."
            />
            <Metric
              label="Money received"
              value={amount(money.billsMinor + money.appOrdersMinor)}
              info="Payments on till bills plus money taken at the restaurant for delivery-app orders. The closing report's Collections counts till bills only."
            />
            {canSeeApps ? (
              <Metric
                label="Apps owe you"
                value={amount(appsOweMinor)}
                info="Not yet settled on delivery-app orders up to this day, including cash still to collect from customers."
              />
            ) : (
              <Metric label="Unpaid invoices" value={amount(unpaidInvoices.amountMinor)} />
            )}
            <Metric
              label="Refunds paid out"
              value={amount(projection.refundsMinor)}
              info="Money given back to customers on this day."
            />
          </div>
          <Panel>
            <PanelHead title="Money received" />
            <DayMoney money={money} currency={currency} methodName={methodName} />
          </Panel>
        </>
      )}

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-4">
          {canSeeApps && date && (
            <Panel>
              <MarketplaceClosing engine={engine} businessDate={date} payoutsOnly={canSeeReport} />
            </Panel>
          )}
          {extraMoney && (
            <Panel>
              <PanelHead title="Extra money from customers" sub="Not part of sales" />
              <dl className="space-y-1 p-4 text-[13px]">
                {overpaymentRows(extraMoney).map(([label, value]) => (
                  <div key={label} className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="num">{value}</dd>
                  </div>
                ))}
              </dl>
            </Panel>
          )}
          {tips && (
            <Panel>
              <PanelHead title="Tips for staff" sub="Not part of sales" />
              <dl className="space-y-1 p-4 text-[13px]">
                {tipRows(tips).map(([label, value]) => (
                  <div key={label} className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="num">{value}</dd>
                  </div>
                ))}
              </dl>
            </Panel>
          )}
          {mpesa && (!canSeeReport || mpesa.stillToMatch.length > 0) && (
            <Panel>
              <div className="p-4">
                <MpesaDaySummaryView summary={mpesa} />
              </div>
            </Panel>
          )}
        </div>
        <div className="min-w-0 space-y-4">
          {closedDay && drawersPanel}
          <Panel>
            <PanelHead
              title="Closing reports"
              right={
                days.length > 5 ? (
                  <Link
                    to="/period-close"
                    search={{ tab: "history" }}
                    className="text-[13px] font-semibold text-primary"
                  >
                    See all
                  </Link>
                ) : undefined
              }
            />
            <ClosingReports days={days} limit={5} onNotice={setNotice} />
          </Panel>
        </div>
      </div>

      {canCloseDay && (
        <ClosingSettings
          key={`${activeTenantId}:${branchId}`}
          engine={engine}
          policy={policy}
          currency={currency}
          unavailable={unavailable}
          onNotice={setNotice}
        />
      )}

      <CloseDayDialog
        open={open}
        shiftOnly={!!targetShift}
        scopeLine={`${branchLabel} · ${date} · by ${currentUser.name}`}
        drawers={countsNeeded}
        nameOf={nameOf}
        counts={counts}
        reasons={reasons}
        onCount={(drawerId, code, value) =>
          setCounts((values) => ({ ...values, [countKey(drawerId, code)]: value }))
        }
        onReason={(drawerId, value) => setReasons((values) => ({ ...values, [drawerId]: value }))}
        figures={[
          ["Invoiced", amount(projection.invoicedMinor)],
          ["Till bills paid", amount(money.billsMinor)],
          ["App orders paid here", amount(money.appOrdersMinor)],
          ["Refunds paid out", amount(projection.refundsMinor)],
        ]}
        carriedOver={[
          ...(unpaidInvoices.count
            ? [
                `${unpaidInvoices.count} unpaid ${unpaidInvoices.count === 1 ? "invoice" : "invoices"}: ${amount(unpaidInvoices.amountMinor)}`,
              ]
            : []),
          ...(appsOweMinor ? [`Owed on delivery-app orders: ${amount(appsOweMinor)}`] : []),
        ]}
        {...(mpesa?.stillToMatch.length
          ? {
              mpesaCarryOver: `M-Pesa not on a bill: ${formatMinor(mpesa.stillToMatchMinor, mpesa.currency)} (${mpesa.stillToMatch.length}).`,
            }
          : {})}
        mpesaReason={mpesaReason}
        onMpesaReason={setMpesaReason}
        {...(appCash ? { appCash } : {})}
        approvalNote={(drawer, code, value) =>
          (code !== drawer.baseCurrency || Math.abs(value) >= policy.materialVarianceMinor) &&
          !(canCloseDay && hasPermission(permissions.cashAdjust)) ? (
            <p className="text-warning">
              A difference this large needs someone who can adjust cash and close the day.
            </p>
          ) : null
        }
        notice={notice}
        confirming={!!confirmFingerprint}
        stale={!!confirmFingerprint && confirmFingerprint !== fingerprint}
        busy={busy}
        disabled={
          unavailable || !(targetShift ? hasPermission(permissions.cashClose) : canCloseDay)
        }
        onBack={() => setConfirmFingerprint(null)}
        onReview={review}
        onConfirm={() => void submit()}
        onClose={() => setOpen(false)}
      />
    </section>
  );
}
