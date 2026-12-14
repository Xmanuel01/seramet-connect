import {
  Award,
  Activity,
  BadgeDollarSign,
  BarChart3,
  Bike,
  Bell,
  BookOpen,
  Boxes,
  Building2,
  Calculator,
  CalendarDays,
  CalendarX,
  ChefHat,
  ClipboardCheck,
  ClipboardList,
  FileSpreadsheet,
  FileText,
  Gauge,
  Gift,
  GitBranch,
  Globe2,
  HandCoins,
  IdCard,
  Landmark,
  Layers,
  LayoutDashboard,
  ListTodo,
  Martini,
  Megaphone,
  MessageSquare,
  PackageCheck,
  Plug,
  Printer,
  ReceiptText,
  QrCode,
  RotateCcw,
  Scale,
  Settings,
  ShieldCheck,
  ShoppingCart,
  Sparkles,
  Store,
  Tags,
  TrendingUp,
  Truck,
  UserPlus,
  UserRound,
  Users,
  Wallet,
  Warehouse,
  Wifi,
  type LucideIcon,
} from "lucide-react";
import type { AppRole } from "@/lib/app-context";
import { DEVELOPMENT_TENANT_FALLBACK } from "@/platform/pilot-defaults";
import { permissions } from "@/platform/permissions";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import type { PermissionCode } from "@/platform/types";
import {
  buildModuleAccessProfile,
  canNavigateToPath,
  moduleDefinitionsForPath,
  type ModuleAccessProfile,
} from "@/platform/module-access-registry";

export type NavItem = {
  label: string;
  to?: string;
  icon?: LucideIcon;
  permission?: PermissionCode;
  activePaths?: readonly string[];
  /** Query the link carries, e.g. one marketplace store on the Marketplace page. */
  search?: Readonly<Record<string, string>>;
  /** Shown indented under the entry before it. */
  child?: boolean;
};

export function navItemMatchesPath(item: NavItem, path: string) {
  return item.to === path || Boolean(item.activePaths?.includes(path));
}

/**
 * Whether an entry is the current page. An entry with a query (a marketplace store) needs its
 * query to match; the plain entry for the same page steps aside while one of those is open.
 */
export function navItemIsActive(
  item: NavItem,
  path: string,
  search: Readonly<Record<string, unknown>>,
  siblings: readonly NavItem[] = [],
): boolean {
  if (item.search)
    return (
      item.to === path && Object.entries(item.search).every(([key, value]) => search[key] === value)
    );
  if (!navItemMatchesPath(item, path)) return false;
  return !siblings.some(
    (other) => other !== item && other.search && navItemIsActive(other, path, search),
  );
}

export type NavGroup = {
  group: string;
  items: NavItem[];
  permission?: PermissionCode;
};

