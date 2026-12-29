import { useEffect, useRef, type RefObject } from "react";
import { Link } from "@tanstack/react-router";
import { LayoutGrid, Search, Settings, SquarePen } from "lucide-react";
import { cn } from "@/lib/utils";
import { Logo } from "./Logo";
import { navItemKey } from "./mobile-shortcuts";
import type { NavItem } from "./nav";

const PHONE_QUERY = "(max-width: 1023px)";
const EDGE_WIDTH = 24;
const AXIS_LOCK_DISTANCE = 8;
const FLICK_VELOCITY = 0.4; // px per ms

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The shell root; it carries --side-progress so header, page and tab bar move together. */
  shellRef: RefObject<HTMLElement | null>;
  companyName: string;
  branch: string;
  primary: readonly NavItem[];
  pinned: readonly NavItem[];
  recent: readonly NavItem[];
  isActive: (item: NavItem) => boolean;
  newOrderTo?: string;
  onOpenModules: () => void;
  onOpenSearch: () => void;
  onOpenSettings: () => void;
};

/**
 * Phone navigation panel in the style of chat apps: the page slides right and blurs while the
 * panel eases in from the left. Opens from the menu button or a swipe from the left edge;
 * closes on a tap beside it, a swipe left, Escape or choosing a page.
 */
export function MobileSidePanel({
  open,
  onOpenChange,
  shellRef,
  companyName,
  branch,
  primary,
  pinned,
  recent,
  isActive,
  newOrderTo,
  onOpenModules,
  onOpenSearch,
  onOpenSettings,
}: Props) {
  const panelRef = useRef<HTMLElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const close = () => onOpenChange(false);

  useSidePanelGestures(shellRef, panelRef, openRef, onOpenChange);

  // Focus moves into the panel and back to where it was; the page behind is inert.
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    panel.inert = !open;
    if (!open) return;
    const returnTo = document.activeElement as HTMLElement | null;
    const page = shellRef.current?.querySelector<HTMLElement>(".seramet-side-content");
    if (page) page.inert = true;
    const previousOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    panel.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onOpenChange(false);
    };
    window.addEventListener("keydown", onKey);
    const media = window.matchMedia(PHONE_QUERY);
    const onMedia = () => !media.matches && onOpenChange(false);
    media.addEventListener("change", onMedia);
    return () => {
      if (page) page.inert = false;
      document.documentElement.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKey);
      media.removeEventListener("change", onMedia);
      if (returnTo?.isConnected) returnTo.focus({ preventScroll: true });
    };
  }, [onOpenChange, open, shellRef]);

  const row = (item: NavItem, emphasis: boolean) => {
    const Icon = item.icon;
    const active = isActive(item);
    return (
      <Link
        key={navItemKey(item)}
        to={item.to as never}
        {...(item.search ? { search: item.search as never } : {})}
        onClick={close}
        aria-current={active ? "page" : undefined}
        className={cn(
          "seramet-side-link",
          emphasis && "seramet-side-link-primary",
          active && "seramet-side-link-active",
        )}
      >
        {emphasis && Icon ? <Icon className="h-[22px] w-[22px]" strokeWidth={1.9} /> : null}
        <span className="truncate">{item.label}</span>
      </Link>
    );
  };

  return (
    <>
      <aside
        ref={panelRef}
        className="seramet-side-panel"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Navigation"
        aria-hidden={!open}
        data-state={open ? "open" : "closed"}
      >
        <div className="seramet-side-brand">
          <Logo compact />
          <div className="min-w-0">
            <div className="truncate text-[16px] font-extrabold tracking-tight">Seramet</div>
            <div className="truncate text-[13px] text-muted-foreground">
              {companyName ? `${companyName} · ${branch}` : branch}
            </div>
          </div>
        </div>
        <div className="seramet-side-scroll">
          <nav aria-label="Main pages">
            {primary.map((item) => row(item, true))}
            <button
              type="button"
              className="seramet-side-link seramet-side-link-primary"
              onClick={() => {
                close();
                onOpenModules();
              }}
            >
              <LayoutGrid className="h-[22px] w-[22px]" strokeWidth={1.9} />
              <span>All modules</span>
            </button>
          </nav>
          <section aria-label="Pinned pages">
            <h2 className="seramet-side-heading">Pinned</h2>
            {pinned.length ? (
              pinned.map((item) => row(item, false))
            ) : (
              <p className="seramet-side-hint">Pin pages from All modules to keep them here.</p>
            )}
          </section>
          {recent.length ? (
            <section aria-label="Recent pages">
              <h2 className="seramet-side-heading">Recent</h2>
              {recent.map((item) => row(item, false))}
            </section>
          ) : null}
        </div>
        <div className="seramet-side-footer">
          {newOrderTo ? (
            <Link to={newOrderTo as never} onClick={close} className="seramet-side-new">
              <SquarePen className="h-[19px] w-[19px]" strokeWidth={2} />
              New order
            </Link>
          ) : null}
          <span className="flex-1" />
          <button
            type="button"
            className="seramet-side-round"
            aria-label="Search"
            onClick={() => {
              close();
              onOpenSearch();
            }}
          >
            <Search className="h-5 w-5" />
          </button>
          <button
            type="button"
            className="seramet-side-round"
            aria-label="Settings"
            onClick={onOpenSettings}
          >
            <Settings className="h-5 w-5" />
          </button>
        </div>
      </aside>
      {open ? (
        <button
          type="button"
          className="seramet-side-scrim"
          aria-label="Close navigation"
          onClick={close}
        />
      ) : null}
    </>
  );
}

