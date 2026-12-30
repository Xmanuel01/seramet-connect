import { createElement as e } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ResponsiveTable } from "./ResponsiveTable";
import { TH, TD } from "./ui";

describe("mobile record presentation", () => {
  it("derives current headings, keeps one live control and retains row content", () => {
    const html = renderToStaticMarkup(
      e(
        ResponsiveTable,
        { className: "w-full min-w-[720px]" },
        e("thead", null, e("tr", null, e(TH, null, "Order"), e(TH, null, "Total"), e(TH))),
        e(
          "tbody",
          null,
          e(
            "tr",
            null,
            e(TD, null, "ORD-1"),
            e(TD, null, "KSh 500"),
            e(TD, null, e("button", { type: "button" }, "View")),
          ),
        ),
      ),
    );
    expect(html).toContain("seramet-record-table");
    expect(html).toContain('data-mobile-label="Total"');
    expect(html).toContain('data-mobile-label="Actions"');
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain("KSh 500");
    expect(html).toContain('scope="col"');
    expect(html).toContain("min-w-[720px]");
  });
  it("preserves spanning summary and empty rows", () => {
    const html = renderToStaticMarkup(
      e(
        ResponsiveTable,
        null,
        e("thead", null, e("tr", null, e("th", null, "Item"), e("th", null, "Cost"))),
        e("tbody", null, e("tr", null, e("td", { colSpan: 2 }, "No records"))),
      ),
    );
    expect(html).toContain("data-mobile-full-row");
    expect(html).toContain('colSpan="2"');
  });
  it("keeps interactive headings and complex rows in an accessible scrollable table", () => {
    const html = renderToStaticMarkup(
      e(
        ResponsiveTable,
        { "aria-label": "Access matrix" },
        e(
          "thead",
          null,
          e("tr", null, e("th", null, e("button", null, "Sort")), e("th", null, "Role")),
        ),
        e("tbody", null, e("tr", null, e("td", null, "A"), e("td", null, "B"))),
      ),
    );
    expect(html).toContain("seramet-matrix-scroll");
    expect(html).not.toContain("seramet-record-table");
    expect(html).toContain("Access matrix — scrollable table");
    expect(html).toContain("Sort");
    const matrix = renderToStaticMarkup(
      e(
        ResponsiveTable,
        { mobileMode: "matrix" },
        e("thead", null, e("tr", null, e("th", null, "A"))),
        e("tbody", null, e("tr", null, e("td", null, "1"))),
      ),
    );
    expect(matrix).toContain("seramet-matrix-scroll");
  });
  it("folds a record into one phone line and keeps the rest behind a labelled button", () => {
    const table = (phoneRow?: { end: number; under: number[] }) =>
      renderToStaticMarkup(
        e(
          ResponsiveTable,
          { phoneRow },
          e(
            "thead",
            null,
            e("tr", null, e(TH, null, "Employee"), e(TH, null, "Late"), e(TH, null, "Net pay")),
          ),
          e(
            "tbody",
            null,
            e("tr", { key: "a" }, e(TD, null, "Amina"), e(TD, null, "5"), e(TD, null, "KSh 500")),
          ),
        ),
      );
    const folded = table({ end: 2, under: [] });
    expect(folded).toContain('data-phone-row="closed"');
    expect(folded).toContain('data-phone-part="rest"');
    expect(folded).toContain('aria-expanded="false"');
    // Nothing to open: no button that does nothing.
    const short = table({ end: 2, under: [1] });
    expect(short).toContain('data-phone-row="short"');
    expect(short).not.toContain("<button");
    expect(table()).not.toContain("data-phone");
  });
});
