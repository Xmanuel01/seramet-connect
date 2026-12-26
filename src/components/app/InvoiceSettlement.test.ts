import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InvoiceSettlement } from "./InvoiceSettlement";
import { Status } from "./ui";

describe("invoice settlement UI", () => {
  it("renders aligned colour-coded halves with the exact amounts and no separator", () => {
    const html = renderToStaticMarkup(
      createElement(InvoiceSettlement, {
        presentation: {
          kind: "split",
          provider: "Uber Eats",
          currency: "KES",
          cashDue: 544,
          providerDue: 56,
          cashPercent: (544 / 600) * 100,
        },
      }),
    );
    expect(html).toContain("grid-cols-2");
    expect(html).toContain("bg-warning-soft");
    expect(html).toContain("bg-success-soft");
    expect(html).toContain("Cash");
    expect(html).toContain("Uber Eats");
    expect(html).toContain("544");
    expect(html).toContain("56");
    expect(html).toContain(`width:${(544 / 600) * 100}%`);
    expect(html).not.toContain("·");
  });

  it("keeps a single settlement source minimal", () => {
    const html = renderToStaticMarkup(
      createElement(InvoiceSettlement, {
        presentation: { kind: "single", label: "Glovo" },
      }),
    );
    expect(html).toContain(">Glovo</span>");
    expect(html).not.toContain("grid-cols-2");
    expect(html).not.toContain("pays");
  });

  it("uses the same success tone for paid and receivable, and amber for cash due", () => {
    const html = (children: string) => renderToStaticMarkup(createElement(Status, { children }));
    expect(html("Paid")).toContain("bg-success-soft text-success");
    expect(html("Receivable")).toContain("bg-success-soft text-success");
    expect(html("Cash Due")).toContain("bg-warning-soft text-warning");
  });
});
