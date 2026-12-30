import { ChevronDown } from "lucide-react";
import {
  Children,
  Fragment,
  cloneElement,
  isValidElement,
  useState,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type TableHTMLAttributes,
} from "react";
import { TH, TD } from "./ui";
import { cn } from "@/lib/utils";

type Element = ReactElement<Record<string, unknown>>;
type TableMode = "auto" | "matrix";

/**
 * How each row folds into one short line on a phone, by column number. Columns not named here
 * wait behind a tap on the row. Wider screens show the ordinary table.
 */
export type PhoneRow = {
  /** The name the row goes by. Default: the first column. */
  title?: number;
  /** A small picture before the name. */
  lead?: number;
  /** The one value worth seeing on the right. */
  end?: number;
  /** Short facts under the name. */
  under?: readonly number[];
  /** Facts under the name that make sense without their heading. */
  plain?: readonly number[];
};
type PhoneRows = PhoneRow & { open: ReadonlySet<string>; toggle: (key: string) => void };

const controls = "a,button,input,select,textarea,label,[role=menuitem]";

function phonePart(phone: PhoneRow, index: number) {
  if (index === (phone.title ?? 0)) return "title";
  if (index === phone.lead) return "lead";
  if (index === phone.end) return "end";
  return phone.under?.includes(index) ? "under" : "rest";
}

function elements(nodes: ReactNode): Element[] | null {
  const result: Element[] = [];
  for (const child of Children.toArray(nodes)) {
    if (!isValidElement<Record<string, unknown>>(child)) {
      if (typeof child === "string" && !child.trim()) continue;
      return null;
    }
    if (child.type === Fragment) return null; // Keep keyed expandable rows intact.
    result.push(child);
  }
  return result;
}

function textLabel(node: ReactNode): string | null {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (node == null || typeof node === "boolean") return "";
  const list = Children.toArray(node);
  const parts: string[] = [];
  for (const item of list) {
    if (typeof item === "string" || typeof item === "number") parts.push(String(item));
    else if (
      isValidElement<Record<string, unknown>>(item) &&
      (item.type === "span" || item.type === Fragment)
    ) {
      const label = textLabel(item.props.children as ReactNode);
      if (label === null) return null;
      parts.push(label);
    } else return null; // Keep interactive or complex column headings in a scrollable matrix.
  }
  return parts.join(" ").trim();
}

function childrenOf(element: Element) {
  return element.props.children as ReactNode;
}

function span(element: Element, key: "colSpan" | "rowSpan") {
  return Number(element.props[key] ?? 1);
}

function isCell(element: Element) {
  return (
    element.type === "td" || element.type === TD || element.type === "th" || element.type === TH
  );
}

