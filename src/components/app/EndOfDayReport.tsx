import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileSpreadsheet, Printer } from "lucide-react";
import { Btn, InfoTip } from "@/components/app/ui";
import { useAppContext } from "@/lib/app-context";
import { getSerametAccessToken } from "@/lib/access-token";
import { permissions } from "@/platform/permissions";
import { formatMinor } from "@/payments/money";
import {
  reportTabs,
  tradingHours,
  validReportRange,
  type TradingReport,
  type ReportTab,
  type ReportCell,
} from "@/finance/end-of-day";
import { exportTradingReport, printTradingReport } from "@/finance/end-of-day-export";

export function EndOfDayReport({
  date,
  cutoff,
  zone,
}: {
  date: string;
  cutoff: number;
  zone: string;
}) {
  const { activeTenantId, branchId, currentUser, hasPermission } = useAppContext();
  const [tab, setTab] = useState<ReportTab>("Summary");
  const hours = tradingHours(date, cutoff);
  const [draft, setDraft] = useState(hours);
  const [period, setPeriod] = useState(hours);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const content = useRef<HTMLDivElement>(null);
  const dirty = draft.from !== period.from || draft.to !== period.to;
  const valid = validReportRange(draft.from, draft.to);
  const query = useQuery({
    queryKey: [
      "trading-report",
      activeTenantId,
      branchId,
      currentUser.id,
      hasPermission(permissions.financeView),
      period,
    ],
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const token = getSerametAccessToken();
      const response = await fetch(
        "/api/seramet/daily-closing/trading-report?" + new URLSearchParams(period),
        {
          signal,
          headers: {
            ...(token ? { Authorization: "Bearer " + token } : {}),
            "x-seramet-tenant-id": activeTenantId,
            "x-seramet-branch-id": branchId,
          },
        },
      );
      if (!response.ok) throw new Error("Report unavailable");
      const result = (await response.json()) as TradingReport;
      if (
        result.tenantId !== activeTenantId ||
        result.branchId !== branchId ||
        result.from !== period.from ||
        result.to !== period.to ||
        result.timeZone !== zone
      )
        throw new Error("Report scope changed");
      return result;
    },
  });
  const report =
    dirty || query.isError || query.isFetching || query.isPaused ? undefined : query.data;
  const cells = (values: ReportCell[]) =>
    values.map((cell, i) => (
      <td className="px-2 py-2 text-right first:whitespace-normal first:text-left sm:px-3" key={i}>
        {typeof cell === "object" ? formatMinor(cell.minor, report!.currency) : cell}
      </td>
    ));
  return (
    <section aria-label="End of day report" className="min-w-0 space-y-4 p-4 text-sm">
      <div className="flex items-center gap-1">
        <h2 className="text-sm font-semibold">End of day report</h2>
        <InfoTip label="About End of day report">
          Live figures. Sales use the invoice date, payments the transaction date and shifts the
          opening date.
        </InfoTip>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="tablist" aria-label="End of day views" className="flex flex-wrap gap-1">
          {reportTabs.map((item) => (
            <button
              type="button"
              key={item}
              role="tab"
              aria-selected={tab === item}
              onClick={() => setTab(item)}
              className="rounded-md px-3 py-2 text-xs font-semibold hover:bg-secondary aria-selected:bg-primary aria-selected:text-primary-foreground"
            >
              {item}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <Btn
            disabled={!report}
            onClick={() => {
              setError("");
              try {
                if (content.current) printTradingReport(content.current);
              } catch {
                setError("Could not open the print dialog.");
              }
            }}
          >
            <Printer className="size-4" />
            Print
          </Btn>
          <Btn
            disabled={!report || exporting}
            onClick={async () => {
              if (!report) return;
              setExporting(true);
              setError("");
              try {
                await exportTradingReport(report);
              } catch {
                setError("Could not export the workbook. Try again.");
              } finally {
                setExporting(false);
              }
            }}
          >
            <FileSpreadsheet className="size-4" />
            {exporting ? "Exporting..." : "Export Excel"}
          </Btn>
        </div>
      </div>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          setError("");
          if (dirty) setPeriod(draft);
          else void query.refetch();
        }}
      >
        {(["from", "to"] as const).map((field) => (
          <label className="grid min-w-0 gap-1 text-xs" key={field}>
            {field === "from" ? "From" : "To"}
            <input
              required
              aria-label={field === "from" ? "From date & time" : "To date & time"}
              type="datetime-local"
              step="1"
              className="w-full min-w-0 rounded-md border bg-background p-2 text-sm"
              value={draft[field]}
              onChange={(e) => {
                const value = e.target.value;
                setDraft({ ...draft, [field]: value.length === 16 ? value + ":00" : value });
              }}
            />
          </label>
        ))}
        {dirty && (
          <Btn type="submit" variant="primary" disabled={!valid || query.isFetching}>
            Apply
          </Btn>
        )}
        {(draft.from !== hours.from || draft.to !== hours.to || dirty) && (
          <Btn
            onClick={() => {
              setDraft(hours);
              setPeriod(hours);
              setError("");
            }}
          >
            Full day
          </Btn>
        )}
      </form>
      {!valid ? (
        <p role="alert">Select a valid range of up to 31 days.</p>
      ) : dirty ? (
        <p role="status">Apply the new times to see the report.</p>
      ) : query.isPaused ? (
        <p role="status">Offline. Reconnect to load the report.</p>
      ) : query.isFetching ? (
        <p role="status">Loading report...</p>
      ) : query.isError ? (
        <p role="alert">Report unavailable. Refresh the page.</p>
      ) : null}
      {error && <p role="alert">{error}</p>}
      {report && (
        <div ref={content} role="tabpanel" aria-label={tab} className="min-w-0 space-y-4">
          {/* Hidden on screen, where the page already says it. The print copy has no app styles. */}
          <div className="sr-only">
            <h3 className="font-semibold">
              End of day: {tab} · {report.branch}
            </h3>
            <p className="text-xs text-muted-foreground">
              {report.from.replace("T", " ")} to {report.to.replace("T", " ")} · {report.timeZone} ·{" "}
              {report.currency}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Live report. Sales use invoice date, payments use transaction date and shifts use
              opening date.
            </p>
          </div>
          {!report.businessDate && (
            <p className="text-xs text-muted-foreground">
              Provider reconciliation is shown for full days only.
            </p>
          )}
          {report.sections[tab].map((section) => (
            <div key={section.title} className="min-w-0">
              <h4 className="border-b py-2 font-semibold">{section.title}</h4>
              <div className="overflow-x-auto">
                <table
                  aria-label={section.title}
                  className="w-full whitespace-nowrap text-xs tabular-nums"
                >
                  <thead className="bg-muted text-muted-foreground">
                    <tr>
                      {section.columns.map((column) => (
                        <th
                          scope="col"
                          key={column}
                          className="px-2 py-2 text-right font-medium first:text-left sm:px-3"
                        >
                          {column}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {section.rows.length ? (
                      section.rows.map((values, i) => <tr key={i}>{cells(values)}</tr>)
                    ) : (
                      <tr>
                        <td className="p-3 text-muted-foreground" colSpan={section.columns.length}>
                          No activity
                        </td>
                      </tr>
                    )}
                  </tbody>
                  <tfoot className="border-t font-semibold">
                    {section.totals?.map((values, i) => (
                      <tr key={i}>{cells(values)}</tr>
                    ))}
                  </tfoot>
                </table>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
