import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, X } from "lucide-react";
import { useItemCounts } from "@/item-counts/use-item-counts";
import {
  countPage,
  countWarning,
  lowCounts,
  newWarnings,
  readSeenWarnings,
  saveSeenWarnings,
} from "@/item-counts/warnings";
import { cn } from "@/lib/utils";

const SHOWN_MS = 20_000;
const MOST_AT_ONCE = 3;

/** Pops up once on each device when an item runs low, and once more when it is sold out. */
export function ItemCountAlerts() {
  const { branchId, loaded, counts } = useItemCounts();
  const [open, setOpen] = useState<string[]>([]);

  useEffect(() => {
    if (!loaded) return;
    const { fresh, now } = newWarnings(lowCounts(counts), readSeenWarnings(branchId));
    saveSeenWarnings(branchId, now);
    if (fresh.length) setOpen((shown) => [...new Set([...fresh, ...shown])]);
  }, [branchId, counts, loaded]);

  const showing = lowCounts(counts).filter((count) => open.includes(count.id));
  const count = showing.length;
  useEffect(() => {
    if (!count) return;
    const timer = window.setTimeout(() => setOpen([]), SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [count]);

  return (
    <div
      role="status"
      aria-label="Low stock warnings"
      className="pointer-events-none fixed inset-x-3 top-[max(0.75rem,env(safe-area-inset-top))] z-[60] grid justify-items-end gap-2 print:hidden sm:left-auto sm:w-[22rem]"
    >
      {showing.slice(0, MOST_AT_ONCE).map((item) => (
        <div
          key={item.id}
          className={cn(
            "pointer-events-auto flex w-full items-center gap-3 rounded-xl border bg-card px-3 py-2.5 text-[13px] shadow-lg",
            item.quantity <= 0 ? "border-danger/40" : "border-warning/40",
          )}
        >
          <AlertTriangle
            aria-hidden
            className={cn("h-5 w-5 shrink-0", item.quantity <= 0 ? "text-danger" : "text-warning")}
          />
          <Link
            to={countPage(item)}
            className="min-w-0 flex-1 font-semibold [overflow-wrap:anywhere]"
          >
            {countWarning(item)}
          </Link>
          <button
            type="button"
            aria-label={`Dismiss ${item.name}`}
            onClick={() => setOpen((shown) => shown.filter((id) => id !== item.id))}
            className="grid h-9 w-9 shrink-0 place-items-center rounded-md hover:bg-secondary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      ))}
      {count > MOST_AT_ONCE && (
        <div className="pointer-events-auto rounded-xl border border-border bg-card px-3 py-2 text-[12px] font-semibold shadow-lg">
          and {count - MOST_AT_ONCE} more, listed under the bell
        </div>
      )}
    </div>
  );
}
