import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { AlertTriangle } from "lucide-react";
import { SideSheet } from "@/components/app/page-parts";
import { useItemCounts } from "@/item-counts/use-item-counts";
import {
  countPage,
  lowCounts,
  newWarnings,
  readSeenWarnings,
  saveSeenWarnings,
  warningLine,
} from "@/item-counts/warnings";
import type { ItemCount } from "@/item-counts/types";
import { useAppContext } from "@/lib/app-context";
import { canAccessPath } from "@/platform/module-access-registry";
import { cn } from "@/lib/utils";

/** Longer than the till's own order message, which sits on top while it shows. */
const SHOWN_MS = 15_000;

/**
 * One small message in the top bar when items run low or sell out, once on each device. Taps go
 * through it to whatever is underneath; the bell keeps the list until more are added.
 */
export function ItemCountAlerts() {
  const { branchId, loaded, counts } = useItemCounts();
  const [fresh, setFresh] = useState<string[]>([]);

  useEffect(() => {
    if (!loaded) return;
    const warnings = newWarnings(lowCounts(counts), readSeenWarnings(branchId));
    saveSeenWarnings(branchId, warnings.now);
    if (warnings.fresh.length) setFresh((showing) => [...new Set([...showing, ...warnings.fresh])]);
  }, [branchId, counts, loaded]);

  useEffect(() => {
    if (!fresh.length) return;
    const timer = window.setTimeout(() => setFresh([]), SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [fresh]);

  const showing = lowCounts(counts).filter((count) => fresh.includes(count.id));
  const line = warningLine(showing);
  return (
    <div
      role="log"
      aria-label="Low stock warnings"
      className="pointer-events-none fixed inset-x-0 top-[max(0.375rem,env(safe-area-inset-top))] z-[55] flex justify-center px-3 print:hidden"
    >
      {showing.length > 0 && (
        <div className="flex max-w-[min(92vw,26rem)] items-center gap-2.5 rounded-full bg-black py-1.5 pl-1.5 pr-5 text-white shadow-lg">
          <span
            className={cn(
              "grid h-8 w-8 shrink-0 place-items-center rounded-full",
              showing.some((count) => count.quantity <= 0) ? "bg-red-500" : "bg-amber-500",
            )}
          >
            <AlertTriangle aria-hidden className="h-[18px] w-[18px]" />
          </span>
          <span className="min-w-0">
            <span className="block truncate text-[14px] font-semibold leading-tight">
              {line.title}
            </span>
            {line.detail && (
              <span className="block truncate text-[12px] leading-tight text-white/75">
                {line.detail}
              </span>
            )}
          </span>
        </div>
      )}
    </div>
  );
}

const groups = [
  { kind: "FOOD", title: "Portions", change: "Open Portions" },
  { kind: "GOODS", title: "Drinks & goods", change: "Open Items" },
] as const;

/** Every number, for all staff, wherever they are. Only those who may change them get a link. */
export function ItemNumbersSheet({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { counts, may } = useItemCounts();
  const { moduleAccess } = useAppContext();
  return (
    <SideSheet open={open} onOpenChange={onOpenChange} title="Portions and drinks left">
      <div className="grid gap-5">
        {groups.map(({ kind, title, change }) => {
          const rows = counts
            .filter((count) => count.kind === kind)
            .sort((a, b) => a.quantity - b.quantity || a.name.localeCompare(b.name));
          if (!rows.length) return null;
          const page = countPage({ kind });
          const mayChange = may.manage || (kind === "FOOD" ? may.recordFood : may.recordGoods);
          return (
            <section key={kind} aria-label={title}>
              <div className="flex min-h-9 items-center justify-between gap-3">
                <h3 className="text-[13px] font-bold">{title}</h3>
                {mayChange && canAccessPath(moduleAccess, page) && (
                  <Link
                    to={page}
                    search={kind === "GOODS" ? { view: "goods" } : {}}
                    onClick={() => onOpenChange(false)}
                    className="text-[13px] font-semibold text-primary hover:underline"
                  >
                    {change}
                  </Link>
                )}
              </div>
              <ul className="divide-y divide-border">
                {rows.map((count) => (
                  <li key={count.id} className="flex justify-between gap-3 py-2 text-[14px]">
                    <span className="min-w-0 [overflow-wrap:anywhere]">{count.name}</span>
                    <NumberLeft count={count} />
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </SideSheet>
  );
}

function NumberLeft({ count }: { count: ItemCount }) {
  return (
    <span
      className={cn(
        "num shrink-0 font-bold",
        count.level === "OUT" && "text-danger",
        count.level === "LOW" && "text-warning",
      )}
    >
      {count.quantity <= 0 ? "Sold out" : count.quantity}
    </span>
  );
}
