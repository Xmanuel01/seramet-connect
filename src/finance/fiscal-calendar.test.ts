import { describe, expect, it } from "vitest";
import {
  defineFiscalPeriod,
  fiscalPeriodsForBusinessDate,
  fiscalPeriodsForYear,
} from "./fiscal-calendar";

const calendar = { tenantId: "tenant", branchId: "branch", startMonth: 7, currency: "KES" };

describe("fiscal calendar definitions", () => {
  it("supports non-calendar financial years and quarters", () => {
    expect(fiscalPeriodsForBusinessDate(calendar, "2026-01-01")).toMatchObject({
      monthly: {
        fiscalStartYear: 2025,
        ordinal: 7,
        startDate: "2026-01-01",
        endDate: "2026-01-31",
      },
      quarterly: {
        fiscalStartYear: 2025,
        ordinal: 3,
        startDate: "2026-01-01",
        endDate: "2026-03-31",
      },
      annual: { fiscalStartYear: 2025, ordinal: 1, startDate: "2025-07-01", endDate: "2026-06-30" },
    });
  });

  it("handles leap days and fiscal year transitions", () => {
    expect(fiscalPeriodsForBusinessDate(calendar, "2024-02-29").monthly.endDate).toBe("2024-02-29");
    expect(fiscalPeriodsForBusinessDate(calendar, "2026-06-30").annual.fiscalStartYear).toBe(2025);
    expect(fiscalPeriodsForBusinessDate(calendar, "2026-07-01").annual.fiscalStartYear).toBe(2026);
    expect(
      fiscalPeriodsForBusinessDate({ ...calendar, startMonth: 1 }, "2026-12-31").annual.endDate,
    ).toBe("2026-12-31");
  });

  it("partitions every supported fiscal start month without gaps or overlaps at the same granularity", () => {
    for (let startMonth = 1; startMonth <= 12; startMonth += 1) {
      const periods = fiscalPeriodsForYear({ ...calendar, startMonth }, 2024);
      expect(periods).toHaveLength(17);
      const annual = periods.find((period) => period.kind === "ANNUAL")!;
      for (const kind of ["MONTHLY", "QUARTERLY"]) {
        const rows = periods.filter((period) => period.kind === kind);
        expect(rows[0]?.startDate).toBe(annual.startDate);
        expect(rows.at(-1)?.endDate).toBe(annual.endDate);
        for (let i = 1; i < rows.length; i += 1) {
          expect(Date.parse(rows[i]!.startDate) - Date.parse(rows[i - 1]!.endDate)).toBe(86400000);
        }
      }
    }
  });

  it("rejects invalid calendar, year, ordinal and business date", () => {
    expect(() => fiscalPeriodsForYear({ ...calendar, startMonth: 13 }, 2026)).toThrow();
    expect(() => fiscalPeriodsForYear({ ...calendar, currency: "kes" }, 2026)).toThrow();
    expect(() => fiscalPeriodsForYear(calendar, 2026.5)).toThrow();
    expect(() =>
      defineFiscalPeriod(calendar, { fiscalStartYear: 2026, kind: "QUARTERLY", ordinal: 5 }),
    ).toThrow();
    expect(() => fiscalPeriodsForBusinessDate(calendar, "2026-02-29")).toThrow();
    expect(() => fiscalPeriodsForBusinessDate(calendar, "2026-07-01T00:00:00Z")).toThrow();
  });

  it("rejects business dates whose fiscal year falls outside 1900 to 9998, and accepts the edges", () => {
    const july = { ...calendar, startMonth: 7 };
    expect(() => fiscalPeriodsForBusinessDate(july, "1900-01-15")).toThrow("Invalid business date");
    expect(() => fiscalPeriodsForBusinessDate(july, "9999-07-01")).toThrow("Invalid business date");
    expect(fiscalPeriodsForBusinessDate(july, "1900-07-01").annual.fiscalStartYear).toBe(1900);
    expect(fiscalPeriodsForBusinessDate(july, "9999-06-30").annual.endDate).toBe("9999-06-30");
  });

  it("retains explicit tenant, branch and currency scope", () => {
    const other = { ...calendar, tenantId: "other", branchId: "other-branch", currency: "USD" };
    expect(
      fiscalPeriodsForYear(other, 2026).every(
        (period) =>
          period.tenantId === other.tenantId &&
          period.branchId === other.branchId &&
          period.currency === other.currency,
      ),
    ).toBe(true);
  });
});
