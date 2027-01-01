import { ItemCountAlerts, ItemNumbersSheet } from "@/components/app/ItemCountAlerts";
import { useItemCounts } from "@/item-counts/use-item-counts";
import { countWarning, lowCounts } from "@/item-counts/warnings";
import { NewVersionNotice } from "@/components/app/NewVersionNotice";
import { AppOrderAlert } from "@/components/app/AppOrderAlert";
import { GuestOrderReview } from "@/components/app/GuestOrderReview";
import { HubSignInDialog } from "@/components/app/HubSignInDialog";
import { WindowsAppDownload } from "@/components/app/WindowsAppDownload";
import { clearInteractiveSignIn, revokeAllBrowserSessions } from "@/lib/auth-client";
import { emptyRecords } from "@/lib/empty-records";
import { useAttendanceDelays } from "@/hooks/use-attendance-delays";
import { useMarketplaceAttention } from "@/hooks/use-marketplace-attention";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Bell,
  AlertTriangle,
  Building2,
  Check,
  CheckCircle2,
  ChevronDown,
  LogOut,
  ClipboardList,
  HelpCircle,
  LockKeyhole,
  LayoutGrid,
  Menu,
  Moon,
  Package,
  RefreshCw,
  PanelLeft,
  PanelLeftClose,
  Plus,
  ReceiptText,
  Search,
  Sparkles,
  Store,
  Sun,
  Trash2,
  Truck,
  UserCog,
  Users,
  WalletCards,
} from "lucide-react";
import {
  getVisibleNavGroups,
  navItemIsActive,
  navItemMatchesPath,
  roleCanAccessPath,
  type NavItem,
} from "./nav";
import { Logo } from "./Logo";
import { mobileNavigationItems } from "./mobile-navigation";
import { MobileMoreSheet } from "./MobileMoreSheet";
import { ChangePasswordDialog } from "@/components/app/ChangePasswordDialog";
import { MobileSettingsSheet } from "./MobileSettingsSheet";
import { MobileSidePanel } from "./MobileSidePanel";
import {
  navItemForPath,
  navItemKey,
  pushRecentKey,
  resolveShortcutKeys,
  shortcutStorageKey,
  toggleKey,
  useStoredKeys,
} from "./mobile-shortcuts";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { usePanelWidth } from "@/hooks/use-panel-width";
import { CommandPalette } from "./CommandPalette";
import { cn } from "@/lib/utils";
import { useAppContext } from "@/lib/app-context";
import { kitchenDisplayAvailability } from "@/kitchen/kds-availability";
import { permissions as permissionCodes } from "@/platform/permissions";
import type { PermissionCode } from "@/platform/types";
import { Btn, InfoTip } from "@/components/app/ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";

type IconType = typeof Plus;
type AppNotification = {
  id: string;
  category: string;
  message: string;
  to: string;
  source: string;
  read: boolean;
  icon: IconType;
};
type WorkflowAction = {
  label: string;
  status?: string;
};