/** Edge swipe to open, swipe left to close; the panel follows the finger while dragging. */
function useSidePanelGestures(
  shellRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLElement | null>,
  openRef: RefObject<boolean>,
  onOpenChange: (open: boolean) => void,
) {
  useEffect(() => {
    let tracking: null | {
      x: number;
      y: number;
      t: number;
      startOpen: boolean;
      axis: "x" | "y" | null;
      progress: number;
      lastX: number;
      lastT: number;
    } = null;
    const width = () => panelRef.current?.getBoundingClientRect().width || 300;
    const setProgress = (value: number | null) => {
      const shell = shellRef.current;
      if (!shell) return;
      if (value === null) {
        shell.style.removeProperty("--side-progress");
        shell.classList.remove("seramet-side-dragging");
      } else {
        shell.classList.add("seramet-side-dragging");
        shell.style.setProperty("--side-progress", value.toFixed(4));
      }
    };
    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || !window.matchMedia(PHONE_QUERY).matches) return;
      if (document.querySelector("[role=dialog][data-state=open]:not(.seramet-side-panel)")) return;
      const touch = event.touches[0]!;
      const startOpen = Boolean(openRef.current);
      if (!startOpen && touch.clientX > EDGE_WIDTH) return;
      // POS and Kitchen open from the menu button only: a swipe there belongs to the order.
      if (!startOpen && !shellRef.current?.classList.contains("seramet-mobile-tabbed")) return;
      tracking = {
        x: touch.clientX,
        y: touch.clientY,
        t: event.timeStamp,
        startOpen,
        axis: null,
        progress: startOpen ? 1 : 0,
        lastX: touch.clientX,
        lastT: event.timeStamp,
      };
    };
    const onMove = (event: TouchEvent) => {
      if (!tracking) return;
      const touch = event.touches[0]!;
      const dx = touch.clientX - tracking.x;
      const dy = touch.clientY - tracking.y;
      if (!tracking.axis) {
        if (Math.hypot(dx, dy) < AXIS_LOCK_DISTANCE) return;
        tracking.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
        if (tracking.axis === "y") {
          tracking = null;
          return;
        }
      }
      if (event.cancelable) event.preventDefault();
      const progress = Math.min(1, Math.max(0, (tracking.startOpen ? 1 : 0) + dx / width()));
      tracking.progress = progress;
      tracking.lastX = touch.clientX;
      tracking.lastT = event.timeStamp;
      setProgress(progress);
    };
    const onEnd = (event: TouchEvent) => {
      const state = tracking;
      tracking = null;
      if (!state || state.axis !== "x") return;
      const elapsed = Math.max(1, event.timeStamp - state.t);
      const velocity = (state.lastX - state.x) / elapsed;
      const next =
        velocity > FLICK_VELOCITY
          ? true
          : velocity < -FLICK_VELOCITY
            ? false
            : state.progress > 0.5;
      setProgress(null);
      onOpenChange(next);
    };
    window.addEventListener("touchstart", onStart, { passive: true });
    window.addEventListener("touchmove", onMove, { passive: false });
    window.addEventListener("touchend", onEnd);
    window.addEventListener("touchcancel", onEnd);
    return () => {
      window.removeEventListener("touchstart", onStart);
      window.removeEventListener("touchmove", onMove);
      window.removeEventListener("touchend", onEnd);
      window.removeEventListener("touchcancel", onEnd);
      setProgress(null);
    };
  }, [onOpenChange, openRef, panelRef, shellRef]);
}
