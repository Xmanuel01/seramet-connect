import { z } from "zod";
import type { RichBlock } from "../../printing-core/rich-render.mjs";
import { qrModules } from "./documents/approved-rich";

export const documents = {
  RECEIPT: "Receipt",
  INVOICE: "Invoice",
  BILL: "Bill",
  FOOD_KOT: "Kitchen order",
  BAR_TICKET: "Bar order",
  DISPATCH_TICKET: "Dispatch ticket",
};
export type TemplateKey = keyof typeof documents;
export const fields = ["Branch", "Reference", "Date", "Type", "Table", "Requested by"] as const;
export type RowValues = Partial<Record<(typeof fields)[number], string>>;
export const maxRows = 12;
const cellSchema = z
  .object({
    text: z
      .string()
      .max(64)
      .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u),
    field: z.enum(fields).optional(),
    align: z.enum(["left", "center", "right"]),
    bold: z.boolean(),
    span: z.number().int().min(1).max(3),
  })
  .strict();
const rowSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("cells"),
      cells: z.array(cellSchema).min(1).max(3),
      border: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal("line") }).strict(),
  z.object({ kind: z.literal("space") }).strict(),
  z.object({ kind: z.literal("qr") }).strict(),
]);
export type TemplateRow = z.infer<typeof rowSchema>;
export type Cell = z.infer<typeof cellSchema>;
const rows = z.array(rowSchema).max(maxRows);
const layout = z
  .object({ top: rows, bottom: rows })
  .strict()
  .refine((v) => v.top.length + v.bottom.length <= maxRows);
const invoiceLayout = layout.refine((v) =>
  [...v.top, ...v.bottom].every(
    (r) =>
      r.kind !== "cells" ||
      r.cells.every((c) => !c.field || ["Branch", "Reference", "Date"].includes(c.field)),
  ),
);
export const templateSchema = z
  .object({
    RECEIPT: layout.optional(),
    INVOICE: invoiceLayout.optional(),
    BILL: layout.optional(),
    FOOD_KOT: layout.optional(),
    BAR_TICKET: layout.optional(),
    DISPATCH_TICKET: layout.optional(),
  })
  .strict();
export type Templates = z.infer<typeof templateSchema>;

export function cellValue(cell: Cell, values: RowValues) {
  const field = cell.field ? values[cell.field]?.trim() : undefined;
  if (cell.field && (!field || field === "-")) return "";
  return [cell.text.trim(), field]
    .filter(Boolean)
    .join(" ")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
}

export function richRows(rows: TemplateRow[], values: RowValues): RichBlock[] {
  const blocks: RichBlock[] = [];
  const rule: RichBlock = { t: "rule", style: "solid" };
  for (const row of rows) {
    if (row.kind === "space") blocks.push({ t: "gap", h: 20 });
    if (row.kind === "line") blocks.push(rule);
    if (row.kind === "qr" && values.Reference) {
      const id = values.Reference;
      if (id.length <= 128)
        blocks.push({ t: "qr", modules: qrModules(id), align: "center", size: 164 });
      blocks.push({ t: "text", align: "center", runs: [{ s: "small", text: id }] });
    }
    if (row.kind !== "cells") continue;
    const cols = row.cells.map((cell) => ({
      w: cell.span,
      blocks: [
        {
          t: "text",
          align: cell.align,
          runs: [{ s: cell.bold ? "label" : "td", text: cellValue(cell, values) || " " }],
        } as RichBlock,
      ],
    }));
    if (row.border) blocks.push(rule);
    blocks.push(
      cols.length === 1 ? cols[0].blocks[0] : { t: "columns", cols, gap: 4, divider: row.border },
    );
    if (row.border) blocks.push(rule);
  }
  return blocks;
}

export function widths(cells: Cell[], room: number) {
  const total = cells.reduce((n, c) => n + c.span, 0);
  const sizes = cells.map((c) => Math.floor((room * c.span) / total));
  sizes[0] += room - sizes.reduce((a, b) => a + b, 0);
  return sizes;
}

export function textRows(rows: TemplateRow[], values: RowValues, width: number) {
  const out: string[] = [];
  for (const row of rows) {
    if (row.kind === "space") out.push("");
    if (row.kind === "line") out.push("-".repeat(width));
    if (row.kind === "qr" && values.Reference) out.push(...wrap(values.Reference, width));
    if (row.kind !== "cells") continue;
    const edge = row.border ? "|" : "";
    const sizes = widths(row.cells, width - row.cells.length + 1 - edge.length * 2);
    const parts = row.cells.map((c, i) => wrap(cellValue(c, values), sizes[i]));
    const rule = "+" + sizes.map((n) => "-".repeat(n)).join("+") + "+";
    if (row.border) out.push(rule);
    for (let j = 0; j < Math.max(1, ...parts.map((p) => p.length)); j++) {
      out.push(
        edge +
          parts
            .map((p, i) => {
              const t = p[j] ?? "",
                w = sizes[i],
                align = row.cells[i].align;
              const pad =
                align === "left"
                  ? 0
                  : align === "right"
                    ? w - t.length
                    : Math.floor((w - t.length) / 2);
              return (" ".repeat(pad) + t).padEnd(w);
            })
            .join(row.border ? "|" : " ") +
          edge,
      );
    }
    if (row.border) out.push(rule);
  }
  return out;
}

export function wrap(value: string, width: number) {
  const lines: string[] = [];
  let rest = value.replace(/[^\x20-\x7e]/g, "?").trim();
  while (rest.length > width) {
    const cut = rest.lastIndexOf(" ", width);
    const end = cut > 0 ? cut : width;
    lines.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  if (rest) lines.push(rest);
  return lines;
}