export const navGroups: NavGroup[] = [
  {
    group: "",
    items: [
      { label: "Dashboard", to: "/", icon: LayoutDashboard, permission: permissions.dashboardView },
    ],
  },
  {
    group: "Sales",
    items: [
      { label: "POS", to: "/pos", icon: ShoppingCart, permission: permissions.posAccess },
      { label: "Orders", to: "/orders", icon: ShoppingCart, permission: permissions.ordersView },
      {
        label: "Online Orders",
        to: "/online-orders",
        icon: Wifi,
        permission: permissions.guestOrderView,
      },
      {
        label: "Marketplace",
        to: "/marketplace",
        icon: Globe2,
        permission: permissions.integrationsView,
      },
      { label: "Invoices", to: "/invoices", icon: FileText, permission: permissions.invoicesView },
      { label: "Pending", to: "/pending", icon: ReceiptText, permission: permissions.invoicesView },
      {
        label: "Receipts",
        to: "/receipts",
        icon: ReceiptText,
        permission: permissions.receiptsView,
      },
      // Guest operations share one workspace; existing tab URLs remain valid.
      {
        label: "Front of House",
        to: "/tables",
        activePaths: ["/host", "/reservations", "/waitlist", "/guest-service"],
        icon: Users,
        permission: permissions.reservationView,
      },
      {
        label: "QR Management",
        to: "/qr-management",
        icon: QrCode,
        permission: permissions.qrManage,
      },
      {
        label: "Refunds",
        to: "/refunds",
        icon: RotateCcw,
        permission: permissions.paymentsRefundRequest,
      },
      {
        label: "Delivery Management",
        to: "/delivery",
        activePaths: ["/riders"],
        icon: Bike,
        permission: permissions.deliveryDispatch,
      },
    ],
  },
  {
    group: "Kitchen",
    permission: permissions.kitchenView,
    // Kitchen work only, in the order a shift uses it. Costs live in Finance, menu import in
    // System. Stock Requests is listed here and in Procurement; each person sees it once.
    items: [
      { label: "Kitchen Display", to: "/kitchen", icon: ChefHat },
      { label: "Bar", to: "/bar", icon: Martini },
      { label: "Prep", to: "/prep", icon: ChefHat, permission: permissions.productionView },
      { label: "Production", to: "/production", icon: ChefHat },
      { label: "Recipes", to: "/recipes", icon: ChefHat, permission: permissions.productionView },
      { label: "Cookbook", to: "/cookbook", icon: BookOpen, permission: permissions.cookbookView },
      {
        label: "Stock Requests",
        to: "/requisitions",
        icon: ClipboardList,
        permission: permissions.procurementRequisitionCreate,
      },
      { label: "Analytics", to: "/kitchen-analytics", icon: ChefHat },
    ],
  },
  {
    group: "Inventory",
    permission: permissions.inventoryView,
    items: [
      { label: "Overview", to: "/inventory", icon: Boxes },
      { label: "Items", to: "/inventory-items", icon: Boxes },
      { label: "Categories", to: "/categories", icon: Tags },
      { label: "Stores", to: "/warehouses", icon: Warehouse },
      { label: "Stock Counts", to: "/stock-count", icon: ClipboardCheck },
      { label: "Store Issues", to: "/store-issues", icon: ClipboardList },
      {
        label: "Transfers",
        to: "/transfers",
        icon: PackageCheck,
        permission: permissions.inventoryAdjust,
      },
      // Wastage, breakages and corrections: one page, a tab each (shown by permission).
      { label: "Losses & Corrections", to: "/stock-losses", icon: Scale },
    ],
  },
  {
    group: "Procurement",
    permission: permissions.procurementView,
    items: [
      { label: "Overview", to: "/procurement", icon: Truck },
      { label: "Stock Requests", to: "/requisitions", icon: ClipboardList },
      { label: "Purchase Orders", to: "/purchase-orders", icon: Truck },
      {
        label: "Receiving",
        to: "/receiving",
        icon: PackageCheck,
        permission: permissions.procurementReceive,
      },
      { label: "Supplier Bills", to: "/supplier-bills", icon: ReceiptText },
      { label: "Suppliers", to: "/suppliers", icon: Building2 },
    ],
  },
  {
    group: "Customers",
    items: [
      { label: "Customer 360", to: "/customers", icon: Users, permission: permissions.crmView },
      { label: "CRM Overview", to: "/crm", icon: Users, permission: permissions.crmView },
      {
        label: "CRM Pipeline",
        to: "/crm-pipeline",
        icon: GitBranch,
        permission: permissions.crmView,
      },
      { label: "Loyalty", to: "/loyalty", icon: HandCoins, permission: permissions.loyaltyView },
      {
        label: "Complaints",
        to: "/complaints",
        icon: ClipboardList,
        permission: permissions.crmView,
      },
      {
        label: "Gift Cards",
        to: "/gift-cards",
        icon: Gift,
        permission: permissions.giftCardView,
      },
      {
        label: "Feedback",
        to: "/feedback",
        icon: MessageSquare,
        permission: permissions.feedbackView,
      },
      {
        label: "Privacy Requests",
        to: "/privacy-requests",
        icon: ShieldCheck,
        permission: permissions.crmPrivacyManage,
      },
    ],
  },
  {
    group: "Workforce",
    permission: permissions.staffView,
    items: [
      { label: "Overview", to: "/people", icon: IdCard },
      { label: "Employees", to: "/employees", icon: UserRound },
      // Your own clock-in, and the team's shifts, timecards and hours.
      { label: "Clock In/Out", to: "/attendance", icon: ClipboardCheck },
      { label: "Team Timecards", to: "/schedule", icon: CalendarDays },
      { label: "Payroll", to: "/payroll", icon: Wallet, permission: permissions.payrollManage },
      { label: "Performance", to: "/performance", icon: TrendingUp },
    ],
  },
  {
    // Each item keeps the permission of the module it belongs to.
    group: "Finance",
    permission: permissions.financeView,
    items: [
      { label: "Overview", to: "/finance", icon: Wallet },
      { label: "Statements", to: "/statements", icon: FileText },
      {
        label: "General Ledger",
        to: "/general-ledger",
        icon: Landmark,
        permission: permissions.accountingView,
      },
      {
        label: "Payments",
        to: "/payment-control",
        icon: HandCoins,
        permission: permissions.paymentsView,
      },
      { label: "Receivables", to: "/receivables", icon: BadgeDollarSign },
      { label: "Payables", to: "/payables", icon: Wallet },
      { label: "Expenses", to: "/expenses", icon: ReceiptText },
      {
        label: "Food Cost",
        to: "/cost-control",
        icon: Calculator,
        permission: permissions.inventoryCostControlView,
      },
      {
        label: "Prime Cost",
        to: "/prime-cost",
        icon: Calculator,
        permission: permissions.accountingView,
      },
      {
        label: "Period Close",
        to: "/period-close",
        icon: ClipboardCheck,
        permission: permissions.accountingView,
      },
    ],
  },
  {
    group: "Management",
    items: [
      {
        label: "Overview",
        to: "/command-centre",
        icon: Gauge,
        permission: permissions.dashboardView,
      },
      {
        label: "Enterprise",
        to: "/enterprise",
        icon: Building2,
        permission: permissions.enterpriseView,
      },
      {
        label: "Branches",
        to: "/branches",
        icon: Store,
        permission: permissions.settingsBranchManage,
      },
      {
        label: "Approvals",
        to: "/approvals",
        icon: Gauge,
        permission: permissions.procurementApprove,
      },
    ],
  },
  {
    group: "Intelligence",
    items: [
      { label: "Ask Seramet", to: "/ai", icon: Sparkles, permission: permissions.intelligenceAsk },
      { label: "Reports", to: "/reports", icon: BarChart3, permission: permissions.reportsView },
    ],
  },
  {
    group: "Marketing",
    permission: permissions.marketingView,
    items: [
      {
        label: "Campaigns",
        to: "/campaigns",
        icon: Megaphone,
        permission: permissions.marketingManage,
      },
      {
        label: "Customer groups",
        to: "/segments",
        icon: Layers,
        permission: permissions.marketingManage,
      },
    ],
  },
  {
    group: "System",
    // Restaurant-facing administration, most used first. The UI kit is reached from Settings.
    items: [
      { label: "Settings", to: "/settings", icon: Settings, permission: permissions.settingsView },
      {
        label: "Setup Centre",
        to: "/seramet-setup",
        icon: ClipboardCheck,
        permission: permissions.setupView,
      },
      {
        label: "Imports",
        to: "/menu-import",
        icon: FileSpreadsheet,
        permission: permissions.settingsOrganisationManage,
      },
      {
        label: "Printers & Devices",
        to: "/seramet-printers",
        icon: Printer,
        permission: permissions.settingsHardwareView,
      },
      {
        label: "Integrations",
        to: "/integrations",
        icon: Plug,
        permission: permissions.integrationsView,
      },
      {
        label: "System Health",
        to: "/system-health",
        icon: Activity,
        permission: permissions.auditView,
      },
    ],
  },
];

