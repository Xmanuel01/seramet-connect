import type { DayClose } from "@/payments/types";
import { canAccessPath, type ModuleAccessProfile } from "@/platform/module-access-registry";
import { permissions } from "@/platform/permissions";
import type { PermissionCode } from "@/platform/types";

export type PeriodReviewKind = "monthly" | "quarterly" | "annual";

export function canUseUnifiedDailyClose(
  moduleAccess: ModuleAccessProfile,
  granted: readonly PermissionCode[],
) {
  return (
    canAccessPath(moduleAccess, "/period-close") &&
    (canAccessPath(moduleAccess, "/payment-control") ||
      (granted.includes(permissions.financeView) && granted.includes(permissions.financeManage)))
  );
}

export function reviewPeriodBounds(kind: PeriodReviewKind, month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return null;
  const year = Number(month.slice(0, 4));
  const index = Number(month.slice(5)) - 1;
  if (year < 1900 || year > 9998) return null;
  const first = kind === "annual" ? 0 : kind === "quarterly" ? Math.floor(index / 3) * 3 : index;
  const length = kind === "annual" ? 12 : kind === "quarterly" ? 3 : 1;
  return {
    start: new Date(Date.UTC(year, first, 1)).toISOString().slice(0, 10),
    end: new Date(Date.UTC(year, first + length, 0)).toISOString().slice(0, 10),
  };
}

export function scopedClosingDays(
  days: readonly DayClose[],
  tenantId: string,
  branchId: string,
  bounds?: { start: string; end: string },
) {
  return days
    .filter(
      (day) =>
        day.tenantId === tenantId &&
        day.branchId === branchId &&
        (!bounds || (day.businessDate >= bounds.start && day.businessDate <= bounds.end)),
    )
    .sort((a, b) => b.businessDate.localeCompare(a.businessDate));
}

export function confirmedDailySnapshots(days: readonly DayClose[]) {
  return days.flatMap((day) =>
    day.status === "CLOSED" &&
    day.snapshot?.dailyReport &&
    day.snapshot.businessDate === day.businessDate &&
    day.snapshot.tenantId === day.tenantId &&
    day.snapshot.branchId === day.branchId
      ? [day.snapshot]
      : [],
  );
}
