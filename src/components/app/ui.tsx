import type { Loading } from "@/lib/loading";
import { buttonClass, type ButtonVariant } from "./button-class";
import { plainStatus } from "@/lib/plain-status";
import { Children, isValidElement, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { ArrowDownRight, ArrowUpRight, Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { formatMoney } from "@/lib/currency";
import { cn } from "@/lib/utils";

export function Panel({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <section
      className={cn("seramet-panel rounded-xl border border-border bg-card shadow-card", className)}
    >
      {children}
    </section>
  );
}

/**
 * A small info icon that opens the longer explanation on tap or click, so screens keep
 * short labels and the detail stays one tap away. Works on touch tills (no hover needed).
 */
export function InfoTip({
  children,
  label = "More info",
  className,
}: {
  children: ReactNode;
  label?: string;
  className?: string;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          onClick={(event) => event.stopPropagation()}
          className={cn(
            "seramet-info-tip inline-grid h-5 w-5 shrink-0 place-items-center rounded-full align-middle text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}
        >
          <Info className="h-3.5 w-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-auto max-w-[min(20rem,calc(100vw-2rem))] p-3 text-[13px] font-normal normal-case leading-snug tracking-normal text-foreground"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

export function PanelHead({
  title,
  sub,
  info,
  right,
}: {
  title: string;
  sub?: string;
  /** Longer explanation, shown behind an info icon next to the title. */
  info?: ReactNode;
  right?: ReactNode;
}) {
  return (
    <div className="seramet-panel-head grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-border px-4 py-3">
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-1">
          <h2 className="min-w-0 truncate text-[14px] font-semibold tracking-tight">{title}</h2>
          {info && <InfoTip label={`About ${title}`}>{info}</InfoTip>}
        </div>
        {sub && <p className="truncate text-[12px] text-muted-foreground">{sub}</p>}
      </div>
      {right && (
        <div className="seramet-panel-actions flex shrink-0 items-center gap-1.5">{right}</div>
      )}
    </div>
  );
}

const toneMap: Record<string, string> = {
  healthy: "bg-success-soft text-success",
  success: "bg-success-soft text-success",
  paid: "bg-success-soft text-success",
  receivable: "bg-success-soft text-success",
  "cash due": "bg-warning-soft text-warning",
  reconciled: "bg-success-soft text-success",
  matched: "bg-success-soft text-success",
  succeeded: "bg-success-soft text-success",
  open: "bg-info-soft text-info",
  sent_to_kitchen: "bg-info-soft text-info",
  in_progress: "bg-warning-soft text-warning",
  awaiting_payment: "bg-warning-soft text-warning",
  partially_paid: "bg-warning-soft text-warning",
  partial: "bg-warning-soft text-warning",
  unpaid: "bg-warning-soft text-warning",
  unmatched: "bg-warning-soft text-warning",
  suggested: "bg-warning-soft text-warning",
  requested: "bg-warning-soft text-warning",
  variance_review: "bg-warning-soft text-warning",
  completed: "bg-success-soft text-success",
  approved: "bg-success-soft text-success",
  present: "bg-success-soft text-success",
  available: "bg-success-soft text-success",
  ready: "bg-info-soft text-info",
  reserved: "bg-info-soft text-info",
  info: "bg-info-soft text-info",
  served: "bg-info-soft text-info",
  attention: "bg-warning-soft text-warning",
  warning: "bg-warning-soft text-warning",
  pending: "bg-warning-soft text-warning",
  low: "bg-warning-soft text-warning",
  late: "bg-warning-soft text-warning",
  preparing: "bg-warning-soft text-warning",
  "needs cleaning": "bg-warning-soft text-warning",
  critical: "bg-danger-soft text-danger",
  danger: "bg-danger-soft text-danger",
  absent: "bg-danger-soft text-danger",
  cancelled: "bg-danger-soft text-danger",
  rejected: "bg-danger-soft text-danger",
  occupied: "bg-accent text-accent-foreground",
  new: "bg-accent text-accent-foreground",
};

function statusText(children: ReactNode): string {
  return Children.toArray(children)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") return String(child);
      if (isValidElement<{ children?: ReactNode }>(child)) return statusText(child.props.children);
      return "";
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

export function Status({ children, className }: { children: ReactNode; className?: string }) {
  const label = statusText(children);
  const tone = toneMap[label.toLowerCase()] ?? "bg-secondary text-muted-foreground";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-semibold",
        tone,
        className,
      )}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current opacity-70" />
      {typeof children === "string" ? plainStatus(children) : children}
    </span>
  );
}

/** Holds a figure's place until it is known, so nobody reads a zero that isn't real. */
export function FigureLoading({ failed = false }: { failed?: boolean }) {
  if (failed)
    return (
      <span className="text-muted-foreground">
        <span aria-hidden>–</span>
        <span className="sr-only">Not available</span>
      </span>
    );
  return (
    <span className="inline-flex align-middle" data-figure-loading>
      <span className="sr-only">Loading</span>
      <span
        aria-hidden
        className="h-[0.9em] w-16 max-w-full animate-pulse rounded bg-secondary motion-reduce:animate-none"
      />
    </span>
  );
}

/** Stands where a list or dashboard would be, until its records arrive. */
export function LoadingRecords({ failed = false }: { failed?: boolean }) {
  if (!failed)
    return (
      <p role="status" className="px-4 py-10 text-center text-[13px] text-muted-foreground">
        Loading…
      </p>
    );
  return (
    <div role="alert" className="grid justify-items-center gap-3 px-4 py-8 text-center text-[13px]">
      Couldn't load the records. Check the connection and try again.
      <Btn onClick={() => window.dispatchEvent(new Event("seramet:refresh"))}>Try again</Btn>
    </div>
  );
}

export function Metric({
  label,
  value,
  delta,
  money,
  suffix,
  invert,
  note,
  info,
  loading = false,
}: {
  label: string;
  value: number | string;
  loading?: Loading;
  delta?: number;
  money?: boolean;
  suffix?: string;
  invert?: boolean;
  note?: string;
  /** Longer explanation of what the figure counts, behind an info icon. */
  info?: ReactNode;
}) {
  const good = delta === undefined ? true : invert ? delta < 0 : delta >= 0;
  const display =
    typeof value === "number" ? (money ? formatMoney(value) : value.toLocaleString()) : value;
  return (
    <div className="seramet-metric rounded-xl border border-border bg-card p-3.5 shadow-card">
      <div className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
        <span className="truncate">{label}</span>
        {info && <InfoTip label={`About ${label}`}>{info}</InfoTip>}
      </div>
      <div className="seramet-metric-value num mt-1.5 text-[20px] font-bold leading-none">
        {loading ? (
          <FigureLoading failed={loading === "failed"} />
        ) : (
          <>
            {display}
            {suffix}
          </>
        )}
      </div>
      {delta !== undefined && !loading && (
        <div className="mt-2 flex items-center gap-1 text-[11px] font-medium">
          <span
            className={cn(
              "inline-flex items-center gap-0.5",
              good ? "text-success" : "text-danger",
            )}
          >
            {delta >= 0 ? (
              <ArrowUpRight className="h-3 w-3" />
            ) : (
              <ArrowDownRight className="h-3 w-3" />
            )}
            {Math.abs(delta)}%
          </span>
          <span className="truncate text-muted-foreground">{note ?? "vs previous period"}</span>
        </div>
      )}
    </div>
  );
}

type ChipItem =
  | string
  | {
      label: string;
      value: string;
      options?: string[];
      selectedOption?: string;
      onOptionChange?: (value: string) => void;
      dateValue?: string;
      onDateChange?: (value: string) => void;
      onClear?: () => void;
    };

function Chip({ item }: { item: ChipItem }) {
  const dateRef = useRef<HTMLInputElement | null>(null);

  if (typeof item === "string") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-secondary/60 px-2 py-1 text-[12px] font-medium">
        {item}
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-secondary/60 px-2 py-1 text-[12px] font-medium">
      <span className="relative inline-flex items-center">
        {item.onDateChange ? (
          <button
            type="button"
            onClick={() => {
              const input = dateRef.current;
              if (!input) return;
              if (input.showPicker) input.showPicker();
              else input.click();
            }}
            className="font-medium"
          >
            {item.label ? `${item.label}: ${item.value}` : item.value}
          </button>
        ) : (
          <span className="font-medium">
            {item.label ? `${item.label}: ${item.value}` : item.value}
          </span>
        )}
        {item.options && item.onOptionChange && (
          <select
            aria-label={item.label}
            value={item.selectedOption ?? item.value}
            onChange={(event) => item.onOptionChange?.(event.target.value)}
            className="absolute inset-0 cursor-pointer opacity-0"
          >
            {item.options.map((option) => (
              <option key={option}>{option}</option>
            ))}
          </select>
        )}
        {item.onDateChange && (
          <input
            ref={dateRef}
            aria-label={item.label}
            type="date"
            value={item.dateValue ?? ""}
            onChange={(event) => item.onDateChange?.(event.target.value)}
            className="pointer-events-none absolute inset-0 h-full w-full opacity-0"
            tabIndex={-1}
          />
        )}
      </span>
      {item.onClear && (
        <button
          type="button"
          aria-label={`Clear ${item.label || item.value}`}
          onClick={(event) => {
            event.stopPropagation();
            item.onClear?.();
          }}
          className="relative z-10 text-muted-foreground hover:text-foreground"
        >
          x
        </button>
      )}
    </span>
  );
}

export function Chips({ items, onClear }: { items: ChipItem[]; onClear?: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {items.map((item) => (
        <Chip key={typeof item === "string" ? item : `${item.label}:${item.value}`} item={item} />
      ))}
      {onClear && (
        <button
          onClick={onClear}
          className="px-1 text-[12px] font-semibold text-primary hover:underline"
        >
          Clear all
        </button>
      )}
    </div>
  );
}

export function Segmented({
  options,
  value,
  onChange,
}: {
  options: string[];
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="seramet-segmented inline-flex rounded-md border border-border bg-secondary/50 p-0.5">
      {options.map((o) => (
        <button
          key={o}
          type="button"
          aria-pressed={value === o}
          onClick={() => onChange(o)}
          className={cn(
            "rounded-[5px] px-2.5 py-1 text-[12px] font-semibold transition-colors",
            value === o
              ? "bg-card text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {o}
        </button>
      ))}
    </div>
  );
}

export function Btn({
  children,
  variant = "default",
  className,
  onClick,
  disabled = false,
  type = "button",
  ...buttonProps
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> & {
  children: ReactNode;
  variant?: ButtonVariant;
}) {
  const missingAction = type === "button" && !onClick;
  const isDisabled = disabled || missingAction;
  const handleClick: ButtonHTMLAttributes<HTMLButtonElement>["onClick"] = (event) => {
    if (isDisabled || !onClick) return;
    onClick(event);
  };

  return (
    <button
      {...buttonProps}
      type={type}
      onClick={handleClick}
      disabled={isDisabled}
      className={buttonClass(variant, className)}
    >
      {children}
    </button>
  );
}

export function Empty({ title, body, action }: { title: string; body: string; action: string }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border px-6 py-12 text-center">
      <div className="mb-3 grid h-11 w-11 place-items-center rounded-lg bg-accent text-accent-foreground">
        +
      </div>
      <div className="text-[14px] font-semibold">{title}</div>
      <p className="mt-1 max-w-sm text-[13px] text-muted-foreground">{body}</p>
      <Btn variant="primary" className="mt-4">
        {action}
      </Btn>
    </div>
  );
}

export function TH({ children, className, ...rest }: React.ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th
      {...rest}
      className={cn(
        "whitespace-nowrap border-b border-border px-3 py-2 text-left text-[11px] font-bold uppercase tracking-[0.06em] text-muted-foreground",
        className,
      )}
    >
      {children}
    </th>
  );
}

export function TD({ children, className, ...rest }: React.TdHTMLAttributes<HTMLTableCellElement>) {
  return (
    <td
      {...rest}
      className={cn("border-b border-border px-3 py-2.5 text-[13px] align-middle", className)}
    >
      {children}
    </td>
  );
}
