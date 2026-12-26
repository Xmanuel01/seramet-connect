import { branchCutoffMinutes } from "@/lib/branch-cutoff";
import { EndOfDayReport } from "@/components/app/EndOfDayReport";
import { useEffect, useRef, useState } from "react";
import { Download, RefreshCcw, ShieldCheck } from "lucide-react";
import { Btn, Status } from "@/components/app/ui";
import { formatDateTime } from "@/lib/currency";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAppContext } from "@/lib/app-context";
import type { useTransactionEngine } from "@/hooks/use-transaction-engine";
import {
  cashControls,
  closingPolicy,
  drawersForDay,
  unresolvedClosingPaymentStatuses,
  type ClosingMode,
  type DrawerCount,
} from "@/payments/daily-closing";
import { financialCloseReadiness, projectFinancialLifecycle } from "@/lib/financial-lifecycle";
import { formatMinor, majorFromMinor, parseMajorAmount, sumMinor } from "@/payments/money";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { permissions } from "@/platform/permissions";
import { getSerametAccessToken } from "@/lib/access-token";
import { ClosingDeliveryStatus } from "@/components/app/ClosingDeliveryStatus";
import { MpesaDaySummaryView } from "@/components/app/MpesaDaySummaryView";
import { mpesaDaySummary } from "@/payments/mpesa-day-summary";
import { marketplaceDaySummary, type MarketplaceDayRow } from "@/payments/marketplace-day-summary";

function MarketplaceReview({ rows }: { rows: MarketplaceDayRow[] }) {
  if (!rows.length) return null;
  return (
    <section className="w-full space-y-2 text-sm">
      <h4 className="font-semibold">Marketplace reconciliation</h4>
      {rows.map((row) => (
        <div key={row.connectionId + row.currency} className="border-t py-2">
          <strong>{row.displayName ?? row.connectionId}</strong>
          <p>
            {row.received} received · {row.accepted} accepted · {row.fulfilled} fulfilled ·{" "}
            {row.cancelled} cancelled · {row.openOrderIds.length} open
          </p>
          <p>
            Gross {formatMinor(row.grossMinor, row.currency)} · Settled{" "}
            {formatMinor(row.settledMinor, row.currency)} · Outstanding{" "}
            {formatMinor(row.outstandingMinor, row.currency)}
          </p>
          <p>
            Charges {formatMinor(row.feesMinor, row.currency)} · Carried forward (all days){" "}
            {formatMinor(row.carriedOutstandingMinor, row.currency)}
          </p>
        </div>
      ))}
    </section>
  );
}

