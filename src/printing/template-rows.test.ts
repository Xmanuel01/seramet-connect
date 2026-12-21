import { it, expect, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { renderRichDocument } from "../../printing-core/rich-render.mjs";
import { templateSchema, richRows, textRows, type TemplateRow } from "./template-rows";
import { readReceiptContact, defaultTypography } from "./receipt-payment";
import { SerametPrintService } from "@/lib/seramet-print-service";
import { createInvoicePdfBytes } from "@/lib/document-delivery";
import { printingAcceptanceFixtures } from "../../scripts/printing-acceptance-fixtures";
import { DEMO_TENANT_ID, DEMO_WESTLANDS_BRANCH_ID } from "@/platform/demo/default-demo-data";

const cell = { text: "Signed", align: "left", span: 1, bold: true } as const;
const rows: TemplateRow[] = [
  { kind: "line" },
  {
    kind: "cells",
    border: true,
    cells: [
      cell,
      { ...cell, align: "center", span: 2, text: "X".repeat(64) },
      { ...cell, text: "Ref", align: "right", field: "Reference" },
    ],
  },
  { kind: "space" },
  { kind: "qr" },
];
it("rejects control codes, unknown fields and excessive templates", () => {
  for (const cells of [
    [{ ...cell, text: "\x1b@" }],
    [{ ...cell, field: "total" }],
    [cell, cell, cell, cell],
    [],
    [{ ...cell, span: 0 }],
  ]) {
    const templates = { BILL: { top: [{ kind: "cells", border: true, cells }], bottom: [] } };
    expect(templateSchema.safeParse(templates).success).toBe(false);
    expect(readReceiptContact({ receiptContact: { templates } }).templates).toBeUndefined();
  }
  expect(
    templateSchema.safeParse({ RECEIPT: { top: rows, bottom: [...rows, ...rows, ...rows] } })
      .success,
  ).toBe(false);
});
it("wraps custom cells and renders both thermal widths", () => {
  for (const paper of ["58mm", "80mm"] as const) {
    const width = paper === "58mm" ? 32 : 42;
    const values = { Reference: "TEST-42" };
    const lines = textRows(rows, values, width);
    expect(lines.every((l) => l.length <= width)).toBe(true);
    expect(lines.join("").match(/X/g)).toHaveLength(64);
    const bitmap = renderRichDocument(
      { v: 1, paper, typography: defaultTypography, blocks: richRows(rows, values) },
      paper === "58mm" ? 384 : 576,
    );
    expect(bitmap.height).toBeGreaterThan(164);
  }
});
it("includes custom rows in a multi-page PDF without losing invoice totals", async () => {
  printingAcceptanceFixtures();
  const profile = SerametPrintService.getBranchHardwareProfile(
    DEMO_WESTLANDS_BRANCH_ID,
    DEMO_TENANT_ID,
  );
  profile.printIdentity.receiptContact = {
    phone: "",
    location: "",
    socials: [],
    templates: { INVOICE: { top: rows, bottom: rows } },
  };
  const spy = vi.spyOn(SerametPrintService, "getBranchHardwareProfile").mockReturnValue(profile);
  try {
    const bytes = createInvoicePdfBytes({
      id: "INV-123",
      customer: "Example",
      branch: profile.branch,
      issued: "Today",
      due: "Today",
      amount: 100,
      paid: 0,
      status: "Due",
      lines: Array(100).fill({ description: "Meal", quantity: 1, unitPrice: 1 }),
    });
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(1);
    const pdf = new TextDecoder().decode(bytes);
    expect(pdf).toContain("GRAND TOTAL");
    expect(pdf.match(/\(Signed\)/g)).toHaveLength(2);
    expect(pdf).not.toContain("NaN");
  } finally {
    spy.mockRestore();
  }
});
