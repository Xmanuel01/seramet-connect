import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, Pin, Search, X } from "lucide-react";
import { InstallSeramet } from "@/components/app/InstallSeramet";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { navItemKey } from "./mobile-shortcuts";
import type { NavGroup, NavItem } from "./nav";
import { SheetDragArea } from "./SheetDragArea";

// Icon colours only tell neighbouring cards apart; they carry no meaning.
const iconTints = [
  "text-warning",
  "text-info",
  "text-primary",
  "text-danger",
  "text-success",
] as const;

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Already filtered by the signed-in user's permissions and modules. */
  groups: readonly NavGroup[];
  isActive: (item: NavItem, siblings: readonly NavItem[]) => boolean;
  subtitle: string;
  pinnedKeys: readonly string[];
  onTogglePin: (item: NavItem) => void;
};

/** Phone "More" screen: every authorised module as a card, then that module's pages. */
export function MobileMoreSheet({
  open,
  onOpenChange,
  groups,
  isActive,
  subtitle,
  pinnedKeys,
  onTogglePin,
}: Props) {
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const close = () => onOpenChange(false);

  const ungrouped = groups.filter((group) => !group.group).flatMap((group) => group.items);
  const modules = groups.filter((group) => group.group && group.items.length);
  const current = modules.find((group) => group.group === selected);
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    return groups.flatMap((group) =>
      group.items
        .filter((item) => item.to && item.label.toLowerCase().includes(needle))
        .map((item) => ({ item, group: group.group, siblings: group.items })),
    );
  }, [groups, query]);
  const pins = { keys: pinnedKeys, toggle: onTogglePin };

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          setSelected(null);
          setQuery("");
        }
      }}
    >
      <SheetContent
        side="bottom"
        className="seramet-mobile-drawer seramet-more-sheet flex h-[94dvh] flex-col gap-0 rounded-t-[28px] border-0 bg-background p-0"
      >
        <SheetDragArea onClose={close}>
          <div className="grid grid-cols-[44px_1fr_44px] items-center gap-2 px-4 pb-3">
            {current ? (
              <button
                type="button"
                onClick={() => setSelected(null)}
                className="seramet-round-button"
                aria-label="Back to all modules"
              >
                <ArrowLeft className="h-5 w-5" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                onClick={close}
                className="seramet-round-button seramet-round-button-muted"
                aria-label="Close"
              >
                <X className="h-[18px] w-[18px]" aria-hidden="true" />
              </button>
            )}
            <div className="min-w-0 text-center">
              <SheetTitle className="truncate text-[17px] font-bold">
                {current ? current.group : "All modules"}
              </SheetTitle>
              <SheetDescription className="truncate text-[12px]">{subtitle}</SheetDescription>
            </div>
            <span />
          </div>
        </SheetDragArea>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6">
          {query.trim() && !current ? (
            <RowList
              rows={matches.map(({ item, group, siblings }) => ({
                item,
                hint: group || undefined,
                active: isActive(item, siblings),
              }))}
              empty="No pages match."
              onNavigate={close}
              pins={pins}
            />
          ) : current ? (
            <RowList
              rows={current.items.map((item) => ({
                item,
                active: isActive(item, current.items),
              }))}
              onNavigate={close}
              pins={pins}
            />
          ) : (
            <>
              {ungrouped.length ? (
                <RowList
                  rows={ungrouped.map((item) => ({ item, active: isActive(item, ungrouped) }))}
                  onNavigate={close}
                  pins={pins}
                />
              ) : null}
              <div className="mt-3 grid grid-cols-2 gap-2.5">
                {modules.map((group, index) => {
                  const Icon = group.items.find((item) => item.icon)?.icon;
                  const hasActive = group.items.some((item) => isActive(item, group.items));
                  return (
                    <button
                      key={group.group}
                      type="button"
                      onClick={() => setSelected(group.group)}
                      className={cn(
                        "seramet-module-card",
                        hasActive && "seramet-module-card-active",
                      )}
                    >
                      <span className="block truncate text-[15px] font-bold">{group.group}</span>
                      {Icon ? (
                        <Icon
                          className={cn("h-[26px] w-[26px]", iconTints[index % iconTints.length])}
                          strokeWidth={2.1}
                          aria-hidden="true"
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>
              <p className="mt-3 text-center text-xs text-muted-foreground">
                Open a module and tap the pin to keep a page in the side panel.
              </p>
              <InstallSeramet className="seramet-mobile-install mt-5" />
            </>
          )}
        </div>
        {!current && (
          <div className="px-4 pt-1 pb-[calc(1rem+env(safe-area-inset-bottom))]">
            <label className="seramet-pill-search">
              <Search className="h-5 w-5 shrink-0" aria-hidden="true" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search pages"
                aria-label="Search pages"
                className="min-w-0 flex-1 bg-transparent text-base text-foreground outline-none"
              />
            </label>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

type Pins = { keys: readonly string[]; toggle: (item: NavItem) => void };

function RowList({
  rows,
  empty,
  onNavigate,
  pins,
}: {
  rows: { item: NavItem; hint?: string; active: boolean }[];
  empty?: string;
  onNavigate: () => void;
  pins: Pins;
}) {
  if (!rows.length)
    return empty ? <p className="py-6 text-center text-sm text-muted-foreground">{empty}</p> : null;
  return (
    <ul className="overflow-hidden rounded-[22px] bg-card shadow-card">
      {rows.map(({ item, hint, active }, index) => {
        const Icon = item.icon;
        const key = navItemKey(item);
        const pinned = pins.keys.includes(key);
        return (
          <li
            key={`${item.to}-${item.label}-${index}`}
            className="flex items-center border-b border-border/70 last:border-0"
          >
            <Link
              to={item.to}
              {...(item.search ? { search: item.search as never } : {})}
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex min-h-14 min-w-0 flex-1 items-center gap-3 py-2 pl-4",
                item.child && "pl-8",
                active && "bg-accent/60",
              )}
            >
              <span
                className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-secondary text-secondary-foreground"
                aria-hidden="true"
              >
                {Icon ? <Icon className="h-[18px] w-[18px]" /> : null}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-semibold">{item.label}</span>
                {hint ? <span className="block text-xs text-muted-foreground">{hint}</span> : null}
              </span>
            </Link>
            {key ? (
              <button
                type="button"
                onClick={() => pins.toggle(item)}
                aria-pressed={pinned}
                aria-label={pinned ? `Unpin ${item.label}` : `Pin ${item.label} to the side panel`}
                className={cn(
                  "grid h-14 w-12 shrink-0 place-items-center",
                  pinned ? "text-primary" : "text-muted-foreground",
                )}
              >
                <Pin
                  className="h-[18px] w-[18px]"
                  fill={pinned ? "currentColor" : "none"}
                  aria-hidden="true"
                />
              </button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
