import { describe, expect, it } from "vitest";
import { buildModuleAccessProfile, moduleDecision } from "@/platform/module-access-registry";
import { permissions } from "@/platform/permissions";
import type { DayClose } from "@/payments/types";
import {
  canUseUnifiedDailyClose,
  confirmedDailySnapshots,
  reviewPeriodBounds,
  scopedClosingDays,
} from "./period-close-review";

const profile = (granted: string[]) =>
  buildModuleAccessProfile({
    permissions: granted,
    organizationalScopes: ["BRANCH"],
    entitlements: [],
    entitlementsEnforced: false,
  });

describe("unified period close review", () => {
  it("closes the day on Period Close for payment-only users without granting accounting access", () => {
    // Period Close is the only daily-closing page, so payment staff reach it to close the day,
    // but the monthly, quarterly and annual finance reviews stay with accounting access.
    const paymentOnly = [permissions.paymentsView, permissions.cashClose];
    expect(canUseUnifiedDailyClose(profile(paymentOnly), paymentOnly)).toBe(true);
    expect(moduleDecision(profile(paymentOnly), "accounting")?.route).toBe(false);
    const accountingOnly = [permissions.accountingView];
    expect(canUseUnifiedDailyClose(profile(accountingOnly), accountingOnly)).toBe(false);
    const both = [...paymentOnly, permissions.accountingView];
    expect(canUseUnifiedDailyClose(profile(both), both)).toBe(true);
    const existingFinance = [
      permissions.accountingView,
      permissions.financeView,
      permissions.financeManage,
    ];
    expect(canUseUnifiedDailyClose(profile(existingFinance), existingFinance)).toBe(true);
  });

  it("uses calendar boundaries, including leap days and year-end", () => {
    expect(reviewPeriodBounds("monthly", "2024-02")).toEqual({
      start: "2024-02-01",
      end: "2024-02-29",
    });
    expect(reviewPeriodBounds("quarterly", "2026-11")).toEqual({
      start: "2026-10-01",
      end: "2026-12-31",
    });
    expect(reviewPeriodBounds("annual", "2026-01")).toEqual({
      start: "2026-01-01",
      end: "2026-12-31",
    });
    expect(reviewPeriodBounds("monthly", "2026-13")).toBeNull();
    expect(reviewPeriodBounds("monthly", "")).toBeNull();
  });

  it("does not mix branches, tenants or count reopened records as finalized days", () => {
    const row = (businessDate: string, branchId: string, tenantId: string): DayClose => ({
      id: [tenantId, branchId, businessDate].join(":"),
      tenantId,
      branchId,
      businessDate,
      status: "REOPENED",
      unresolvedExceptionIds: [],
      readiness: [],
      snapshots: [],
      createdAt: "",
      updatedAt: "",
    });
    const rows = [
      row("2026-11-15", "a", "tenant"),
      row("2026-11-16", "b", "tenant"),
      row("2026-11-17", "a", "other"),
      row("2026-12-01", "a", "tenant"),
    ];
    const selected = scopedClosingDays(rows, "tenant", "a", {
      start: "2026-11-01",
      end: "2026-11-30",
    });
    expect(selected).toEqual([rows[0]]);
    expect(confirmedDailySnapshots(selected)).toEqual([]);
  });
});
