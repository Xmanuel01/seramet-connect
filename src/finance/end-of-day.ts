import { shiftBusinessDate } from "@/lib/business-date";

export const reportTabs = ["Summary", "Detailed", "Analysis", "Shifts"] as const;
export type ReportTab = (typeof reportTabs)[number];
export type ReportCell = string | number | { minor: number };
export type ReportSection = {
  title: string;
  columns: string[];
  rows: ReportCell[][];
  totals?: ReportCell[][];
};
export type TradingReport = {
  tenantId: string;
  branchId: string;
  branch: string;
  currency: string;
  timeZone: string;
  from: string;
  to: string;
  businessDate?: string;
  sections: Record<ReportTab, ReportSection[]>;
};

export function tradingHours(date: string, cutoff: number) {
  const clock = (seconds: number) => new Date(seconds * 1000).toISOString().slice(11, 19);
  return {
    from: date + "T" + clock(cutoff * 60),
    to: shiftBusinessDate(date, cutoff ? 1 : 0) + "T" + clock(cutoff * 60 - 1),
  };
}

export function validReportRange(from: string, to: string) {
  const valid = (value: string) =>
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value + "Z")) &&
    new Date(value + "Z").toISOString().slice(0, 19) === value;
  return (
    valid(from) &&
    valid(to) &&
    from <= to &&
    Date.parse(to + "Z") - Date.parse(from + "Z") < 31 * 86400000
  );
}
