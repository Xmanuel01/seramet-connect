import { Download } from "lucide-react";
import { ClosingDeliveryStatus } from "@/components/app/ClosingDeliveryStatus";
import { MpesaDaySummaryView } from "@/components/app/MpesaDaySummaryView";
import { Btn, Status } from "@/components/app/ui";
import { getSerametAccessToken } from "@/lib/access-token";
import { useAppContext } from "@/lib/app-context";
import type { MarketplaceDayRow } from "@/payments/marketplace-day-summary";
import { formatMinor } from "@/payments/money";
import type { DayClose } from "@/payments/types";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";

function MarketplaceReview({
  rows,
  nameOf,
}: {
  rows: MarketplaceDayRow[];
  nameOf: (connectionId: string) => string | undefined;
}) {
  return (
    <section className="w-full space-y-2 text-sm">
      {rows.map((row) => (
        <div key={row.connectionId + row.currency} className="border-t py-2">
          <strong>{row.displayName ?? nameOf(row.connectionId) ?? row.providerId}</strong>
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

/** Saved closing reports, newest first, with their PDF and email status. */
export function ClosingReports({
  days,
  limit,
  onNotice,
}: {
  days: DayClose[];
  limit?: number;
  onNotice: (notice: string) => void;
}) {
  const { activeTenantId, branchId, hasPermission } = useAppContext();
  const canReviewMarketplace = hasPermission(permissions.financeView);
  const names = new Map(
    getConfigurationRepository()
      .listMarketplaceNames(activeTenantId, branchId)
      .map((row) => [row.id, row.displayName]),
  );
  const nameOf = (connectionId: string) => names.get(connectionId);
  async function download(dayId: string, revision: number) {
    onNotice("");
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
      const reportDate = days.find((day) => day.id === dayId)?.businessDate ?? dayId;
      anchor.download = `daily-closing-${reportDate}-r${revision}.pdf`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "Report unavailable");
    }
  }
  return (
    <div className="px-4 pb-4 pt-1">
      {days.length === 0 && (
        <p className="mt-2 text-sm text-muted-foreground">No closing records for this branch.</p>
      )}
      {[...days]
        .sort((a, b) => b.businessDate.localeCompare(a.businessDate))
        .slice(0, limit)
        .flatMap((day) =>
          day.snapshots
            .filter((s) => s.dailyReport)
            .map((snapshot) => (
              <div
                key={`${day.id}:${snapshot.revision}`}
                role="group"
                aria-label={`Closing report ${day.businessDate} revision ${snapshot.revision}`}
                className="flex flex-wrap items-center justify-between gap-3 border-b py-3 text-sm last:border-b-0"
              >
                <div>
                  <span className="font-semibold">{day.businessDate}</span>
                  <span className="text-muted-foreground">
                    {" "}
                    · Revision {snapshot.revision}
                  </span>{" "}
                  <Status>{day.status}</Status>
                </div>
                {canReviewMarketplace && !!snapshot.dailyReport?.marketplace?.length && (
                  <details className="w-full text-sm">
                    <summary className="cursor-pointer text-muted-foreground">
                      Delivery apps for this close
                    </summary>
                    <MarketplaceReview rows={snapshot.dailyReport.marketplace} nameOf={nameOf} />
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
}