function branchIdentityColor(branchId: string, configuredColor: unknown) {
  if (typeof configuredColor === "string" && /^#[0-9a-f]{6}$/i.test(configuredColor)) {
    return configuredColor;
  }
  let hash = 0;
  for (const character of branchId) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 58% 42%)`;
}

const initialNotifications: AppNotification[] = emptyRecords();

// Quick actions under Create: the tasks people start most, each opening its page directly.
const quickCreateOptions: {
  id: string;
  label: string;
  to: string;
  icon: IconType;
  permission: PermissionCode;
}[] = [
  {
    id: "sale",
    label: "New sale",
    to: "/pos",
    icon: ReceiptText,
    permission: permissionCodes.ordersCreate,
  },
  {
    id: "stock-request",
    label: "Stock request",
    to: "/requisitions",
    icon: ClipboardList,
    permission: permissionCodes.procurementRequisitionCreate,
  },
  {
    id: "waste",
    label: "Record waste",
    to: "/stock-losses",
    icon: Trash2,
    permission: permissionCodes.wasteRecord,
  },
  {
    id: "expense",
    label: "Expense",
    to: "/expenses",
    icon: WalletCards,
    permission: permissionCodes.financeManage,
  },
  {
    id: "po",
    label: "Purchase order",
    to: "/purchase-orders",
    icon: Truck,
    permission: permissionCodes.procurementCreate,
  },
  {
    id: "customer",
    label: "Customer",
    to: "/customers",
    icon: Users,
    permission: permissionCodes.ordersCreate,
  },
  {
    id: "transfer",
    label: "Stock transfer",
    to: "/transfers",
    icon: Package,
    permission: permissionCodes.inventoryAdjust,
  },
];

// The sidebar is rebuilt on every page; keep its open section and scroll position for the
// tab so moving between pages doesn't snap groups shut or jump the menu back to the top.
let rememberedNavGroup: string | null = null;
let rememberedNavScroll = 0;

export function AppShell({
  title,
  subtitle,
  info,
  actions,
  children,
  bare,
  lockedContext,
}: {
  title?: string;
  subtitle?: ReactNode;
  /** Longer page explanation, shown behind an info icon next to the page title. */
  info?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  bare?: boolean;
  lockedContext?: {
    role: string;
    companyName: string;
    branch: string;
    userName?: string;
  };
}) {
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      setCollapsed(window.sessionStorage.getItem("seramet.navigation.collapsed") === "true");
    } catch {
      // Navigation remains usable when storage is unavailable.
    }
  }, []);
  const toggleNavigation = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      window.sessionStorage.setItem("seramet.navigation.collapsed", String(next));
    } catch {
      // The current page still keeps the preference.
    }
  };
  const navigationPanel = usePanelWidth("seramet.navigation.width", 236, 180, 320);
  const [flyoutGroup, setFlyoutGroup] = useState<string | null>(null);
  const flyoutCloseTimer = useRef<number | undefined>(undefined);
  const hoverOpenedGroup = useRef<string | null>(null);
  const clearFlyoutTimer = () => window.clearTimeout(flyoutCloseTimer.current);
  const openFlyout = (group: string) => {
    clearFlyoutTimer();
    hoverOpenedGroup.current = group;
    setFlyoutGroup(group);
  };
  const scheduleFlyoutClose = (group: string) => {
    clearFlyoutTimer();
    flyoutCloseTimer.current = window.setTimeout(
      () => setFlyoutGroup((current) => (current === group ? null : current)),
      220,
    );
  };
  useEffect(() => () => window.clearTimeout(flyoutCloseTimer.current), []);
  const [openNavGroups, setOpenNavGroups] = useState<Set<string>>(
    () => new Set(rememberedNavGroup ? [rememberedNavGroup] : []),
  );
  const navScrollRef = useRef<HTMLElement | null>(null);
  const openedForPath = useRef<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [notifications, setNotifications] = useState(initialNotifications);
  const [mutedCategories, setMutedCategories] = useState<string[]>([]);
  const [workflowAction, setWorkflowAction] = useState<WorkflowAction | null>(null);
  const {
    activeTenantId,
    branchId,
    branch,
    setBranch,
    role,
    permissions,
    moduleAccess,
    theme,
    toggleTheme,
    currentUser,
    canSwitchBranch,
    canUseAllBranchScope,
    isAllBranches,
    switchableBranchRecords,
    platformState,
  } = useAppContext();
  const companyName =
    platformState.tenants.find((tenant) => tenant.id === activeTenantId)?.tradingName ??
    "Business not configured";
  const activeBranchRecord = platformState.branches.find((item) => item.id === branchId);
  const activeBranchColor = branchIdentityColor(
    activeBranchRecord?.id ?? branchId,
    activeBranchRecord?.metadata["color"],
  );
  // Enterprise tools (several companies, brands or franchises) only make sense once the
  // business has more than one branch; the page itself stays reachable by its address.
  const tenantBranchCount = platformState.branches.filter(
    (item) => item.tenantId === activeTenantId,
  ).length;
  const deliveryProviderIds = new Set(
    platformState.providers
      .filter((provider) => provider.category === "DELIVERY")
      .map((provider) => provider.id),
  );
  const marketplaceStoreItems: NavItem[] = platformState.connections
    .filter(
      (connection) =>
        connection.tenantId === activeTenantId &&
        deliveryProviderIds.has(connection.providerId) &&
        connection.status !== "DISABLED" &&
        (!branchId ||
          branchId === "ALL" ||
          !connection.branchId ||
          connection.branchId === branchId),
    )
    .sort((a, b) => a.displayName.localeCompare(b.displayName))
    .map((connection) => ({
      label: connection.displayName,
      to: "/marketplace",
      icon: Store,
      search: { store: connection.id },
      child: true,
    }));
  const showKitchenDisplay =
    kitchenDisplayAvailability(platformState.branches, activeTenantId, branchId, isAllBranches) ===
    "ENABLED";
  const visibleNavGroups = getVisibleNavGroups(
    role,
    branch,
    permissions,
    activeTenantId,
    moduleAccess,
  )
    .map((group) => ({
      ...group,
      items: group.items
        .filter((item) => item.to !== "/enterprise" || tenantBranchCount > 1)
        .filter((item) => item.to !== "/kitchen" || showKitchenDisplay)
        // Each linked marketplace store gets its own entry under Marketplace.
        .flatMap((item) =>
          item.to === "/marketplace" ? [item, ...marketplaceStoreItems] : [item],
        ),
    }))
    .filter((group) => group.items.length > 0);
  // Only consolidate the sidebar when the operator can access both existing routes.
  // Route authorization is unchanged; online-only roles keep their own entry.
  for (const group of visibleNavGroups) {
    if (
      group.items.some((item) => item.to === "/orders") &&
      group.items.some((item) => item.to === "/online-orders")
    ) {
      group.items = group.items
        .filter((item) => item.to !== "/online-orders")
        .map((item) =>
          item.to === "/orders"
            ? { ...item, activePaths: [...(item.activePaths ?? []), "/online-orders"] }
            : item,
        );
    }
  }
  const path = useRouterState().location.pathname;
  useEffect(() => {
    setFlyoutGroup(null);
  }, [path]);
  const locationSearch = useRouterState().location.search as Record<string, unknown>;
  const isActive = (item: NavItem, siblings: readonly NavItem[] = []) =>
    navItemIsActive(item, path, locationSearch, siblings);
  const navigate = useNavigate();
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const signOut = () => {
    clearInteractiveSignIn();
    void revokeAllBrowserSessions()
      .catch((error: unknown) => {
        const message =
          error instanceof Error ? error.message : "Could not confirm secure sign-out.";
        window.alert(
          message +
            " This device may still have a valid server session. Retry signing out when connected.",
        );
      })
      .finally(() => {
        window.localStorage.removeItem("seramet.session.tenant-id");
        window.localStorage.removeItem("seramet.session.user-id");
        window.location.replace("/pos-login");
      });
  };

  const [pinnedKeys, setPinnedKeys] = useStoredKeys(
    shortcutStorageKey("pinned", activeTenantId, currentUser.id),
  );
  const [recentKeys, setRecentKeys] = useStoredKeys(
    shortcutStorageKey("recent", activeTenantId, currentUser.id),
  );
  const recentItem = navItemForPath(path, visibleNavGroups);
  const recentItemKey = recentItem ? navItemKey(recentItem) : "";
  useEffect(() => {
    if (recentItemKey) setRecentKeys((current) => pushRecentKey(current, recentItemKey));
  }, [recentItemKey, setRecentKeys]);
  const mobileTabItems = mobileNavigationItems(visibleNavGroups);
  const pinnedItems = resolveShortcutKeys(pinnedKeys, visibleNavGroups);
  const recentItems = resolveShortcutKeys(recentKeys, visibleNavGroups).filter(
    (item) => !isActive(item),
  );
  const allVisibleItems = visibleNavGroups.flatMap((group) => group.items);
  const posItem = allVisibleItems.find((item) => item.to === "/pos");
  const setupItem = allVisibleItems.find((item) => item.to === "/setup");
  const activeTabIndex = mobileMoreOpen
    ? mobileTabItems.length
    : mobileTabItems.findIndex((item) => isActive(item));

  useEffect(() => {
    const matching = visibleNavGroups
      .filter((group) => group.group && group.items.some((item) => navItemMatchesPath(item, path)))
      .map((group) => group.group);
    // Only when the page changes: a section the user opens by hand stays open until then.
    if (!matching.length || openedForPath.current === path) return;
    openedForPath.current = path;
    // A page listed in two sections (Stock Requests) keeps whichever of them is open.
    setOpenNavGroups((current) =>
      matching.some((group) => current.has(group)) && current.size === 1
        ? current
        : new Set([matching[0]!]),
    );
  }, [path, visibleNavGroups]);

  useEffect(() => {
    rememberedNavGroup = [...openNavGroups][0] ?? null;
  }, [openNavGroups]);

  // Restore the menu's position once the page's section has opened, so a shorter menu
  // doesn't clamp it; runs again whenever the menu is shown (expand, mobile open).
  useLayoutEffect(() => {
    if (navScrollRef.current) navScrollRef.current.scrollTop = rememberedNavScroll;
  }, [openNavGroups]);
  const attachNavScroll = (element: HTMLElement | null) => {
    navScrollRef.current = element;
    if (element) element.scrollTop = rememberedNavScroll;
  };

  const visibleNotifications = notifications.filter(
    (item) => !mutedCategories.includes(item.category),
  );
  const delayFeed = useAttendanceDelays();
  const marketplaceFeed = useMarketplaceAttention();
  const { counts: itemCounts } = useItemCounts();
  const itemWarnings = lowCounts(itemCounts);
  const [numbersOpen, setNumbersOpen] = useState(false);
  const unreadCount =
    visibleNotifications.filter((item) => !item.read).length +
    delayFeed.unread +
    marketplaceFeed.orders.length +
    itemWarnings.length;
  const availableQuickCreate = useMemo(
    () =>
      quickCreateOptions.filter(
        (item) =>
          permissions.includes(item.permission) &&
          roleCanAccessPath(role, item.to, branch, permissions, activeTenantId, moduleAccess),
      ),
    [activeTenantId, branch, moduleAccess, permissions, role],
  );
  const operatorName = lockedContext?.userName ?? currentUser.name;
  const operatorInitials = operatorName
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // A boolean, not the permissions array: the array is rebuilt on every session refresh,
  // which re-ran this effect and fetched diagnostics again on each page.
  const watchesIntegrations = permissions.includes(permissionCodes.settingsIntegrationManage);
  useEffect(() => {
    if (!watchesIntegrations) return;
    let cancelled = false;
    // Refreshes can overlap (timer and tab return); only the latest one may update alerts.
    let latestRefresh = 0;
    const refreshIntegrationAlerts = async () => {
      const refreshId = ++latestRefresh;
      try {
        const response = await fetch("/api/seramet/integrations/alerts", {
          headers: {
            "x-seramet-tenant-id": activeTenantId,
            "x-seramet-user-id": currentUser.id,
          },
        });
        // Counts only: the full diagnostics lists are for the Integrations page.
        const payload = (await response.json()) as {
          ok?: boolean;
          deadLetters?: number;
          mappingIssues?: number;
          unhealthy?: number;
          unhealthyMessage?: string | null;
        };
        if (cancelled || refreshId !== latestRefresh || !payload.ok) return;
        const deadLetters = payload.deadLetters ?? 0;
        const mappingIssues = payload.mappingIssues ?? 0;
        const unhealthy = payload.unhealthy ?? 0;
        const next: AppNotification[] = [];
        if (deadLetters)
          next.push({
            id: "integration-dead-letter",
            category: "Integrations",
            message: `${deadLetters} integration event${deadLetters === 1 ? "" : "s"} need recovery`,
            to: "/integrations",
            source: "Integration dead-letter queue",
            read: false,
            icon: AlertTriangle,
          });
        if (mappingIssues)
          next.push({
            id: "integration-mapping",
            category: "Integrations",
            message: `${mappingIssues} external mapping issue${mappingIssues === 1 ? "" : "s"} need review`,
            to: "/integrations",
            source: "Integration mapping validation",
            read: false,
            icon: AlertTriangle,
          });
        if (unhealthy)
          next.push({
            id: "integration-health",
            category: "Integrations",
            message: `${unhealthy} provider connection${unhealthy === 1 ? "" : "s"} are not healthy`,
            to: "/integrations",
            source: payload.unhealthyMessage ?? "Integration health",
            read: false,
            icon: AlertTriangle,
          });
        setNotifications((current) => [
          ...current.filter((item) => !item.id.startsWith("integration-")),
          ...next,
        ]);
      } catch {
        // The local POS remains operational while integration diagnostics are unavailable.
      }
    };
    void refreshIntegrationAlerts();
    // A hidden tab does not poll; it catches up as soon as it is shown again.
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void refreshIntegrationAlerts();
    }, 60_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refreshIntegrationAlerts();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [activeTenantId, currentUser.id, watchesIntegrations]);

  useEffect(() => {
    const onWorkflowAction = (event: Event) => {
      const label = (event as CustomEvent<{ label?: string }>).detail?.label?.trim();
      if (!label) return;
      runWorkflowAction(label);
    };
    window.addEventListener("seramet:workflow-action", onWorkflowAction);
    return () => window.removeEventListener("seramet:workflow-action", onWorkflowAction);
  });

  const openNotification = (item: AppNotification) => {
    setNotifications((current) =>
      current.map((notification) =>
        notification.id === item.id ? { ...notification, read: true } : notification,
      ),
    );
    navigate({ to: item.to as never });
  };

  const markNotificationRead = (id: string) => {
    setNotifications((current) =>
      current.map((item) => (item.id === id ? { ...item, read: true } : item)),
    );
  };

  const muteCategory = (category: string) => {
    setMutedCategories((current) =>
      current.includes(category)
        ? current.filter((item) => item !== category)
        : [...current, category],
    );
  };

  const runWorkflowAction = (label: string) => {
    const normalized = label.toLowerCase();
    if (normalized.includes("print")) {
      window.print();
      setWorkflowAction({ label, status: "Print dialog opened for the current page." });
      return;
    }
    if (normalized.includes("export") || normalized.includes("download")) {
      exportCurrentPage(label);
      return;
    }
    const route = routeForAction(label);
    if (route && route !== path) {
      navigate({ to: route as never });
      return;
    }
    return;
  };

  const exportCurrentPage = (label: string) => {
    const rows = Array.from(document.querySelectorAll("main table tr"))
      .map((row) =>
        Array.from(row.querySelectorAll("th,td")).map((cell) =>
          cleanCsvCell(cell.textContent ?? ""),
        ),
      )
      .filter((row) => row.some(Boolean));
    const csvRows =
      rows.length > 0
        ? rows
        : [
            ["Page", "Branch", "Role", "Generated"],
            [title ?? path, branch, role, new Date().toISOString()],
          ];
    const csv = csvRows
      .map((row) => row.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(","))
      .join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${path.replace(/^\//, "").replaceAll("/", "-") || "dashboard"}-${Date.now()}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    setWorkflowAction({ label, status: "Export downloaded for the current filtered view." });
  };

  const dispatchWorkflowAction = (label: string) => {
    window.dispatchEvent(new CustomEvent("seramet:workflow-action", { detail: { label } }));
  };

  // Accordion: opening a section closes the one that was open.
  const toggleNavGroup = (group: string) => {
    setOpenNavGroups((current) => (current.has(group) ? new Set() : new Set([group])));
  };

  const collapsedNav = () => (
    <nav className="flex-1 overflow-y-auto px-2 py-3" aria-label="Main navigation">
      {visibleNavGroups.map((g) => {
        const hasActiveItem = g.items.some((item) => navItemMatchesPath(item, path));
        if (!g.group) {
          return g.items.map((item) => {
            const Icon = item.icon;
            const active = navItemMatchesPath(item, path);
            return item.to ? (
              <Link
                key={item.label + item.to}
                to={item.to}
                title={item.label}
                aria-label={item.label}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "mb-1 flex min-h-10 items-center justify-center rounded-md transition-colors",
                  active
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                )}
              >
                {Icon && <Icon className="h-4 w-4" />}
              </Link>
            ) : null;
          });
        }
        const GroupIcon = g.items.find((item) => item.icon)?.icon;
        return (
          <Popover
            key={g.group}
            open={flyoutGroup === g.group}
            onOpenChange={(open) => {
              clearFlyoutTimer();
              if (open) hoverOpenedGroup.current = null;
              setFlyoutGroup((current) => (open ? g.group : current === g.group ? null : current));
            }}
          >
            <PopoverTrigger
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse") openFlyout(g.group);
              }}
              onPointerLeave={(event) => {
                if (event.pointerType === "mouse") scheduleFlyoutClose(g.group);
              }}
              onClick={(event) => {
                if (event.detail > 0 && flyoutGroup === g.group) event.preventDefault();
              }}
              title={g.group}
              aria-label={g.group}
              className={cn(
                "mb-1 flex min-h-10 w-full items-center justify-center rounded-md transition-colors",
                hasActiveItem
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:bg-secondary hover:text-foreground",
              )}
            >
              {GroupIcon && <GroupIcon className="h-4 w-4" />}
            </PopoverTrigger>
            <PopoverContent
              side="right"
              align="start"
              onPointerEnter={clearFlyoutTimer}
              onPointerLeave={(event) => {
                if (event.pointerType === "mouse") scheduleFlyoutClose(g.group);
              }}
              onOpenAutoFocus={(event) => {
                if (hoverOpenedGroup.current === g.group) event.preventDefault();
              }}
              onCloseAutoFocus={(event) => {
                if (hoverOpenedGroup.current === g.group) event.preventDefault();
              }}
              className="max-h-[var(--radix-popover-content-available-height)] w-56 overflow-y-auto border-border bg-card p-1.5 shadow-lg"
            >
              <div className="px-2.5 pb-1.5 pt-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {g.group}
              </div>
              {g.items.map((item) => {
                const active = isActive(item, g.items);
                const Icon = item.icon;
                return item.to ? (
                  <Link
                    key={item.label + item.to + JSON.stringify(item.search ?? {})}
                    to={item.to}
                    {...(item.search ? { search: item.search as never } : {})}
                    aria-current={active ? "page" : undefined}
                    onClick={() => setFlyoutGroup(null)}
                    className={cn(
                      "flex min-h-9 items-center gap-2.5 rounded-md px-2.5 text-[13px] transition-colors",
                      item.child && "ml-4 text-[12px]",
                      active
                        ? "bg-accent font-semibold text-accent-foreground"
                        : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                    )}
                  >
                    {Icon && <Icon className="h-4 w-4 shrink-0" />}
                    <span className="truncate">{item.label}</span>
                  </Link>
                ) : null;
              })}
            </PopoverContent>
          </Popover>
        );
      })}
    </nav>
  );

  const navContent = (isCollapsed = false, onNavigate?: () => void) =>
    isCollapsed ? (
      collapsedNav()
    ) : (
      <nav
        ref={attachNavScroll}
        onScroll={(event) => {
          rememberedNavScroll = event.currentTarget.scrollTop;
        }}
        className="flex-1 overflow-y-auto px-2 py-3"
        aria-label="Main navigation"
      >
        {visibleNavGroups.map((g) => {
          const hasActiveItem = g.items.some((item) => navItemMatchesPath(item, path));
          const isOpen = !g.group || isCollapsed || openNavGroups.has(g.group);
          const GroupIcon = g.items.find((item) => item.icon)?.icon;
          const groupId = `nav-group-${g.group.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

          return (
            <div key={g.group || "primary"} className="mb-1">
              {g.group && !isCollapsed && (
                <button
                  type="button"
                  className={cn(
                    "group flex min-h-10 w-full items-center gap-2 rounded-md px-2.5 text-left text-[12px] font-semibold transition-colors",
                    hasActiveItem || isOpen
                      ? "bg-secondary/70 text-foreground"
                      : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
                  )}
                  aria-expanded={isOpen}
                  aria-controls={groupId}
                  onClick={() => toggleNavGroup(g.group)}
                >
                  {GroupIcon && (
                    <GroupIcon
                      className={cn(
                        "h-4 w-4 shrink-0",
                        hasActiveItem ? "text-primary" : "text-muted-foreground",
                      )}
                      strokeWidth={1.9}
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate">{g.group}</span>
                  <span className="min-w-5 rounded bg-background/80 px-1.5 py-0.5 text-center text-[10px] font-semibold tabular-nums text-muted-foreground">
                    {g.items.length}
                  </span>
                  <ChevronDown
                    className={cn(
                      "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-200",
                      isOpen && "rotate-180",
                    )}
                  />
                </button>
              )}
              <div
                id={g.group ? groupId : undefined}
                className={cn(
                  "space-y-0.5",
                  g.group && !isCollapsed && "ml-4 mt-1 border-l border-border/80 pl-2",
                  !isOpen && "hidden",
                )}
              >
                {g.items.map((item, idx, items) => {
                  const active =
                    isActive(item, items) &&
                    (Boolean(item.search) ||
                      items.findIndex(
                        (candidate) => candidate.to === item.to && !candidate.search,
                      ) === idx);
                  const Icon = item.icon;
                  const content = (
                    <span
                      className={cn(
                        "group flex min-h-9 items-center gap-2.5 rounded-md px-3 py-2 text-[13px] font-medium transition-colors",
                        active
                          ? "bg-accent text-accent-foreground shadow-sm ring-1 ring-border/70"
                          : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                        isCollapsed && "justify-center px-0",
                        item.child && !isCollapsed && "ml-4 text-[12px]",
                      )}
                    >
                      {Icon && (
                        <Icon className="h-4 w-4 shrink-0" strokeWidth={active ? 2.2 : 1.8} />
                      )}
                      {!isCollapsed && <span className="truncate">{item.label}</span>}
                    </span>
                  );
                  return item.to ? (
                    <Link
                      key={item.label + item.to + JSON.stringify(item.search ?? {})}
                      to={item.to}
                      {...(item.search ? { search: item.search as never } : {})}
                      title={item.label}
                      aria-current={active ? "page" : undefined}
                      onClick={onNavigate}
                    >
                      {content}
                    </Link>
                  ) : (
                    <div key={item.label} className="cursor-default opacity-70">
                      {content}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </nav>
    );

  return (
    <div
      ref={shellRef}
      data-side-panel={mobileNavOpen ? "open" : "closed"}
      className={cn(
        "flex min-h-screen w-full bg-background seramet-app-shell",
        !bare && "seramet-mobile-tabbed",
      )}
    >
      {paletteOpen && <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />}
      {/* Every page has the menu button, POS and Kitchen too, so every page has the panel. */}
      <MobileSidePanel
        open={mobileNavOpen}
        onOpenChange={setMobileNavOpen}
        shellRef={shellRef}
        companyName={companyName}
        branch={branch}
        primary={mobileTabItems}
        pinned={pinnedItems}
        recent={recentItems}
        isActive={(item) => isActive(item)}
        newOrderTo={posItem?.to}
        onOpenModules={() => setMobileMoreOpen(true)}
        onOpenSearch={() => setPaletteOpen(true)}
        onOpenSettings={() => {
          setMobileNavOpen(false);
          setMobileSettingsOpen(true);
        }}
      />
      <Sheet open={aiOpen} onOpenChange={setAiOpen}>
        <SheetContent className="w-full overflow-y-auto border-border bg-card p-0 sm:max-w-[420px]">
          <SheetHeader className="border-b border-border px-4 py-4 text-left">
            <SheetTitle className="flex items-center gap-2 text-[16px]">
              <Sparkles className="h-4 w-4 text-primary" />
              Ask Seramet
            </SheetTitle>
            <SheetDescription className="flex items-center gap-1">
              Current scope: {branch}
            </SheetDescription>
          </SheetHeader>
          <div className="space-y-4 p-4">
            <Btn
              variant="primary"
              className="w-full"
              onClick={() => {
                setAiOpen(false);
                void navigate({ to: "/ai" });
              }}
            >
              <Sparkles className="h-4 w-4" /> Open Ask Seramet
            </Btn>
          </div>
        </SheetContent>
      </Sheet>

      <aside
        className="sticky top-0 hidden h-screen shrink-0 flex-col border-r border-border bg-card lg:flex"
        style={{
          width: collapsed
            ? 68
            : bare
              ? `min(${navigationPanel.width}px, max(180px, calc(100vw - 700px)))`
              : navigationPanel.width,
        }}
      >
        {!collapsed && (
          <PanelResizeHandle
            label="Resize main navigation"
            side="left"
            panel={navigationPanel}
            style={{ left: "100%" }}
          />
        )}
        <div className="flex h-16 items-center gap-2 border-b border-border px-4">
          <Logo compact={collapsed} />
        </div>
        {navContent(collapsed)}
        {permissions.includes(permissionCodes.deviceActivate) && (
          <WindowsAppDownload collapsed={collapsed} />
        )}
        <button
          aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
          onClick={() => {
            clearFlyoutTimer();
            setFlyoutGroup(null);
            toggleNavigation();
          }}
          className="flex items-center gap-2 border-t border-border px-4 py-3 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          {collapsed ? <PanelLeft className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
          {!collapsed && "Collapse"}
        </button>
      </aside>

      <div className="seramet-side-content flex min-w-0 flex-1 flex-col">
        <header
          className={cn(
            "seramet-mobile-header sticky top-0 z-30 flex min-h-16 flex-wrap items-center gap-2 border-b border-border bg-card/95 px-3 py-2 backdrop-blur sm:flex-nowrap md:gap-3 md:px-6",
            !bare && "seramet-header-compact",
          )}
        >
          <div className="flex items-center gap-2 lg:hidden">
            <button
              onClick={() => setMobileNavOpen(true)}
              className="seramet-round-button"
              aria-label="Open navigation"
              aria-expanded={mobileNavOpen}
              title="Open navigation"
            >
              <Menu className="h-[18px] w-[18px] text-muted-foreground" />
            </button>
            <span className="seramet-header-logo">
              <Logo compact />
            </span>
          </div>
          {lockedContext && (
            <div className="flex min-w-0 items-center gap-2" title={lockedContext.companyName}>
              <Store className="h-4 w-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 leading-tight">
                <div className="truncate text-[13px] font-semibold">{lockedContext.branch}</div>
                <div className="truncate text-[11px] text-muted-foreground">
                  {lockedContext.companyName}
                </div>
              </div>
            </div>
          )}
          <button
            onClick={() => setPaletteOpen(true)}
            aria-label="Search orders, items, people"
            className={cn(
              "seramet-header-search flex h-9 w-9 min-w-0 flex-none items-center justify-center gap-2 rounded-md border border-border bg-secondary/60 text-left text-sm text-muted-foreground transition-colors hover:bg-secondary md:px-2.5",
              !bare && "xl:max-w-md xl:flex-1 xl:justify-start xl:px-3",
            )}
          >
            <Search className="h-4 w-4 shrink-0" />
            {!bare && (
              <span className="hidden truncate xl:inline">Search orders, items, people...</span>
            )}
            {!bare && (
              <kbd className="ml-auto hidden shrink-0 rounded border border-border bg-card px-1.5 py-0.5 text-[10px] font-semibold xl:inline">
                Ctrl K
              </kbd>
            )}
          </button>

          <div className="seramet-header-actions ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5 sm:flex-nowrap">
            {lockedContext ? null : (
              <>
                <div className="hidden items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-left lg:flex">
                  <UserCog className="h-4 w-4 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="text-[11px] leading-tight text-muted-foreground">
                      {currentUser.name}
                    </div>
                    <div className="truncate text-[13px] font-semibold leading-tight">{role}</div>
                  </div>
                </div>
                {canSwitchBranch ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      aria-label={`Change active branch. Current branch: ${branch}`}
                      className="seramet-branch-chip flex max-w-[164px] items-center gap-2 rounded-md border border-border px-2 py-1.5 text-left hover:bg-secondary sm:max-w-none sm:px-2.5"
                    >
                      <span
                        className="grid h-7 w-7 shrink-0 place-items-center rounded text-[10px] font-bold text-white"
                        style={{ backgroundColor: activeBranchColor }}
                      >
                        {branch === "All Branches"
                          ? "ALL"
                          : (activeBranchRecord?.code.slice(0, 3) ?? "BR")}
                      </span>
                      <div className="min-w-0">
                        <div className="seramet-branch-meta text-[11px] leading-tight text-muted-foreground">
                          {companyName}
                        </div>
                        <div className="truncate text-[13px] font-semibold leading-tight">
                          {branch}
                        </div>
                      </div>
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-[250px]">
                      <DropdownMenuLabel>Authorized branch context</DropdownMenuLabel>
                      <DropdownMenuSeparator />
                      {canUseAllBranchScope && (
                        <DropdownMenuItem onClick={() => setBranch("All branches")}>
                          <Building2 className="mr-2 h-4 w-4 text-muted-foreground" />
                          <span className="flex-1">All branches</span>
                          {branch === "All Branches" && <Check className="ml-2 h-4 w-4" />}
                        </DropdownMenuItem>
                      )}
                      {canUseAllBranchScope && <DropdownMenuSeparator />}
                      {switchableBranchRecords.map((branchOption) => (
                        <DropdownMenuItem
                          key={branchOption.id}
                          onClick={() => setBranch(branchOption.id)}
                        >
                          <span
                            className="mr-2 h-2.5 w-2.5 shrink-0 rounded-full"
                            style={{
                              backgroundColor: branchIdentityColor(
                                branchOption.id,
                                branchOption.metadata["color"],
                              ),
                            }}
                          />
                          <span className="flex-1">
                            <span className="block text-[13px] font-semibold">
                              {branchOption.name}
                            </span>
                            <span className="block text-[10px] text-muted-foreground">
                              {branchOption.code}
                            </span>
                          </span>
                          {branchOption.id === branchId && branch !== "All Branches" && (
                            <Check className="ml-2 h-4 w-4" />
                          )}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <div
                    className="seramet-branch-chip flex max-w-[164px] items-center gap-2 rounded-md border border-border px-2 py-1.5 text-left sm:max-w-none sm:px-2.5"
                    title="This branch is assigned by an administrator"
                  >
                    <span
                      className="grid h-7 w-7 shrink-0 place-items-center rounded text-[10px] font-bold text-white"
                      style={{ backgroundColor: activeBranchColor }}
                    >
                      {activeBranchRecord?.code.slice(0, 3) ?? "BR"}
                    </span>
                    <div className="min-w-0">
                      <div className="seramet-branch-meta text-[11px] leading-tight text-muted-foreground">
                        {companyName} · {activeBranchRecord?.code ?? "Branch"}
                      </div>
                      <div className="truncate text-[13px] font-semibold leading-tight">
                        {branch}
                      </div>
                    </div>
                    <LockKeyhole className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  </div>
                )}
              </>
            )}

            {availableQuickCreate.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger className="flex h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-[13px] font-semibold text-primary-foreground hover:opacity-90">
                  <Plus className="h-4 w-4" /> <span className="hidden sm:inline">Create</span>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuLabel>Quick actions</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  {availableQuickCreate.map((item) => {
                    const Icon = item.icon;
                    return (
                      <DropdownMenuItem
                        key={item.id}
                        onClick={() => void navigate({ to: item.to as never })}
                      >
                        <Icon className="mr-2 h-4 w-4" />
                        {item.label}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            {!bare && (
              <button
                onClick={() => window.location.reload()}
                className="hidden h-9 w-9 place-items-center rounded-md hover:bg-secondary sm:grid"
                title="Reload page"
                aria-label="Reload page"
              >
                <RefreshCw className="h-[18px] w-[18px]" />
              </button>
            )}
            <button
              onClick={() => setAiOpen(true)}
              className="hidden h-9 w-9 place-items-center rounded-md hover:bg-secondary sm:grid"
              title="Seramet AI"
            >
              <Sparkles className="h-[18px] w-[18px] text-primary" />
            </button>
            <button
              onClick={toggleTheme}
              className="seramet-header-theme grid h-9 w-9 place-items-center rounded-md hover:bg-secondary"
              title="Toggle dark mode"
            >
              {theme === "dark" ? (
                <Sun className="h-[18px] w-[18px] text-muted-foreground" />
              ) : (
                <Moon className="h-[18px] w-[18px] text-muted-foreground" />
              )}
            </button>
            <button
              type="button"
              onClick={signOut}
              className="grid h-9 w-9 place-items-center rounded-md hover:bg-secondary"
              title="Sign out"
              aria-label="Sign out"
            >
              <LogOut className="h-[18px] w-[18px] text-muted-foreground" />
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label={`Notifications (${unreadCount})`}
                className="relative grid h-9 w-9 place-items-center rounded-md hover:bg-secondary"
              >
                <Bell className="h-[18px] w-[18px] text-muted-foreground" />
                {unreadCount > 0 && (
                  <span className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-danger" />
                )}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-[320px]">
                <div className="flex items-center justify-between px-2 py-1.5">
                  <DropdownMenuLabel className="p-0">Notifications</DropdownMenuLabel>
                  {visibleNotifications.length > 0 && (
                    <button
                      onClick={() =>
                        setNotifications((current) =>
                          current.map((item) => ({ ...item, read: true })),
                        )
                      }
                      className="text-[11px] font-semibold text-primary hover:underline"
                    >
                      Mark general alerts read
                    </button>
                  )}
                </div>
                <DropdownMenuSeparator />
                {marketplaceFeed.enabled && (
                  <DropdownMenuItem
                    onSelect={(event) => {
                      event.preventDefault();
                      marketplaceFeed.toggleSound();
                    }}
                  >
                    {marketplaceFeed.sound ? "Turn app order sound off" : "Turn app order sound on"}
                  </DropdownMenuItem>
                )}
                {marketplaceFeed.unavailable && (
                  <DropdownMenuItem disabled>App order alerts disconnected</DropdownMenuItem>
                )}
                {marketplaceFeed.orders.length > 0 && (
                  <DropdownMenuItem asChild>
                    <Link to="/marketplace">
                      {marketplaceFeed.orders.length === 1
                        ? "1 app order waiting"
                        : `${marketplaceFeed.orders.length} app orders waiting`}
                    </Link>
                  </DropdownMenuItem>
                )}
                {delayFeed.canManage && delayFeed.unread > 0 && (
                  <DropdownMenuItem asChild>
                    <Link to="/attendance">
                      {delayFeed.unread} unread arrival request(s) · Review
                    </Link>
                  </DropdownMenuItem>
                )}
                {itemWarnings.map((count) => (
                  <DropdownMenuItem key={count.id} onSelect={() => setNumbersOpen(true)}>
                    {countWarning(count)}
                  </DropdownMenuItem>
                ))}
                {itemCounts.length > 0 && (
                  <DropdownMenuItem onSelect={() => setNumbersOpen(true)}>
                    See all portions and drinks
                  </DropdownMenuItem>
                )}
                {visibleNotifications.map((item) => {
                  const Icon = item.icon;
                  return (
                    <DropdownMenuItem
                      key={item.id}
                      className="items-start gap-2 py-2"
                      onSelect={(event) => event.preventDefault()}
                    >
                      <Icon
                        className={cn(
                          "mt-0.5 h-4 w-4 shrink-0",
                          item.read ? "text-muted-foreground" : "text-primary",
                        )}
                      />
                      <span className="min-w-0">
                        <span className="block text-[12px] font-semibold">{item.category}</span>
                        <span className="block text-[12px] text-muted-foreground">
                          {item.message}
                        </span>
                        <span className="block text-[11px] text-muted-foreground">
                          {item.source}
                        </span>
                        <span className="mt-1 flex flex-wrap gap-2">
                          <button
                            onClick={() => openNotification(item)}
                            className="font-semibold text-primary hover:underline"
                          >
                            Open
                          </button>
                          {!item.read && (
                            <button
                              onClick={() => markNotificationRead(item.id)}
                              className="font-semibold text-muted-foreground hover:text-foreground"
                            >
                              Mark read
                            </button>
                          )}
                          <button
                            onClick={() => muteCategory(item.category)}
                            className="font-semibold text-muted-foreground hover:text-foreground"
                          >
                            Mute {item.category}
                          </button>
                        </span>
                      </span>
                    </DropdownMenuItem>
                  );
                })}
                {visibleNotifications.length === 0 &&
                  delayFeed.unread === 0 &&
                  marketplaceFeed.orders.length === 0 && (
                    <DropdownMenuItem disabled>No active notifications</DropdownMenuItem>
                  )}
                {mutedCategories.length > 0 && (
                  <>
                    <DropdownMenuSeparator />
                    {mutedCategories.map((category) => (
                      <DropdownMenuItem key={category} onClick={() => muteCategory(category)}>
                        Unmute {category}
                      </DropdownMenuItem>
                    ))}
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            <button
              onClick={() => setAiOpen(true)}
              className="hidden h-9 w-9 place-items-center rounded-md hover:bg-secondary sm:grid"
              title="Help"
            >
              <HelpCircle className="h-[18px] w-[18px] text-muted-foreground" />
            </button>
            <button
              type="button"
              onClick={() => setChangePasswordOpen(true)}
              className="ml-1 hidden min-w-0 items-center gap-2 rounded-md text-left hover:bg-secondary sm:flex"
              title={`${operatorName} · ${lockedContext?.role ?? role}`}
              aria-label="Change password or PIN"
            >
              <div className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-accent text-[11px] font-bold text-accent-foreground">
                {operatorInitials}
              </div>
              <div className={cn("hidden min-w-0 leading-tight xl:block", bare && "lg:block")}>
                <div className="max-w-32 truncate text-[13px] font-semibold">{operatorName}</div>
                <div className="text-[11px] text-muted-foreground">
                  {lockedContext?.role ?? role}
                </div>
              </div>
            </button>
          </div>
        </header>

        <ChangePasswordDialog
          open={changePasswordOpen}
          onOpenChange={setChangePasswordOpen}
          onSignOut={signOut}
        />

        <Dialog open={!!workflowAction} onOpenChange={(open) => !open && setWorkflowAction(null)}>
          <DialogContent className="max-w-[480px] border-border bg-card">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <CheckCircle2 className="h-5 w-5 text-primary" />
                {workflowAction?.label}
              </DialogTitle>
              <DialogDescription>{workflowAction?.status}</DialogDescription>
            </DialogHeader>
            <div className="flex justify-end border-t border-border pt-4">
              <Btn onClick={() => setWorkflowAction(null)}>Close</Btn>
            </div>
          </DialogContent>
        </Dialog>

        <GuestOrderReview />
        <AppOrderAlert feed={marketplaceFeed} />
        <HubSignInDialog />
        <NewVersionNotice />
        {bare ? (
          <main className="min-w-0 flex-1 overflow-x-hidden">{children}</main>
        ) : (
          <main className="seramet-mobile-main min-w-0 flex-1 overflow-x-hidden px-4 py-5 md:px-6">
            {title && (
              <div className="seramet-page-heading mb-5 grid grid-cols-1 items-start gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <h1 className="min-w-0 truncate text-[22px] font-bold tracking-tight">
                      {title}
                    </h1>
                    {info && <InfoTip label={`About ${title}`}>{info}</InfoTip>}
                  </div>
                  {subtitle && (
                    <div className="mt-0.5 text-[13px] text-muted-foreground">{subtitle}</div>
                  )}
                </div>
                {actions && (
                  <div className="seramet-page-actions flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
                    {actions}
                  </div>
                )}
              </div>
            )}
            {children}
          </main>
        )}
        {!bare && (
          <nav
            className="seramet-mobile-tabs lg:hidden"
            aria-label="Mobile shortcuts"
            style={
              {
                "--tab-count": mobileTabItems.length + 1,
                "--tab-index": Math.max(0, activeTabIndex),
              } as CSSProperties
            }
          >
            <span
              className="seramet-mobile-tab-indicator"
              data-visible={activeTabIndex >= 0}
              aria-hidden="true"
            />
            {mobileTabItems.map((item) => {
              const Icon = item.icon;
              const active = isActive(item);
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  aria-current={active ? "page" : undefined}
                  className={cn("seramet-mobile-tab", active && "seramet-mobile-tab-active")}
                >
                  <span className="seramet-mobile-tab-icon" aria-hidden="true">
                    {Icon && <Icon className="h-[22px] w-[22px]" strokeWidth={1.9} />}
                  </span>
                  <span>{item.label}</span>
                </Link>
              );
            })}
            <button
              type="button"
              className={cn("seramet-mobile-tab", mobileMoreOpen && "seramet-mobile-tab-active")}
              aria-label="All navigation"
              aria-expanded={mobileMoreOpen}
              onClick={() => setMobileMoreOpen(true)}
            >
              <span className="seramet-mobile-tab-icon" aria-hidden="true">
                <LayoutGrid className="h-[22px] w-[22px]" strokeWidth={1.9} />
              </span>
              <span>More</span>
            </button>
          </nav>
        )}
        <MobileMoreSheet
          open={mobileMoreOpen}
          onOpenChange={setMobileMoreOpen}
          groups={visibleNavGroups}
          isActive={isActive}
          subtitle={`${role} · ${branch}`}
          pinnedKeys={pinnedKeys}
          onTogglePin={(item) => setPinnedKeys((current) => toggleKey(current, navItemKey(item)))}
        />
        <MobileSettingsSheet
          open={mobileSettingsOpen}
          onOpenChange={setMobileSettingsOpen}
          userName={operatorName}
          role={lockedContext?.role ?? role}
          companyName={companyName}
          branch={branch}
          theme={theme}
          onToggleTheme={toggleTheme}
          setupTo={setupItem?.to}
          onChangePassword={() => {
            setMobileSettingsOpen(false);
            setChangePasswordOpen(true);
          }}
          onSignOut={signOut}
        />
      </div>
      <ItemCountAlerts />
      <ItemNumbersSheet open={numbersOpen} onOpenChange={setNumbersOpen} />
    </div>
  );
}

function cleanCsvCell(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function routeForAction(label: string) {
  const normalized = label.toLowerCase();
  const entries: [string, string][] = [
    ["open pos", "/pos"],
    ["attendance", "/attendance"],
    ["receiving", "/receiving"],
    ["schedule", "/schedule"],
    ["purchase order", "/purchase-orders"],
    ["requisition", "/requisitions"],
    ["supplier", "/suppliers"],
    ["expense", "/expenses"],
    ["report", "/reports"],
    ["customer", "/customers"],
    ["inventory", "/inventory"],
    ["stock", "/inventory"],
    ["reservation", "/reservations"],
    ["invoice", "/invoices"],
    ["receipt", "/receipts"],
    ["refund", "/refunds"],
    ["return", "/refunds"],
    ["campaign", "/campaigns"],
  ];
  return entries.find(([key]) => normalized.includes(key))?.[1];
}
