import type { Loading } from "@/lib/loading";
import { useEffect, useState, type ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Btn, FigureLoading } from "@/components/app/ui";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

/** The few sections of a page, as equal buttons across the top. */
export function PageTabs<K extends string>({
  label,
  tabs,
  value,
  onChange,
}: {
  label: string;
  tabs: readonly { key: K; label: string }[];
  value: K | undefined;
  onChange: (key: K) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="mb-4 grid max-w-xl gap-1 rounded-xl bg-secondary p-1"
      style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}
    >
      {tabs.map((tab) => (
        <button
          key={tab.key}
          type="button"
          aria-pressed={value === tab.key}
          onClick={() => onChange(tab.key)}
          className={cn(
            "min-h-11 min-w-0 rounded-lg px-1 text-[13px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            value === tab.key
              ? "bg-card text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

/** Quick views of one list, such as Open or Done. */
export function ViewChips<K extends string>({
  label,
  views,
  value,
  onChange,
}: {
  label: string;
  views: readonly { key: K; label: string }[];
  value: K;
  onChange: (key: K) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {views.map((view) => (
        <button
          key={view.key}
          type="button"
          aria-pressed={value === view.key}
          onClick={() => onChange(view.key)}
          className={cn(
            "min-h-11 rounded-full border px-4 text-[13px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9",
            value === view.key
              ? "border-foreground bg-foreground text-background"
              : "border-border bg-card hover:bg-secondary",
          )}
        >
          {view.label}
        </button>
      ))}
    </div>
  );
}

/** A few totals in one compact strip, three to a row. */
export function TotalsStrip({
  items,
  loading = false,
}: {
  items: readonly { label: string; value: string | number; warn?: boolean }[];
  /** The records behind the figures haven't arrived. */
  loading?: Loading;
}) {
  return (
    <dl
      className={cn(
        "grid max-w-3xl gap-px overflow-hidden rounded-xl border border-border bg-border shadow-card",
        // Four make a square on a phone and one row on a wider screen.
        items.length === 4 && "grid-cols-2 sm:grid-cols-4",
      )}
      style={
        items.length === 4
          ? undefined
          : { gridTemplateColumns: `repeat(${Math.min(items.length, 3)}, minmax(0, 1fr))` }
      }
    >
      {items.map((item) => (
        <div key={item.label} className="min-w-0 bg-card px-3 py-2.5">
          <dt className="text-[12px] text-muted-foreground">{item.label}</dt>
          <dd
            className={cn(
              "num mt-0.5 text-[15px] font-bold leading-tight [overflow-wrap:anywhere] sm:text-[18px]",
              item.warn && !loading && "text-warning",
            )}
          >
            {loading ? <FigureLoading failed={loading === "failed"} /> : item.value}
          </dd>
        </div>
      ))}
      {/* Fills out the last row, so it doesn't end in a grey gap. */}
      {items.length > 4 &&
        Array.from({ length: (3 - (items.length % 3)) % 3 }, (_, index) => (
          <div key={`rest-${index}`} aria-hidden className="bg-card" />
        ))}
    </dl>
  );
}

/** Slides up on a phone and in from the right on a wider screen. */
export function SideSheet({
  open,
  onOpenChange,
  title,
  description,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        {...(description ? {} : { "aria-describedby": undefined })}
        className="flex max-h-[88dvh] flex-col gap-0 rounded-t-2xl bg-card p-0 sm:inset-y-0 sm:left-auto sm:right-0 sm:h-full sm:max-h-none sm:w-[26rem] sm:rounded-none sm:border-l sm:border-t-0"
      >
        <div className="border-b border-border px-4 py-3 pr-14">
          <SheetTitle className="text-[16px] font-bold [overflow-wrap:anywhere]">
            {title}
          </SheetTitle>
          {description && (
            <SheetDescription className="mt-0.5 text-[12px]">{description}</SheetDescription>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          {children}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** The Filters button, with how many are in use, and the sheet that holds them. */
export function FilterSheet({
  active,
  doneLabel,
  children,
  extra,
}: {
  /** How many filters differ from what the page opens with. */
  active: number;
  doneLabel: string;
  children: ReactNode;
  /** Less-used actions on the same list, such as Export. */
  extra?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Btn
        aria-label={active ? `Filters, ${active} in use` : "Filters"}
        onClick={() => setOpen(true)}
      >
        <SlidersHorizontal className="h-4 w-4" aria-hidden /> Filters
        {active > 0 && (
          <span className="num grid h-5 min-w-5 place-items-center rounded-full bg-primary px-1 text-[11px] text-primary-foreground">
            {active}
          </span>
        )}
      </Btn>
      <SideSheet open={open} onOpenChange={setOpen} title="Filters">
        <div className="grid grid-cols-2 gap-3">{children}</div>
        <div className="mt-5 grid gap-2">
          <Btn variant="primary" onClick={() => setOpen(false)}>
            {doneLabel}
          </Btn>
          {extra}
        </div>
      </SideSheet>
    </>
  );
}

export const filterLabelClass = "grid min-w-0 gap-1 text-[12px] font-semibold";
export const filterFieldClass =
  "h-10 w-full min-w-0 rounded-md border border-border bg-card px-2 text-[13px] font-normal text-foreground";

/** True while the window is at least this wide; for content that moves, not just restyles. */
export function useWideScreen(minWidth: number) {
  const query = `(min-width: ${minWidth}px)`;
  const [wide, setWide] = useState(
    () => typeof window !== "undefined" && window.matchMedia(query).matches,
  );
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setWide(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return wide;
}

/** An on/off choice that shows which it is. */
export function Toggle({
  label,
  on,
  onChange,
  disabled = false,
}: {
  label: string;
  on: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className="grid min-h-11 shrink-0 place-items-center rounded-full px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 md:min-h-8"
    >
      <span
        aria-hidden
        className={cn(
          "flex h-6 w-11 items-center rounded-full p-0.5 transition-colors",
          on ? "justify-end bg-primary" : "justify-start bg-muted-foreground/40",
        )}
      >
        <span className="h-5 w-5 rounded-full bg-card shadow-sm" />
      </span>
    </button>
  );
}
