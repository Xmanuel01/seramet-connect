import { ResponsiveTable } from "@/components/app/ResponsiveTable";
import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Download, RefreshCcw } from "lucide-react";
import { AppShell } from "@/components/app/AppShell";
import { TotalsStrip } from "@/components/app/page-parts";
import { Btn, Panel, TD, TH } from "@/components/app/ui";
import { activeCurrency, formatMoney } from "@/lib/currency";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { useAppContext } from "@/lib/app-context";
import { getSerametAccessToken } from "@/lib/access-token";
import type { PayrollAttendanceRow } from "@/server/payroll-attendance";
import { PayrollRunPanel } from "@/finance/PayrollRunPanel";
import { majorFromMinor, minorDigits, parseMajorAmount } from "@/payments/money";

export const Route = createFileRoute("/payroll")({
  head: () => ({
    meta: [
      { title: "Payroll - Seramet" },
      {
        name: "description",
        content: "Monthly pay for your staff, with lateness deductions from their clock-ins.",
      },
    ],
  }),
  component: Payroll,
});

type PayrollRow = PayrollAttendanceRow & {
  basePay: number;
  lateDeduction: number;
  netPay: number;
};

function currentMonth(timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date()).slice(0, 7);
}

function hours(minutes: number) {
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function Payroll() {
  const {
    activeTenantId,
    branchId,
    branchRecords,
    isAllBranches,
    branchLabel,
    hasPermission,
    timeZone,
  } = useAppContext();
  const { state, mutate, backendStatus } = useTransactionEngine();
  const [month, setMonth] = useState(() => currentMonth(timeZone));
  const [staff, setStaff] = useState<{ scope: string; rows: PayrollAttendanceRow[] } | null>(null);
  // Single-branch payroll starts loading straight away, so it never flashes "No staff".
  const [loading, setLoading] = useState(!isAllBranches);
  const [notice, setNotice] = useState("");
  const [payDrafts, setPayDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const scope = `${activeTenantId}:${branchId}:${isAllBranches ? "ALL" : "BRANCH"}:${month}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const canEditPay = !isAllBranches && hasPermission("payroll.manage");
  const branchName = branchRecords.find((branch) => branch.id === branchId)?.name ?? branchId;
  const currency = activeCurrency();
  const digits = minorDigits(currency);

  const load = useCallback(async () => {
    if (isAllBranches) return;
    const requestScope = scope;
    setLoading(true);
    try {
      const token = getSerametAccessToken();
      const response = await fetch(
        `/api/seramet/attendance/payroll?branchId=${encodeURIComponent(branchId)}&month=${month}`,
        {
          headers: {
            "x-seramet-tenant-id": activeTenantId,
            "x-seramet-branch-id": branchId,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          signal: AbortSignal.timeout(15000),
        },
      );
      const body = (await response.json().catch(() => ({}))) as {
        employees?: PayrollAttendanceRow[];
        message?: string;
      };
      if (scopeRef.current !== requestScope) return;
      if (!response.ok) throw new Error(body.message ?? "Couldn't load payroll.");
      setStaff({ scope: requestScope, rows: body.employees ?? [] });
      setNotice("");
    } catch (error) {
      if (scopeRef.current === requestScope)
        setNotice(error instanceof Error ? error.message : "Couldn't load payroll.");
    } finally {
      if (scopeRef.current === requestScope) setLoading(false);
    }
  }, [activeTenantId, branchId, isAllBranches, month, scope]);

  useEffect(() => {
    setPayDrafts({});
    setNotice("");
    void load();
  }, [load]);

  // Pay amounts live with the audited transaction records; attendance comes from clock-ins.
  const rows: PayrollRow[] = (staff?.scope === scope ? staff.rows : []).map((employee) => {
    const pay = state.employees.find((record) => record.id === employee.id);
    const basePay = pay?.netMonthlyPay ?? 0;
    const workingMinutes = Math.max(
      1,
      (pay?.monthlyWorkDays ?? 26) * (pay?.standardDailyHours ?? 8) * 60,
    );
    // Worked out in the currency's smallest unit, so whole-unit currencies stay whole.
    const baseMinor = parseMajorAmount(basePay, currency);
    const deductionMinor = Math.min(
      baseMinor,
      Math.round((baseMinor * employee.lateMinutes) / workingMinutes),
    );
    return {
      ...employee,
      basePay,
      lateDeduction: majorFromMinor(deductionMinor, currency),
      netPay: majorFromMinor(baseMinor - deductionMinor, currency),
    };
  });
  const total = (key: "basePay" | "lateDeduction" | "netPay") =>
    rows.reduce((sum, row) => sum + row[key], 0);

  const savePay = async (row: PayrollRow, value: string) => {
    if (savingRef.current || !canEditPay) return;
    const nextPay = Number(value);
    const pattern = digits ? new RegExp(`^\\d+(?:\\.\\d{1,${digits}})?$`) : /^\d+$/;
    if (
      !pattern.test(value) ||
      !Number.isFinite(nextPay) ||
      !Number.isSafeInteger(Math.round(nextPay * 10 ** digits))
    ) {
      setNotice(
        digits
          ? `Enter the monthly pay as a number, with at most ${digits} decimal places.`
          : `Enter the monthly pay as a whole number of ${currency}.`,
      );
      return;
    }
    if (nextPay === row.basePay) return;
    const requestScope = scope;
    savingRef.current = true;
    setSaving(true);
    setNotice(`Saving ${row.name}'s pay…`);
    try {
      const result = await mutate("setEmployeeNetPay", {
        employeeId: row.id,
        netMonthlyPay: nextPay,
        name: row.name,
        branchId,
        branch: branchName,
        ...(row.jobTitle ? { role: row.jobTitle } : {}),
      });
      if (scopeRef.current !== requestScope) return;
      const saved = result.state.employees.find((employee) => employee.id === row.id);
      if (("offline" in result && result.offline) || saved?.netMonthlyPay !== nextPay)
        throw new Error("The pay change wasn't confirmed. Your entry is kept; try again.");
      setPayDrafts((drafts) => {
        const next = { ...drafts };
        delete next[row.id];
        return next;
      });
      setNotice(`${row.name}'s pay is saved.`);
    } catch (error) {
      if (scopeRef.current === requestScope)
        setNotice(error instanceof Error ? error.message : "The pay change wasn't saved.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const exportCsv = () => {
    const lines = [
      [
        "Employee",
        "Code",
        "Days",
        "Hours",
        "Late minutes",
        "Base pay",
        "Late deduction",
        "Net pay",
      ],
      ...rows.map((row) => [
        row.name,
        row.employeeCode ?? "",
        String(row.daysWorked),
        (row.workedMinutes / 60).toFixed(2),
        String(row.lateMinutes),
        row.basePay.toFixed(digits),
        row.lateDeduction.toFixed(digits),
        row.netPay.toFixed(digits),
      ]),
    ]
      .map((line) => line.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(","))
      .join("\n");
    const url = URL.createObjectURL(new Blob([lines], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `payroll-${branchName.replace(/\W+/g, "-").toLowerCase()}-${month}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <AppShell
      title="Payroll"
      subtitle={branchLabel}
      actions={
        <>
          <input
            type="month"
            aria-label="Month"
            className="h-9 rounded-md border border-border bg-card px-2 text-sm"
            value={month}
            max={currentMonth(timeZone)}
            onChange={(event) => event.target.value && setMonth(event.target.value)}
          />
          <Btn onClick={() => void load()} disabled={loading} title="Refresh">
            <RefreshCcw className="h-4 w-4" />
          </Btn>
          <Btn onClick={exportCsv} disabled={!rows.length}>
            <Download className="h-4 w-4" />
            Export
          </Btn>
        </>
      }
    >
      {isAllBranches ? (
        <p role="status" className="rounded-md border border-border bg-card p-4 text-sm">
          Pick a single branch to see its payroll.
        </p>
      ) : (
        <>
          <TotalsStrip
            items={[
              { label: "Monthly pay", value: formatMoney(total("basePay")) },
              {
                label: "Late deductions",
                value: formatMoney(total("lateDeduction")),
                warn: total("lateDeduction") > 0,
              },
              { label: "Net pay", value: formatMoney(total("netPay")) },
            ]}
          />
          <p className="mt-2 text-xs text-muted-foreground">
            Net pay is monthly pay less lateness. It leaves out taxes and statutory deductions.
          </p>
          {notice && (
            <p
              role="status"
              className="mt-4 rounded-md border border-border bg-card px-4 py-3 text-sm"
            >
              {notice}
            </p>
          )}
          <Panel className="mt-4 overflow-x-auto">
            <ResponsiveTable
              className="w-full min-w-[820px]"
              phoneRow={{ end: 6, under: [1, 2, 5] }}
            >
              <thead>
                <tr>
                  <TH>Employee</TH>
                  <TH className="text-right">Days</TH>
                  <TH className="text-right">Hours</TH>
                  <TH className="text-right">Late (min)</TH>
                  <TH className="text-right">Monthly pay</TH>
                  <TH className="text-right">Late deduction</TH>
                  <TH className="text-right">Net pay</TH>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id} className="hover:bg-secondary/50">
                    <TD>
                      <div className="font-semibold">
                        {row.name}
                        {row.left ? (
                          <span className="ml-2 text-xs font-normal text-muted-foreground">
                            Left
                          </span>
                        ) : null}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {[row.employeeCode, row.jobTitle].filter(Boolean).join(" · ")}
                        {row.openShifts
                          ? ` · ${row.openShifts} shift${row.openShifts === 1 ? "" : "s"} still open`
                          : ""}
                      </div>
                    </TD>
                    <TD className="num text-right">{row.daysWorked}</TD>
                    <TD className="num text-right">{hours(row.workedMinutes)}</TD>
                    <TD className="num text-right">{row.lateMinutes}</TD>
                    <TD className="text-right">
                      <input
                        inputMode="decimal"
                        aria-label={`Monthly pay for ${row.name}`}
                        disabled={!canEditPay || saving || backendStatus === "loading"}
                        value={payDrafts[row.id] ?? String(row.basePay)}
                        onChange={(event) =>
                          setPayDrafts((drafts) => ({ ...drafts, [row.id]: event.target.value }))
                        }
                        onBlur={(event) => void savePay(row, event.target.value.trim())}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") event.currentTarget.blur();
                        }}
                        className="num h-8 w-28 rounded-md border border-border bg-card px-2 text-right text-[12px] font-semibold outline-none focus:border-primary"
                      />
                    </TD>
                    <TD
                      {...(row.lateDeduction ? {} : { "data-phone-empty": "" })}
                      className={`num text-right ${row.lateDeduction ? "text-danger" : "text-muted-foreground"}`}
                    >
                      {row.lateDeduction ? formatMoney(row.lateDeduction) : "—"}
                    </TD>
                    <TD className="num text-right font-semibold">{formatMoney(row.netPay)}</TD>
                  </tr>
                ))}
                {!rows.length && (
                  <tr>
                    <TD colSpan={7} className="text-muted-foreground">
                      {loading
                        ? "Loading…"
                        : "No staff in this branch. Add them on the Employees page."}
                    </TD>
                  </tr>
                )}
              </tbody>
            </ResponsiveTable>
          </Panel>
          <PayrollRunPanel
            key={`${activeTenantId}:${branchId}:${month}`}
            month={month}
            staff={rows.map((row) => ({ id: row.id, name: row.name }))}
            canManage={canEditPay}
          />
        </>
      )}
    </AppShell>
  );
}
