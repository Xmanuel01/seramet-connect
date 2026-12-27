import { reportTabs, type ReportCell, type TradingReport } from "@/finance/end-of-day";
import { majorFromMinor, minorDigits } from "@/payments/money";
import type { Row } from "write-excel-file/browser";

export function workbookSheets(report: TradingReport) {
  const digits = minorDigits(report.currency);
  const format = "#,##0" + (digits ? "." + "0".repeat(digits) : "");
  const row = (values: ReportCell[], bold = false): Row =>
    values.map((value) => {
      const style = bold ? { fontWeight: "bold" as const } : {};
      if (typeof value === "object")
        return {
          ...style,
          value: majorFromMinor(value.minor, report.currency),
          type: Number,
          format,
        };
      // Explicit string cells keep user-entered category and method names out of formulas.
      return typeof value === "number"
        ? { ...style, value, type: Number }
        : { ...style, value, type: String };
    });
  return reportTabs.map((sheet) => {
    const data: Row[] = [
      row(["End of day", report.branch, sheet, report.currency], true),
      row([report.from, report.to, report.timeZone]),
    ];
    for (const section of report.sections[sheet]) {
      data.push([], row([section.title], true), row(section.columns, true));
      for (const values of section.rows) data.push(row(values));
      for (const values of section.totals ?? []) data.push(row(values, true));
    }
    return { sheet, data, columns: [34, 26, 32, 22, 22, 22, 22, 22].map((width) => ({ width })) };
  });
}

export async function exportTradingReport(report: TradingReport) {
  const { default: write } = await import("write-excel-file/browser");
  await write(workbookSheets(report)).toFile(
    "end-of-day-" + report.from.slice(0, 10) + "-" + report.to.slice(0, 10) + ".xlsx",
  );
}

export function printTradingReport(content: HTMLElement) {
  // Isolate the selected report from the navigation and closing forms.
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.title = "End of day print";
  document.body.append(frame);
  try {
    const target = frame.contentDocument;
    const win = frame.contentWindow;
    if (!target || !win) throw new Error("Print unavailable");
    target.title = "End of day";
    const style = target.createElement("style");
    style.textContent =
      "body{font:10pt sans-serif;color:black}h3,h4{break-after:avoid}table{border-collapse:collapse;width:100%;margin-bottom:14pt}th,td{padding:4pt;text-align:right;overflow-wrap:anywhere;border-bottom:1px solid #bbb}th:first-child,td:first-child{text-align:left}tr{break-inside:avoid}tfoot{display:table-row-group;font-weight:bold}";
    target.head.append(style);
    target.body.append(content.cloneNode(true));
    win.addEventListener("afterprint", () => frame.remove(), { once: true });
    win.focus();
    win.print();
    window.setTimeout(() => frame.remove(), 120000);
  } catch (error) {
    frame.remove();
    throw error;
  }
}