export function getVisibleNavGroups(
  role: AppRole,
  _branch?: string,
  grantedPermissions?: PermissionCode[],
  tenantId = DEVELOPMENT_TENANT_FALLBACK,
  moduleAccess?: ModuleAccessProfile,
) {
  const allowed = new Set(grantedPermissions ?? permissionsForRole(role, tenantId));
  const access =
    moduleAccess ??
    buildModuleAccessProfile({
      permissions: [...allowed],
      organizationalScopes: allowed.has(permissions.tenantScopeAllBranches)
        ? ["GROUP", "LEGAL_ENTITY", "BRAND", "REGION", "AREA", "BRANCH", "WAREHOUSE", "COMMISSARY"]
        : ["BRANCH"],
      entitlements: [],
      entitlementsEnforced: false,
    });
  const visible = navGroups.map((group) => ({
    ...group,
    items: group.items.filter((item) => {
      const registered = item.to ? moduleDefinitionsForPath(item.to).length > 0 : false;
      if (item.to && registered && !canNavigateToPath(access, item.to)) return false;
      if (!registered) {
        const permission = item.permission ?? group.permission;
        if (permission && !allowed.has(permission)) return false;
      }
      return true;
    }),
  }));
  return showEachPageOnce(visible).filter((group) => group.items.length > 0);
}

