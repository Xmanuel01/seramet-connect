import { useState } from "react";
import { RichDocumentPreview } from "./DocumentTextPreview";
import {
  documents,
  fields,
  maxRows,
  richRows,
  textRows,
  type Cell,
  type Templates,
  type TemplateKey,
  type TemplateRow,
} from "@/printing/template-rows";
import type { PrintTypography } from "@/printing/receipt-payment";

const control =
  "min-w-0 max-w-full rounded border border-border bg-card px-2 py-1.5 text-xs disabled:opacity-50";
const action = control + " hover:bg-muted";
const blank = (): Cell => ({ text: "", align: "left", span: 1, bold: false });
export function PrintTemplateDesigner({
  templates,
  onChange,
  disabled,
  branch,
  typography,
}: {
  templates: Templates;
  onChange: (value: Templates) => void;
  disabled: boolean;
  branch: string;
  typography: PrintTypography;
}) {
  const [open, setOpen] = useState(false);
  const [doc, setDoc] = useState<TemplateKey>("RECEIPT");
  const [side, setSide] = useState<"top" | "bottom">("bottom");
  const [paper, setPaper] = useState<"58mm" | "80mm" | "A4">("80mm");
  const [textMode, setTextMode] = useState(false);
  const layout = templates[doc] ?? { top: [], bottom: [] };
  const rows = layout[side];
  const count = layout.top.length + layout.bottom.length;
  function change(next: TemplateRow[]) {
    onChange({ ...templates, [doc]: { ...layout, [side]: next } });
  }
  function replace(i: number, row: TemplateRow) {
    change(rows.map((r, j) => (i === j ? row : r)));
  }
  function move(i: number, delta: number) {
    const next = rows.slice();
    next.splice(i + delta, 0, ...next.splice(i, 1));
    change(next);
  }
  const sample = {
    Branch: branch,
    Date: "18 Dec 2026",
    Reference: "DEMO-01",
    Type: "Dine-in",
    Table: "4",
    "Requested by": "Sample staff",
  };
  const title = documents[doc].toUpperCase() + " · STANDARD CONTENT";
  const width = paper === "58mm" ? 32 : paper === "80mm" ? 42 : 78;
  return (
    <details
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="min-w-0 rounded-lg border border-border p-3"
    >
      <summary className="cursor-pointer text-sm font-semibold">Print template designer</summary>
      <div className="mt-3 grid min-w-0 gap-3 text-xs">
        <p>
          Choose a document and add rows above or below its standard content. Items, totals, payment
          details and fiscal information stay in place. Save below to apply changes to this branch.
        </p>
        <div className="flex flex-wrap gap-2">
          <select
            aria-label="Document"
            className={control}
            value={doc}
            onChange={(e) => {
              setDoc(e.target.value as TemplateKey);
              if (paper === "A4") setPaper("80mm");
            }}
          >
            {Object.entries(documents).map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </select>
          <select
            aria-label="Position"
            className={control}
            value={side}
            onChange={(e) => setSide(e.target.value as typeof side)}
          >
            <option value="top">Above ({layout.top.length})</option>
            <option value="bottom">Below ({layout.bottom.length})</option>
          </select>
        </div>
        <fieldset disabled={disabled} className="grid min-w-0 gap-3">
          {rows.map((row, i) => {
            const update = (cells: Cell[]) => {
              if (row.kind === "cells") replace(i, { ...row, cells });
            };
            return (
              <div key={i} className="grid min-w-0 gap-2 rounded-md border border-border p-2">
                <div className="flex flex-wrap items-center gap-1">
                  <strong className="mr-auto">
                    Row {i + 1} ·{" "}
                    {
                      { cells: "Cells", line: "Divider", space: "Space", qr: "Reference QR" }[
                        row.kind
                      ]
                    }
                  </strong>
                  <button
                    type="button"
                    className={action}
                    disabled={!i}
                    aria-label={`Move row ${i + 1} up`}
                    onClick={() => move(i, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className={action}
                    disabled={i === rows.length - 1}
                    aria-label={`Move row ${i + 1} down`}
                    onClick={() => move(i, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className={action}
                    disabled={count >= maxRows}
                    onClick={() => change([...rows.slice(0, i), row, ...rows.slice(i)])}
                  >
                    Duplicate
                  </button>
                  <button
                    type="button"
                    className={action}
                    onClick={() => change(rows.filter((_, j) => i !== j))}
                  >
                    Remove row
                  </button>
                </div>
                {row.kind === "cells" && (
                  <>
                    {row.cells.map((cell, j) => {
                      const edit = (patch: Partial<Cell>) =>
                        update(row.cells.map((c, k) => (j === k ? { ...c, ...patch } : c)));
                      const label = `Row ${i + 1} cell ${j + 1}`;
                      const right = row.cells[j + 1];
                      const canMerge =
                        right &&
                        cell.span + right.span <= 3 &&
                        !cell.field &&
                        !right.field &&
                        cell.text.length + right.text.length < 64;
                      return (
                        <div key={j} className="flex flex-wrap items-center gap-1.5">
                          <span>{j + 1}</span>
                          <input
                            aria-label={label + " text"}
                            placeholder={cell.field ? "Optional label" : "Enter text"}
                            className={control + " w-32 grow"}
                            maxLength={64}
                            value={cell.text}
                            onChange={(e) => edit({ text: e.target.value })}
                          />
                          <select
                            aria-label={label + " field"}
                            className={control}
                            value={cell.field ?? ""}
                            onChange={(e) =>
                              edit({ field: (e.target.value || undefined) as Cell["field"] })
                            }
                          >
                            <option value="">Text only</option>
                            {fields
                              .filter(
                                (f) =>
                                  doc !== "INVOICE" || ["Branch", "Reference", "Date"].includes(f),
                              )
                              .map((f) => (
                                <option key={f}>{f}</option>
                              ))}
                          </select>
                          <select
                            aria-label={label + " alignment"}
                            className={control}
                            value={cell.align}
                            onChange={(e) => edit({ align: e.target.value as Cell["align"] })}
                          >
                            <option value="left">Left</option>
                            <option value="center">Centre</option>
                            <option value="right">Right</option>
                          </select>
                          <select
                            aria-label={label + " width"}
                            className={control}
                            value={cell.span}
                            onChange={(e) => edit({ span: Number(e.target.value) })}
                          >
                            {[1, 2, 3].map((n) => (
                              <option key={n} value={n}>
                                {n}× width
                              </option>
                            ))}
                          </select>
                          <label>
                            <input
                              type="checkbox"
                              checked={cell.bold}
                              onChange={(e) => edit({ bold: e.target.checked })}
                            />{" "}
                            Bold
                          </label>
                          {right && (
                            <button
                              type="button"
                              className={action}
                              disabled={!canMerge}
                              title="Merge adjacent text cells up to 3× width and 64 characters"
                              onClick={() =>
                                update([
                                  ...row.cells.slice(0, j),
                                  {
                                    ...cell,
                                    text: [cell.text, right.text].filter(Boolean).join(" "),
                                    span: cell.span + right.span,
                                  },
                                  ...row.cells.slice(j + 2),
                                ])
                              }
                            >
                              Merge right
                            </button>
                          )}
                          {row.cells.length > 1 && (
                            <button
                              type="button"
                              className={action}
                              onClick={() => update(row.cells.filter((_, k) => k !== j))}
                            >
                              Remove cell
                            </button>
                          )}
                        </div>
                      );
                    })}
                    <div className="flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        className={action}
                        disabled={row.cells.length >= 3}
                        onClick={() => update([...row.cells, blank()])}
                      >
                        + Cell
                      </button>
                      <label>
                        <input
                          type="checkbox"
                          checked={row.border}
                          onChange={(e) => replace(i, { ...row, border: e.target.checked })}
                        />{" "}
                        Borders
                      </label>
                    </div>
                  </>
                )}
              </div>
            );
          })}
          <div className="flex flex-wrap items-center gap-2">
            {(["cells", "line", "space", "qr"] as const).map((kind) => (
              <button
                type="button"
                key={kind}
                className={action}
                disabled={count >= maxRows}
                onClick={() =>
                  change([
                    ...rows,
                    kind === "cells" ? { kind, border: false, cells: [blank()] } : { kind },
                  ])
                }
              >
                + {{ cells: "Row", line: "Divider", space: "Space", qr: "Reference QR" }[kind]}
              </button>
            ))}
            <span>
              {count}/{maxRows} rows
            </span>
            {count > 0 && (
              <button
                type="button"
                className={action}
                onClick={() => {
                  if (window.confirm("Clear all custom rows for this document? Save to apply."))
                    onChange({ ...templates, [doc]: undefined });
                }}
              >
                Reset document
              </button>
            )}
          </div>
        </fieldset>
        <div className="flex flex-wrap items-center gap-2">
          <strong>Sample layout</strong>
          <select
            className={control}
            aria-label="Preview paper"
            value={paper}
            onChange={(e) => setPaper(e.target.value as typeof paper)}
          >
            <option>58mm</option>
            <option>80mm</option>
            {["RECEIPT", "INVOICE", "BILL"].includes(doc) && <option>A4</option>}
          </select>
          {paper !== "A4" && (
            <label>
              <input
                type="checkbox"
                checked={textMode}
                onChange={(e) => setTextMode(e.target.checked)}
              />{" "}
              Text mode
            </label>
          )}
        </div>
        <div className="max-h-96 min-w-0 overflow-auto rounded border bg-white p-2">
          {!open ? null : paper === "A4" || textMode ? (
            <pre className="font-mono text-[11px] text-black">
              {[
                ...textRows(layout.top, sample, width),
                title,
                ...textRows(layout.bottom, sample, width),
              ].join("\n")}
            </pre>
          ) : (
            <RichDocumentPreview
              document={{
                v: 1,
                paper,
                typography,
                blocks: [
                  ...richRows(layout.top, sample),
                  { t: "text", runs: [{ s: "small", text: title }], align: "center", pad: 12 },
                  ...richRows(layout.bottom, sample),
                ],
              }}
            />
          )}
        </div>
        <p className="text-muted-foreground">
          The sample uses placeholder values. Missing fields print blank. Reference QR codes
          identify the document. Text printers and the A4 text preview show the reference as text.
        </p>
      </div>
    </details>
  );
}
