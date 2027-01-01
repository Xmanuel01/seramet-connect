import type { ReactNode } from "react";
import { Search } from "lucide-react";
import type { Loading } from "@/lib/loading";
import { Btn, LoadingRecords, Panel, TD, TH } from "@/components/app/ui";
import {
  FilterSheet,
  filterFieldClass,
  filterLabelClass,
  SideSheet,
  useWideScreen,
} from "@/components/app/page-parts";
import { formatFilterDate } from "@/lib/date-filters";
import { cn } from "@/lib/utils";

export type RecordColumn<T> = {
  label: string;
  cell: (row: T) => ReactNode;
  className?: string;
  right?: boolean;
};

/**
 * The list on Orders, Invoices and Receipts: two lines a record on a phone, a short table on a
 * wider screen, and the chosen record's items and actions beside it (in a sheet when narrow).
 */
export function RecordList<T extends { id: string }>({
  label,
  one,
  rows,
  name,
  openId,
  onOpen,
  columns,
  trailing,
  phone,
  phoneExtra,
  heading,
  details,
  actions,
  selected = [],
  onSelect,
  emptyText,
  loading = false,
  notice,
  nameLabel,
  sheetHidden = false,
}: {
  /** What the list holds, such as "Orders". */
  label: string;
  /** One of them, in lower case: "order". */
  one: string;
  rows: readonly T[];
  /** The number people know the record by. */
  name: (row: T) => string;
  openId: string;
  onOpen: (id: string) => void;
  columns: readonly RecordColumn<T>[];
  /** The one action worth a button in the table row. */
  trailing?: ((row: T) => ReactNode) | undefined;
  phone: (row: T) => { title: string; sub: string; amount: string; status: ReactNode };
  /** Beside the phone row, or under it when full width: a control worth using without opening. */
  phoneExtra?: ((row: T) => ReactNode) | undefined;
  heading: (row: T) => { title: string; description: string };
  details: (row: T) => ReactNode;
  actions: (row: T) => ReactNode;
  /** Tick boxes, for pages that act on several records at once. */
  selected?: readonly string[];
  onSelect?: (ids: string[]) => void;
  emptyText: string;
  /** The records haven't arrived, so an empty list doesn't mean there are none. */
  loading?: Loading;
  notice?: ReactNode;
  /** Heading of the first column when it isn't the record itself, such as the customer. */
  nameLabel?: string;
  /** While a dialog opened from the sheet is showing. */
  sheetHidden?: boolean;
}) {
  // From this width the chosen record sits beside the list; below it, in a sheet.
  const wide = useWideScreen(1024);
  const chosen = rows.find((row) => row.id === openId);
  const toggle = (id: string) =>
    onSelect?.(selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id]);
  return (
    <>
      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <Panel className="min-w-0 overflow-hidden">
          {rows.length === 0 &&
            (loading ? (
              <LoadingRecords failed={loading === "failed"} />
            ) : (
              <p className="px-4 py-10 text-center text-[13px] text-muted-foreground">
                {emptyText}
              </p>
            ))}
          <ul aria-label={label} className="divide-y divide-border md:hidden">
            {rows.map((row) => {
              const line = phone(row);
              return (
                <li key={row.id} className="flex flex-wrap items-center">
                  <button
                    type="button"
                    aria-label={[name(row), line.title, line.amount]
                      .filter((part, index, all) => part && all.indexOf(part) === index)
                      .join(", ")}
                    aria-pressed={chosen?.id === row.id}
                    onClick={() => onOpen(row.id)}
                    className="flex min-h-16 min-w-0 flex-1 items-center gap-3 px-4 py-2.5 text-left aria-pressed:bg-accent"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[14px] font-semibold">{line.title}</span>
                      <span className="mt-0.5 block text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
                        {line.sub}
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      {line.amount && (
                        <span className="num mb-1 block text-[14px] font-bold">{line.amount}</span>
                      )}
                      {line.status}
                    </span>
                  </button>
                  {phoneExtra?.(row)}
                </li>
              );
            })}
          </ul>
          {rows.length > 0 && (
            <div className="hidden overflow-x-auto md:block">
              <table aria-label={label} className="w-full min-w-[560px]">
                <thead>
                  <tr>
                    {onSelect && (
                      <TH className="w-8">
                        <input
                          type="checkbox"
                          aria-label={`Select all shown ${label.toLowerCase()}`}
                          checked={rows.every((row) => selected.includes(row.id))}
                          onChange={(event) =>
                            onSelect(event.target.checked ? rows.map((row) => row.id) : [])
                          }
                        />
                      </TH>
                    )}
                    <TH>{nameLabel ?? one[0]!.toUpperCase() + one.slice(1)}</TH>
                    {columns.map((column) => (
                      <TH key={column.label} className={column.right ? "text-right" : undefined}>
                        {column.label}
                      </TH>
                    ))}
                    {trailing && (
                      <TH>
                        <span className="sr-only">Action</span>
                      </TH>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr
                      key={row.id}
                      onClick={() => onOpen(row.id)}
                      className={cn(
                        "cursor-pointer hover:bg-secondary/50",
                        chosen?.id === row.id && "bg-accent hover:bg-accent",
                      )}
                    >
                      {onSelect && (
                        <TD onClick={(event) => event.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={`Select ${name(row)}`}
                            checked={selected.includes(row.id)}
                            onChange={() => toggle(row.id)}
                            className="h-4 w-4 accent-primary"
                          />
                        </TD>
                      )}
                      <TD className="num whitespace-nowrap font-semibold">
                        {/* The row's button for the keyboard; a click anywhere does the same. */}
                        <button
                          type="button"
                          className="text-left underline-offset-2 hover:underline focus-visible:underline"
                        >
                          {name(row)}
                        </button>
                      </TD>
                      {columns.map((column) => (
                        <TD
                          key={column.label}
                          className={cn(
                            column.right && "num whitespace-nowrap text-right font-semibold",
                            column.className,
                          )}
                        >
                          {column.cell(row)}
                        </TD>
                      ))}
                      {trailing && (
                        <TD className="text-right" onClick={(event) => event.stopPropagation()}>
                          {trailing(row)}
                        </TD>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
        {wide && (
          <aside aria-label={`Selected ${one}`} className="sticky top-4">
            <Panel className="p-4">
              {chosen ? (
                <div className="grid gap-4">
                  <div>
                    <h2 className="text-[16px] font-bold [overflow-wrap:anywhere]">
                      {heading(chosen).title}
                    </h2>
                    <p className="text-[12px] text-muted-foreground">
                      {heading(chosen).description}
                    </p>
                  </div>
                  {details(chosen)}
                  {actions(chosen)}
                </div>
              ) : (
                <p className="py-6 text-center text-[13px] text-muted-foreground">
                  Choose {/^[aeiou]/.test(one) ? "an" : "a"} {one} to see its details.
                </p>
              )}
            </Panel>
          </aside>
        )}
      </div>
      {!wide && (
        <SideSheet
          open={Boolean(chosen) && !sheetHidden}
          onOpenChange={(open) => {
            if (!open) onOpen("");
          }}
          {...(chosen ? heading(chosen) : { title: one })}
        >
          {chosen && (
            <div className="grid gap-4">
              {actions(chosen)}
              {notice && (
                <p role="status" className="text-[13px] font-medium">
                  {notice}
                </p>
              )}
              {details(chosen)}
            </div>
          )}
        </SideSheet>
      )}
    </>
  );
}

/** What was sold and the total, as one short bill. */
export function RecordLines({
  lines,
  total,
  extra = [],
}: {
  lines: readonly {
    id: string;
    name: string;
    quantity: number | string;
    amount?: string;
    note?: string | undefined;
  }[];
  total?: string;
  /** Under the total, such as what is still owed. */
  extra?: readonly { label: string; value: string }[];
}) {
  return (
    <div className="border-y border-border py-2">
      {lines.map((line) => (
        <div key={line.id} className="flex justify-between gap-3 py-1">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {line.quantity} × {line.name}
            {line.note && (
              <span className="block text-[12px] text-muted-foreground">{line.note}</span>
            )}
          </span>
          <span className="num shrink-0">{line.amount}</span>
        </div>
      ))}
      {lines.length === 0 && <p>No items recorded.</p>}
      {total !== undefined && (
        <div className="mt-1 flex justify-between gap-3 border-t border-border pt-2 font-bold">
          <span>Total</span>
          <span className="num">{total}</span>
        </div>
      )}
      {extra.map((row) => (
        <div key={row.label} className="flex justify-between gap-3 pt-1">
          <span>{row.label}</span>
          <span className="num">{row.value}</span>
        </div>
      ))}
    </div>
  );
}

/** Small facts in two columns; empty ones are left out. */
export function RecordFacts({
  facts,
}: {
  facts: readonly (readonly [string, string | undefined])[];
}) {
  return (
    <dl className="grid grid-cols-2 gap-2 text-[12px]">
      {facts
        .filter(([, value]) => value)
        .map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-semibold [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
    </dl>
  );
}

/** Finds a record by any of the words people know it by. */
export function RecordSearch({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-md border border-border bg-card px-3 focus-within:ring-2 focus-within:ring-ring md:h-9">
      <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
      <input
        type="search"
        aria-label={`Search ${label}`}
        className="w-full min-w-0 bg-transparent text-[13px] outline-none"
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

/** Search in view and the day behind Filters. An empty date means every recent day. */
export function RecordDayFilter({
  label,
  placeholder,
  search,
  onSearch,
  date,
  today,
  onDate,
  opensOnAll = false,
  extra,
}: {
  label: string;
  placeholder: string;
  search: string;
  onSearch: (value: string) => void;
  date: string;
  today: string;
  /** Null goes back to following today. */
  onDate: (date: string | null) => void;
  /** For lists of unfinished work, which open on every date. */
  opensOnAll?: boolean;
  extra?: ReactNode;
}) {
  const changed = opensOnAll ? date !== "" : date !== today;
  const reset = () => onDate(opensOnAll ? "" : null);
  return (
    <div className="grid gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <RecordSearch label={label} placeholder={placeholder} value={search} onChange={onSearch} />
        <FilterSheet active={changed ? 1 : 0} doneLabel={`Show ${label}`} extra={extra}>
          <label className={cn(filterLabelClass, "col-span-2")}>
            Date
            <input
              type="date"
              className={filterFieldClass}
              value={date}
              onChange={(event) => onDate(event.target.value)}
            />
          </label>
          <Btn disabled={!date} onClick={() => onDate("")}>
            All dates
          </Btn>
          <Btn disabled={date === today} onClick={() => onDate(opensOnAll ? today : null)}>
            Today
          </Btn>
        </FilterSheet>
      </div>
      {/* A list narrowed by a filter out of sight always says so. */}
      {changed && (
        <p role="status" className="text-[12px] text-muted-foreground">
          {date ? `Showing ${formatFilterDate(date, today)}.` : "Showing all dates."}{" "}
          <button
            type="button"
            className="font-semibold text-primary underline-offset-2 hover:underline"
            onClick={reset}
          >
            {opensOnAll ? "Show all dates" : "Back to today"}
          </button>
        </p>
      )}
    </div>
  );
}