type Engine = ReturnType<typeof useTransactionEngine>;
export function DailyClosingPanel({
  engine,
  selectedBusinessDate,
  onBusinessDateChange,
  historyOnly = false,
}: {
  engine: Engine;
  selectedBusinessDate?: string;
  onBusinessDateChange?: (date: string) => void;
  historyOnly?: boolean;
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
  const [currentDate, setCurrentDate] = useState("");
  const [contextRefresh, setContextRefresh] = useState(0);
  const [showReport, setShowReport] = useState(false);
  const policy = closingPolicy(state, activeTenantId, branchId);
  const [localDate, setDate] = useState("");
  const date = selectedBusinessDate ?? localDate;
  useEffect(() => {
    if (localDate && selectedBusinessDate === undefined) onBusinessDateChange?.(localDate);
  }, [localDate, selectedBusinessDate, onBusinessDateChange]);
  const [open, setOpen] = useState(false);
  const [targetShift, setTargetShift] = useState<string | null>(null);
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [confirmFingerprint, setConfirmFingerprint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [mpesaReason, setMpesaReason] = useState("");
  const [mode, setMode] = useState<ClosingMode>(policy.mode);
  const [threshold, setThreshold] = useState(
    String(majorFromMinor(policy.materialVarianceMinor, currency)),
  );
  const [recipients, setRecipients] = useState<string[]>(policy.recipientUserIds);
  // Branch cash handling. Blank amount: not set (no float check; every pay-out approved).
  const savedCash = cashControls(policy);
  const minorText = (minor: number | undefined) =>
    minor === undefined ? "" : String(majorFromMinor(minor, currency));
  const [standardFloat, setStandardFloat] = useState(minorText(savedCash.standardFloatMinor));
  const [approvalLimit, setApprovalLimit] = useState(minorText(savedCash.payoutApprovalLimitMinor));
  const [blindCount, setBlindCount] = useState(savedCash.blindCount);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const settingsVersion = useRef("");
  const lock = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setCounts({});
    setReasons({});
    setMpesaReason("");
    setOpen(false);
    setConfirmFingerprint(null);
  }, [date, activeTenantId, branchId]);
  function beginSettingsEdit() {
    if (!settingsDirty) {
      settingsVersion.current = policy.updatedAt;
      setMode(policy.mode);
      setThreshold(String(majorFromMinor(policy.materialVarianceMinor, currency)));
      setRecipients([...policy.recipientUserIds]);
      setStandardFloat(minorText(savedCash.standardFloatMinor));
      setApprovalLimit(minorText(savedCash.payoutApprovalLimitMinor));
      setBlindCount(savedCash.blindCount);
    }
    setSettingsDirty(true);
  }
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
        if (!response.ok) throw new Error("Authoritative closing date is unavailable");
        const context = (await response.json()) as { branchId: string; businessDate: string };
        if (context.branchId !== branchId || !/^\d{4}-\d{2}-\d{2}$/.test(context.businessDate))
          throw new Error("Closing context does not match the selected branch");
        if (!controller.signal.aborted) {
          setCurrentDate(context.businessDate);
          setDate((selected) => selected || context.businessDate);
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setNotice(error instanceof Error ? error.message : "Closing context unavailable");
      });
    return () => controller.abort();
  }, [activeTenantId, branchId, contextRefresh]);
  const drawers = drawersForDay(state, activeTenantId, branchId, date);
  // A drawer opened on an earlier day and never ended blocks every later close, and it is not
  // on the selected day's list, so it is offered here for a supervisor to count and end.
  const earlierOpenDrawers = (state.paymentOperations?.drawerSessions ?? []).filter(
    (d) =>
      d.tenantId === activeTenantId &&
      d.branchId === branchId &&
      d.status === "OPEN" &&
      !drawers.some((day) => day.id === d.id),
  );
  const selectedDrawers = targetShift
    ? [...drawers, ...earlierOpenDrawers].filter((d) => d.id === targetShift)
    : drawers;
  const countsNeeded = selectedDrawers.filter((d) => d.status === "OPEN");
  const openDrawerCount = drawers.filter((d) => d.status === "OPEN").length;
  const projection = projectFinancialLifecycle(state, {
    tenantId: activeTenantId,
    branchId,
    businessDate: date,
    currency,
    timeZone: zone,
    businessDayCutoffMinutes: cutoff,
  });
  const readiness = financialCloseReadiness(state, {
    tenantId: activeTenantId,
    branchId,
    businessDate: date,
    timeZone: zone,
    businessDayCutoffMinutes: cutoff,
  });
  const mpesa = mpesaDaySummary(state, {
    tenantId: activeTenantId,
    branchId,
    businessDate: date,
    timeZone: zone,
    businessDayCutoffMinutes: cutoff,
    currency,
  });
  const canReviewMarketplace = hasPermission(permissions.financeView);
  const marketplace =
    canReviewMarketplace && date && state.tenantId === activeTenantId
      ? marketplaceDaySummary(state, {
          tenantId: activeTenantId,
          branchId,
          businessDate: date,
          timeZone: zone,
          cutoffMinutes: cutoff,
          currency,
          connections: repository.listConnections(activeTenantId, branchId),
        })
      : [];
  const pendingPayments =
    (state.paymentOperations?.intents ?? []).filter(
      (intent) =>
        intent.branchId === branchId && unresolvedClosingPaymentStatuses.has(intent.status),
    ).length +
    state.paymentIntents.filter(
      (intent) =>
        intent.branchId === branchId && unresolvedClosingPaymentStatuses.has(intent.status),
    ).length;
  const fingerprint = JSON.stringify({
    pendingPayments,
    date,
    mpesa,
    marketplace,
    projection: { ...projection, calculatedAt: undefined },
    drawers,
    earlierOpenDrawers,
    readiness,
  });
  const canClose = targetShift
    ? hasPermission(permissions.cashClose)
    : hasPermission(permissions.reconciliationApprove);
  const unavailable =
    !currentDate ||
    !date ||
    isAllBranches ||
    backendStatus !== "synced" ||
    pendingSyncCount > 0 ||
    activeMutationCount > 0;
  const days = (state.paymentOperations?.dayCloses ?? []).filter(
    (d) => d.branchId === branchId && d.tenantId === activeTenantId,
  );
  const closed = days.some((d) => d.businessDate === date && d.status === "CLOSED");
  const eligible = repository.snapshot().users.filter((user) => {
    if (user.tenantId !== activeTenantId || !user.active || !user.email) return false;
    const session = repository.getUserSession(activeTenantId, user.id);
    return (
      session.assignedBranchIds.includes(branchId) &&
      session.permissions.includes(permissions.reconciliationView)
    );
  });
  function readCounts(): DrawerCount[] {
    return countsNeeded.map((drawer) => ({
      drawerSessionId: drawer.id,
      varianceReason: reasons[drawer.id],
      countedByCurrency: Object.fromEntries(
        Object.keys(drawer.currencyBalances).map((code) => {
          const value = counts[`${drawer.id}:${code}`];
          if (!value?.trim()) throw new Error(`Enter the ${code} physical cash count`);
          const minor = parseMajorAmount(value, code);
          if (minor < 0) throw new Error("Cash count cannot be negative");
          return [code, minor];
        }),
      ),
    }));
  }
  function varianceFor(drawerId: string, code: string, expected: number) {
    const value = counts[`${drawerId}:${code}`];
    if (!value?.trim()) return "Enter physical count";
    try {
      return formatMinor(sumMinor([parseMajorAmount(value, code), -expected]), code);
    } catch {
      return "Invalid cash count";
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
        targetShift ? "Shift closed. The day is still open." : "Day closed. The report is below.",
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
        setNotice(shiftConfirmed ? "Shift closed." : "Day closed. The report is below.");
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function download(dayId: string, revision: number) {
    setNotice("");
    try {
      const token = getSerametAccessToken();
      const response = await fetch(
        `/api/seramet/daily-closing/reports/${encodeURIComponent(dayId)}/${revision}.pdf`,
        {
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            "x-seramet-tenant-id": activeTenantId,
            "x-seramet-branch-id": branchId,
          },
        },
      );
      if (!response.ok) throw new Error(`Report download failed (${response.status})`);
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      const reportDate = days.find((day) => day.id === dayId)?.businessDate ?? date;
      anchor.download = `daily-closing-${reportDate}-r${revision}.pdf`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Report unavailable");
    }
  }
  const reports = (
    <div className="border-t pt-4">
      <h3 className="font-semibold">Closing reports</h3>
      {days.length === 0 && (
        <p className="mt-2 text-sm text-muted-foreground">No closing records for this branch.</p>
      )}
      {[...days]
        .sort((a, b) => b.businessDate.localeCompare(a.businessDate))
        .flatMap((day) =>
          day.snapshots
            .filter((s) => s.dailyReport)
            .map((snapshot) => (
              <div
                key={`${day.id}:${snapshot.revision}`}
                role="group"
                aria-label={`Closing report ${day.businessDate} revision ${snapshot.revision}`}
                className="flex flex-wrap items-center justify-between gap-3 border-b py-3"
              >
                <div>
                  {day.businessDate} / Revision {snapshot.revision} <Status>{day.status}</Status>
                </div>
                {canReviewMarketplace && !!snapshot.dailyReport?.marketplace?.length && (
                  <details className="w-full text-sm">
                    <summary className="cursor-pointer text-muted-foreground">
                      Marketplaces for this close
                    </summary>
                    <MarketplaceReview rows={snapshot.dailyReport.marketplace} />
                  </details>
                )}
                {snapshot.dailyReport?.mpesa && (
                  <details className="w-full text-sm">
                    <summary className="cursor-pointer text-muted-foreground">
                      M-Pesa for this close
                    </summary>
                    <div className="mt-2">
                      <MpesaDaySummaryView
                        summary={snapshot.dailyReport.mpesa}
                        {...(snapshot.dailyReport.mpesaCarryOverReason
                          ? { carryOverReason: snapshot.dailyReport.mpesaCarryOverReason }
                          : {})}
                      />
                    </div>
                  </details>
                )}
                <Btn
                  disabled={!hasPermission(permissions.reconciliationView)}
                  onClick={() => void download(day.id, snapshot.revision)}
                >
                  <Download className="h-4 w-4" />
                  Download PDF
                </Btn>
                <ClosingDeliveryStatus
                  tenantId={activeTenantId}
                  branchId={branchId}
                  dayId={day.id}
                  revision={snapshot.revision}
                />
              </div>
            )),
        )}
    </div>
  );
  if (historyOnly) {
    return (
      <section className="space-y-4 p-4" aria-label="Closing history">
        {notice && <p role="status">{notice}</p>}
        {reports}
      </section>
    );
  }
  return (
    <section className="space-y-4 p-4" aria-label="Daily closing">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <Btn
          title="Refresh closing review"
          aria-label="Refresh closing review"
          disabled={busy}
          onClick={() => {
            setContextRefresh((value) => value + 1);
            void engine.syncFromBackend();
          }}
        >
          <RefreshCcw className="h-4 w-4" />
        </Btn>
        <label className="grid gap-1 text-sm">
          Business date
          <input
            aria-label="Closing business date"
            type="date"
            max={currentDate}
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              onBusinessDateChange?.(e.target.value);
              setCounts({});
              setReasons({});
            }}
            className="rounded-md border p-2"
          />
        </label>
        {hasPermission(permissions.reconciliationView) && (
          <Btn
            aria-expanded={showReport}
            disabled={!date || !currentDate}
            onClick={() => setShowReport((value) => !value)}
          >
            End of day report
          </Btn>
        )}
        <Btn
          variant="primary"
          disabled={unavailable || closed || !hasPermission(permissions.reconciliationApprove)}
          onClick={() => {
            setTargetShift(null);
            setConfirmFingerprint(null);
            setOpen(true);
            setNotice("");
          }}
        >
          <ShieldCheck className="h-4 w-4" />
          Close Business Day
        </Btn>
      </div>
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {unavailable && (
        <p className="text-sm text-muted-foreground">
          Choose one branch, and wait for unsaved work to finish, before closing.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-3">
        {[
          ["Invoiced", projection.invoicedMinor],
          ["Collections", projection.collectedMinor],
          ["Completed refunds", projection.refundsMinor],
        ].map(([label, amount]) => (
          <div key={String(label)}>
            <div className="text-xs text-muted-foreground">{label}</div>
            <strong>{formatMinor(Number(amount), currency)}</strong>
          </div>
        ))}
      </div>
      {showReport && date && currentDate && hasPermission(permissions.reconciliationView) && (
        <EndOfDayReport
          key={[activeTenantId, branchId, date, zone, cutoff, contextRefresh, closed].join(":")}
          date={date}
          cutoff={cutoff}
          zone={zone}
        />
      )}
      {mpesa && <MpesaDaySummaryView summary={mpesa} />}
      {policy.mode === "SUPERVISOR_DAILY_CLOSE" && openDrawerCount > 1 && (
        <p className="text-sm text-muted-foreground">
          {openDrawerCount} cashiers have open drawers. Count and end each cashier&apos;s shift
          below, then close the day.
        </p>
      )}
      {earlierOpenDrawers.length > 0 && (
        <div className="space-y-2 border-t pt-3 text-sm">
          <p className="text-muted-foreground">
            {earlierOpenDrawers.length === 1
              ? "A drawer from an earlier day is still open."
              : `${earlierOpenDrawers.length} drawers from earlier days are still open.`}{" "}
            No day can close until it is counted and ended.
            {!hasPermission(permissions.reconciliationApprove) &&
              " Ask someone who can close the day to count and end it here."}
          </p>
          {hasPermission(permissions.reconciliationApprove) &&
            earlierOpenDrawers.map((d) => (
              <div key={d.id} className="flex flex-wrap justify-between gap-2">
                <span>
                  {repository.snapshot().users.find((user) => user.id === d.employeeId)?.name ??
                    "Cashier"}{" "}
                  / drawer {d.id}, opened {formatDateTime(d.openedAt, undefined, undefined, zone)}
                </span>
                <Btn
                  disabled={unavailable || !hasPermission(permissions.cashClose)}
                  onClick={() => {
                    setTargetShift(d.id);
                    setConfirmFingerprint(null);
                    setOpen(true);
                  }}
                >
                  Count and end
                </Btn>
              </div>
            ))}
        </div>
      )}
      {(policy.mode === "MULTI_CASHIER_SHIFTS" ||
        (openDrawerCount > 1 && hasPermission(permissions.reconciliationApprove))) &&
        drawers
          .filter(
            (d) =>
              d.status === "OPEN" &&
              (d.employeeId === currentUser.id || hasPermission(permissions.reconciliationApprove)),
          )
          .map((d) => (
            <div key={d.id} className="flex flex-wrap justify-between gap-2 border-t py-3">
              <span>
                {repository.snapshot().users.find((user) => user.id === d.employeeId)?.name ??
                  "Cashier"}{" "}
                / drawer {d.id}
              </span>
              <Btn
                disabled={unavailable || !hasPermission(permissions.cashClose)}
                onClick={() => {
                  setTargetShift(d.id);
                  setConfirmFingerprint(null);
                  setOpen(true);
                }}
              >
                End Shift
              </Btn>
            </div>
          ))}
      {reports}
      {hasPermission(permissions.reconciliationApprove) && (
        <details className="border-t pt-4">
          <summary>Branch closing settings</summary>
          <div className="mt-3 grid max-w-xl gap-3">
            <label className="grid gap-1 text-sm">
              Closing mode
              <select
                value={settingsDirty ? mode : policy.mode}
                onChange={(e) => {
                  beginSettingsEdit();
                  setMode(e.target.value as ClosingMode);
                }}
                className="rounded-md border p-2"
              >
                <option value="SUPERVISOR_DAILY_CLOSE">One person closes the day</option>
                <option value="MULTI_CASHIER_SHIFTS">Multiple cashier shifts</option>
              </select>
            </label>
            <label className="grid gap-1 text-sm">
              Material variance threshold ({currency})
              <input
                type="number"
                min="0"
                step="any"
                value={
                  settingsDirty
                    ? threshold
                    : String(majorFromMinor(policy.materialVarianceMinor, currency))
                }
                onChange={(e) => {
                  beginSettingsEdit();
                  setThreshold(e.target.value);
                }}
                className="rounded-md border p-2"
              />
            </label>
            <fieldset className="grid gap-3 rounded-md border p-3">
              <legend className="px-1 text-sm font-semibold">Cash at the tills</legend>
              <label className="grid gap-1 text-sm">
                Standard float ({currency})
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={settingsDirty ? standardFloat : minorText(savedCash.standardFloatMinor)}
                  onChange={(e) => {
                    beginSettingsEdit();
                    setStandardFloat(e.target.value);
                  }}
                  className="rounded-md border p-2"
                  placeholder="Not set"
                />
                <span className="text-xs text-muted-foreground">
                  The cash every drawer starts with. A different count needs a reason.
                </span>
              </label>
              <label className="grid gap-1 text-sm">
                Pay-outs a cashier may make without approval, up to ({currency})
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={
                    settingsDirty ? approvalLimit : minorText(savedCash.payoutApprovalLimitMinor)
                  }
                  onChange={(e) => {
                    beginSettingsEdit();
                    setApprovalLimit(e.target.value);
                  }}
                  className="rounded-md border p-2"
                  placeholder="Not set: every pay-out is approved"
                />
                <span className="text-xs text-muted-foreground">
                  Paid out and petty cash above this need a role with Approve till pay-outs (set in
                  Roles). Safe drops never do.
                </span>
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={settingsDirty ? blindCount : savedCash.blindCount}
                  onChange={(e) => {
                    beginSettingsEdit();
                    setBlindCount(e.target.checked);
                  }}
                />
                Blind count: cashiers count without seeing the expected cash
              </label>
            </fieldset>
            <fieldset>
              <legend className="text-sm">Management report recipients</legend>
              {eligible.map((user) => (
                <label key={user.id} className="mt-2 flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={(settingsDirty ? recipients : policy.recipientUserIds).includes(
                      user.id,
                    )}
                    onChange={(e) => {
                      beginSettingsEdit();
                      setRecipients((ids) =>
                        e.target.checked ? [...ids, user.id] : ids.filter((id) => id !== user.id),
                      );
                    }}
                  />
                  {user.name}
                </label>
              ))}
            </fieldset>
            <Btn
              disabled={unavailable || busy || !settingsDirty}
              onClick={async () => {
                if (lock.current) return;
                if (!settingsDirty) return;
                if (policy.updatedAt !== settingsVersion.current) {
                  setNotice("Closing settings changed on another till. Reload before saving.");
                  return;
                }
                lock.current = true;
                setBusy(true);
                try {
                  await mutate("configureDailyClosing", {
                    branchId,
                    mode,
                    materialVarianceMinor: parseMajorAmount(threshold, currency),
                    recipientUserIds: recipients,
                    cashControls: {
                      standardFloatMinor: standardFloat.trim()
                        ? parseMajorAmount(standardFloat.trim(), currency)
                        : null,
                      payoutApprovalLimitMinor: approvalLimit.trim()
                        ? parseMajorAmount(approvalLimit.trim(), currency)
                        : null,
                      blindCount,
                    },
                  });
                  setNotice("Closing settings saved.");
                  setSettingsDirty(false);
                } catch (e) {
                  setNotice(e instanceof Error ? e.message : "Settings were not saved");
                  await engine.syncFromBackend().catch(() => undefined);
                } finally {
                  lock.current = false;
                  setBusy(false);
                }
              }}
            >
              Save closing settings
            </Btn>
            <Btn onClick={() => setSettingsDirty(false)} disabled={busy || !settingsDirty}>
              Reload settings
            </Btn>
          </div>
        </details>
      )}
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!busy) setOpen(value);
        }}
      >
        <DialogContent
          className="max-h-[90dvh] max-w-2xl overflow-y-auto"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            cancel.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{targetShift ? "End cashier shift" : "Close Business Day"}</DialogTitle>
            <DialogDescription>
              {branchLabel} / {date} / {zone}. Supervisor: {currentUser.name}. Cutoff{" "}
              {Math.floor(cutoff / 60)
                .toString()
                .padStart(2, "0")}
              :{(cutoff % 60).toString().padStart(2, "0")}.
            </DialogDescription>
          </DialogHeader>
          {!confirmFingerprint ? (
            <div className="space-y-4">
              <h3 className="font-semibold">1. Review financial summary</h3>
              <dl className="grid grid-cols-2 gap-2 text-sm">
                {[
                  ["Invoiced", projection.invoicedMinor],
                  ["Collections", projection.collectedMinor],
                  ["Tax on settled invoices", projection.taxMinor],
                  ["Completed refunds", projection.refundsMinor],
                ].map(([label, value]) => (
                  <div key={String(label)}>
                    <dt>{label}</dt>
                    <dd className="font-semibold">{formatMinor(Number(value), currency)}</dd>
                  </div>
                ))}
              </dl>
              {projection.invoiceComponents?.status === "COMPLETE" ? (
                <dl className="grid grid-cols-2 gap-2 text-sm">
                  {[
                    ["Gross invoiced sales", projection.invoiceComponents.totals.grossSalesMinor],
                    ["Discounts", projection.invoiceComponents.totals.discountsMinor],
                    ["Net invoiced sales", projection.invoiceComponents.totals.netSalesMinor],
                    ["Service charges", projection.invoiceComponents.totals.serviceChargeMinor],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd className="font-semibold">{formatMinor(Number(value), currency)}</dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Gross sales, discounts and service charges aren't available for this period.
                </p>
              )}
              <h3 className="font-semibold">2. Reconcile cash</h3>
              <dl className="grid grid-cols-2 gap-2 text-sm">
                {projection.tenders.map((tender) => (
                  <div key={tender.method}>
                    <dt>{tender.method}</dt>
                    <dd>{formatMinor(tender.amountMinor, currency)}</dd>
                  </div>
                ))}
              </dl>
              {selectedDrawers.map((drawer) => (
                <fieldset key={drawer.id} className="space-y-2 border-t py-3">
                  <legend className="text-sm">
                    Cashier {drawer.employeeId} / {drawer.id} / {drawer.status}
                  </legend>
                  <p className="text-xs text-muted-foreground">
                    Opened{" "}
                    {new Intl.DateTimeFormat("en-GB", {
                      timeZone: zone,
                      dateStyle: "medium",
                      timeStyle: "short",
                    }).format(new Date(drawer.openedAt))}
                  </p>
                  {Object.entries(drawer.currencyBalances).map(([code, balance]) => (
                    <div key={code} className="grid gap-2 text-sm sm:grid-cols-2">
                      <span>
                        Opening {formatMinor(balance.openingFloatMinor, code)}
                        {drawer.expectedHidden
                          ? "; count without the expected figure (blind count)"
                          : `; expected ${formatMinor(balance.expectedCashMinor, code)}`}
                      </span>
                      {drawer.status === "OPEN" ? (
                        <label>
                          Counted {code}
                          <input
                            aria-label={`Counted ${code} ${drawer.id}`}
                            inputMode="decimal"
                            value={counts[`${drawer.id}:${code}`] ?? ""}
                            onChange={(e) =>
                              setCounts((values) => ({
                                ...values,
                                [`${drawer.id}:${code}`]: e.target.value,
                              }))
                            }
                            className="mt-1 w-full rounded-md border p-2"
                          />
                          {!drawer.expectedHidden && (
                            <span className="mt-1 block">
                              Variance: {varianceFor(drawer.id, code, balance.expectedCashMinor)}
                            </span>
                          )}
                        </label>
                      ) : (
                        <span>
                          Counted{" "}
                          {balance.countedCashMinor === undefined
                            ? "Not recorded"
                            : formatMinor(balance.countedCashMinor, code)}
                        </span>
                      )}
                    </div>
                  ))}
                  {drawer.status === "OPEN" && (
                    <label className="block text-sm">
                      Variance explanation
                      <input
                        value={reasons[drawer.id] ?? ""}
                        onChange={(e) =>
                          setReasons((values) => ({ ...values, [drawer.id]: e.target.value }))
                        }
                        className="mt-1 w-full rounded-md border p-2"
                      />
                    </label>
                  )}
                </fieldset>
              ))}
              <h3 className="font-semibold">3. Review outstanding obligations</h3>
              {pendingPayments > 0 && (
                <p role="alert">
                  {pendingPayments} unresolved payment confirmation(s) must be resolved before
                  closing.
                </p>
              )}
              {!targetShift && <MarketplaceReview rows={marketplace} />}
              {!targetShift && mpesa && (
                <>
                  <MpesaDaySummaryView summary={mpesa} />
                  {mpesa.stillToMatch.length > 0 && (
                    <label className="block text-sm">
                      Why can't these M-Pesa payments be matched today?
                      <textarea
                        aria-label="M-Pesa carry-over reason"
                        value={mpesaReason}
                        onChange={(e) => setMpesaReason(e.target.value)}
                        rows={2}
                        className="mt-1 w-full rounded-md border p-2"
                      />
                    </label>
                  )}
                </>
              )}
              <ul className="space-y-1 text-sm">
                {readiness.map((issue) => (
                  <li key={issue.id}>
                    {issue.code === "UNSETTLED_INVOICE"
                      ? "Reported receivable"
                      : issue.code === "OPEN_CASH_DRAWER" &&
                          policy.mode === "SUPERVISOR_DAILY_CLOSE"
                        ? "Finalized with this close"
                        : "Requires review"}
                    : {issue.message} ({issue.sourceId})
                  </li>
                ))}
              </ul>
              {notice && (
                <p role="alert" className="text-sm text-destructive">
                  {notice}
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-3 text-sm">
              <h3 className="font-semibold">Confirm closure</h3>
              <p>
                Invoiced: {formatMinor(projection.invoicedMinor, currency)}. Collections:{" "}
                {formatMinor(projection.collectedMinor, currency)}.
              </p>
              {countsNeeded.map((drawer) => (
                <div key={drawer.id} className="border-t py-2">
                  <strong>Cashier {drawer.employeeId}</strong>
                  {Object.entries(drawer.currencyBalances).map(([code, balance]) => (
                    <p key={code}>
                      {drawer.expectedHidden
                        ? `${code}: counted ${counts[`${drawer.id}:${code}`]}.`
                        : `${code}: expected ${formatMinor(balance.expectedCashMinor, code)}; counted ${counts[`${drawer.id}:${code}`]}; variance ${varianceFor(drawer.id, code, balance.expectedCashMinor)}.`}
                    </p>
                  ))}
                  {reasons[drawer.id] && <p>Reason: {reasons[drawer.id]}</p>}
                </div>
              ))}
              {!targetShift && mpesa?.stillToMatch.length ? (
                <p>
                  M-Pesa not on a bill: {formatMinor(mpesa.stillToMatchMinor, mpesa.currency)} (
                  {mpesa.stillToMatch.length}), carried over because: {mpesaReason.trim()}
                </p>
              ) : null}
              <p>Once closed, this day can&apos;t be changed.</p>
              {confirmFingerprint !== fingerprint && (
                <p role="alert">Financial state changed. Return to review before confirming.</p>
              )}
              {notice && <p role="alert">{notice}</p>}
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              ref={cancel}
              disabled={busy}
              onClick={() => setOpen(false)}
              className="rounded-md border border-border px-4 py-2 text-sm disabled:opacity-50"
            >
              Cancel
            </button>
            {confirmFingerprint && (
              <Btn disabled={busy} onClick={() => setConfirmFingerprint(null)}>
                Back to review
              </Btn>
            )}
            <Btn
              variant="primary"
              disabled={
                busy ||
                unavailable ||
                !canClose ||
                (!!confirmFingerprint && confirmFingerprint !== fingerprint)
              }
              onClick={() => {
                if (confirmFingerprint) void submit();
                else {
                  try {
                    if (targetShift || policy.mode === "SUPERVISOR_DAILY_CLOSE") readCounts();
                    if (!targetShift && mpesa?.stillToMatch.length && mpesaReason.trim().length < 5)
                      throw new Error(
                        "Say why the M-Pesa payments not on a bill are being carried over",
                      );
                    setConfirmFingerprint(fingerprint);
                    setNotice("");
                  } catch (e) {
                    setNotice(e instanceof Error ? e.message : "Check cash counts");
                  }
                }
              }}
            >
              {busy
                ? "Closing..."
                : confirmFingerprint
                  ? targetShift
                    ? "Confirm & End Shift"
                    : "Confirm & Close Business Day"
                  : "Review confirmation"}
            </Btn>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}