/** Convert only unambiguous record tables. Complex tables keep their original structure and scroll. */
function mobileRecordSections(children: ReactNode, phone?: PhoneRows): ReactNode | null {
  const sections = elements(children);
  if (
    !sections ||
    sections.filter((section) => section.type === "thead").length !== 1 ||
    sections.some(
      (section) =>
        section.type !== "thead" && section.type !== "tbody" && section.type !== "caption",
    )
  )
    return null;
  const head = sections.find((section) => section.type === "thead")!;
  const headerRows = elements(childrenOf(head));
  if (headerRows?.length !== 1 || headerRows[0]!.type !== "tr") return null;
  const headerRow = headerRows[0]!;
  const headerCells = elements(childrenOf(headerRow));
  if (
    !headerCells?.length ||
    headerCells.some(
      (cell) =>
        (cell.type !== "th" && cell.type !== TH) ||
        span(cell, "colSpan") !== 1 ||
        span(cell, "rowSpan") !== 1,
    )
  )
    return null;
  const labels = headerCells.map((cell) => textLabel(childrenOf(cell))?.trim() ?? null);
  if (labels.some((label, index) => label === null || (!label && index !== labels.length - 1)))
    return null;
  const updated: ReactNode[] = [];
  for (const section of sections) {
    if (section.type === "caption") {
      updated.push(section);
      continue;
    }
    const rows = elements(childrenOf(section));
    if (!rows || rows.some((row) => row.type !== "tr")) return null;
    if (section.type === "thead") {
      updated.push(
        cloneElement(
          section,
          { role: "rowgroup" },
          cloneElement(
            headerRow,
            { role: "row" },
            headerCells.map((cell) => cloneElement(cell, { role: "columnheader", scope: "col" })),
          ),
        ),
      );
      continue;
    }
    const newRows = [];
    for (const row of rows) {
      const cells = elements(childrenOf(row));
      if (!cells?.length || cells.some((cell) => !isCell(cell) || span(cell, "rowSpan") !== 1))
        return null;
      const wholeRow =
        labels.length > 1 && cells.length === 1 && span(cells[0]!, "colSpan") === labels.length;
      if (wholeRow) {
        newRows.push(
          cloneElement(
            row,
            { role: "row", "data-mobile-full-row": "" },
            cells.map((cell) => cloneElement(cell, { role: "cell" })),
          ),
        );
      } else {
        if (cells.length !== labels.length || cells.some((cell) => span(cell, "colSpan") !== 1))
          return null;
        const key = String(row.key);
        const folds = phone && cells.some((_, index) => phonePart(phone, index) === "rest");
        const open = Boolean(folds && phone.open.has(key));
        const rowClick = row.props.onClick as ((event: MouseEvent) => void) | undefined;
        newRows.push(
          cloneElement(
            row,
            {
              role: "row",
              ...(phone ? { "data-phone-row": open ? "open" : folds ? "closed" : "short" } : {}),
              ...(folds
                ? {
                    onClick: (event: MouseEvent) => {
                      if (!window.matchMedia("(max-width: 767px)").matches) {
                        rowClick?.(event);
                        return;
                      }
                      // A dialog or menu opened from the row also reports its clicks here.
                      const target = event.target as HTMLElement;
                      if (event.currentTarget.contains(target) && !target.closest(controls))
                        phone.toggle(key);
                    },
                  }
                : {}),
            },
            cells.map((cell, index) =>
              cloneElement(
                cell,
                {
                  role: cell.type === "th" || cell.type === TH ? "rowheader" : "cell",
                  "data-mobile-label": labels[index] || "Actions",
                  ...(phone
                    ? {
                        "data-phone-part": phonePart(phone, index),
                        ...(phone.plain?.includes(index) ? { "data-phone-plain": "" } : {}),
                      }
                    : {}),
                },
                <div className="seramet-record-value">{childrenOf(cell)}</div>,
                folds && phonePart(phone, index) === "title" ? (
                  <button
                    type="button"
                    className="seramet-row-toggle"
                    aria-expanded={open}
                    aria-label={open ? "Show less" : "Show more"}
                    onClick={(event) => {
                      event.stopPropagation();
                      phone.toggle(key);
                    }}
                  >
                    <ChevronDown className="h-4 w-4" aria-hidden />
                  </button>
                ) : null,
              ),
            ),
          ),
        );
      }
    }
    updated.push(cloneElement(section, { role: "rowgroup" }, newRows));
  }
  return updated;
}

export function ResponsiveTable({
  children,
  className,
  mobileMode = "auto",
  phoneRow,
  ...props
}: TableHTMLAttributes<HTMLTableElement> & { mobileMode?: TableMode; phoneRow?: PhoneRow }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const records =
    mobileMode === "auto"
      ? mobileRecordSections(children, phoneRow && { ...phoneRow, open, toggle })
      : null;
  // Keep one table and one set of controls mounted, even when a complex row requires the
  // scrollable fallback. At desktop widths the neutral wrapper does not affect the layout.
  return (
    <div
      className={records ? "seramet-record-wrapper" : "seramet-matrix-scroll"}
      tabIndex={records ? undefined : 0}
      role={records ? undefined : "region"}
      aria-label={
        records
          ? undefined
          : props["aria-label"]
            ? String(props["aria-label"]) + " — scrollable table"
            : "Scrollable table"
      }
    >
      <table
        {...props}
        role={records ? "table" : props.role}
        className={cn(records && "seramet-record-table", className)}
      >
        {records ?? children}
      </table>
    </div>
  );
}