/**
 * A page listed in two sections (Stock Requests: Kitchen and Procurement) is shown once, in
 * the section holding more of the person's other pages: a head chef finds it under Kitchen,
 * a buyer under Procurement.
 */
function showEachPageOnce<G extends { items: NavItem[] }>(groups: G[]): G[] {
  const home = new Map<string, G>();
  for (const group of groups)
    for (const item of group.items) {
      if (!item.to) continue;
      const current = home.get(item.to);
      if (!current || group.items.length > current.items.length) home.set(item.to, group);
    }
  return groups.map((group) => ({
    ...group,
    items: group.items.filter((item) => !item.to || home.get(item.to) === group),
  }));
}

/**
 * Pages that became a tab or view of another page. Their old addresses still work (they
 * redirect), so shortcuts to them are allowed whenever the page they moved into is.
 */
export const movedPaths: Record<string, string> = {
  "/stock-detail": "/inventory-items",
  "/par": "/inventory-items",
  "/wastage": "/stock-losses",
  "/breakages": "/stock-losses",
  "/adjustments": "/stock-losses",
  "/supplier-performance": "/suppliers",
  // Placeholder pages that were never built; their addresses go to the nearest real page.
  "/decisions": "/approvals",
  "/tasks": "/approvals",
  "/notifications": "/approvals",
  "/audit-trail": "/enterprise",
  "/leave": "/people",
  "/recruitment": "/people",
  "/returns": "/payment-control",
  "/riders": "/delivery",
};

export function roleCanAccessPath(
  role: AppRole,
  path: string,
  branch?: string,
  grantedPermissions?: PermissionCode[],
  tenantId = DEVELOPMENT_TENANT_FALLBACK,
  moduleAccess?: ModuleAccessProfile,
) {
  const target = movedPaths[path] ?? path;
  return getVisibleNavGroups(role, branch, grantedPermissions, tenantId, moduleAccess).some(
    (group) => group.items.some((item) => item.to === target),
  );
}

export function getDefaultRoutePermissions(tenantId = DEVELOPMENT_TENANT_FALLBACK) {
  return Object.fromEntries(
    navGroups.flatMap((group) =>
      group.items
        .filter((item): item is NavItem & { to: string } => Boolean(item.to))
        .map((item) => [
          item.to,
          roleNamesWithPermission(item.permission ?? group.permission, tenantId),
        ]),
    ),
  ) as Record<string, AppRole[]>;
}

export function getRoutePermissionRoles(path: string, tenantId = DEVELOPMENT_TENANT_FALLBACK) {
  return getDefaultRoutePermissions(tenantId)[path] ?? [];
}

export function setRoutePermissionRoles(
  path: string,
  roleNames: AppRole[],
  tenantId = DEVELOPMENT_TENANT_FALLBACK,
) {
  const permission = permissionForPath(path);
  if (!permission) return;
  const repository = getConfigurationRepository();
  repository.listRoles(tenantId).forEach((role) => {
    const shouldHavePermission = roleNames.includes(role.name);
    const hasPermission = role.permissions.includes(permission);
    if (shouldHavePermission === hasPermission) return;
    repository.upsertRole(tenantId, {
      ...role,
      permissions: shouldHavePermission
        ? [...role.permissions, permission]
        : role.permissions.filter((item) => item !== permission),
    });
  });
}

function permissionForPath(path: string) {
  for (const group of navGroups) {
    const item = group.items.find((candidate) => candidate.to === path);
    if (item) return item.permission ?? group.permission;
  }
  return undefined;
}

function permissionsForRole(roleName: string, tenantId: string) {
  return getConfigurationRepository()
    .listRoles(tenantId)
    .filter(
      (role) =>
        role.name.toLowerCase() === roleName.toLowerCase() ||
        role.code.toLowerCase() === roleName.toLowerCase(),
    )
    .flatMap((role) => role.permissions);
}

function roleNamesWithPermission(permission: PermissionCode | undefined, tenantId: string) {
  if (!permission) return [];
  return getConfigurationRepository()
    .listRoles(tenantId)
    .filter((role) => role.permissions.includes(permission))
    .map((role) => role.name);
}
