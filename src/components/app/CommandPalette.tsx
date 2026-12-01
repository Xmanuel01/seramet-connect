import { useNavigate } from "@tanstack/react-router";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { roleCanAccessPath } from "@/components/app/nav";
import { useAppContext } from "@/lib/app-context";
import { kitchenDisplayAvailability } from "@/kitchen/kds-availability";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";

const goto: { label: string; to: string }[] = [
  { label: "Go to Home Dashboard", to: "/" },
  { label: "Go to Seramet POS", to: "/pos" },
  { label: "Go to Tables", to: "/tables" },
  { label: "Go to Kitchen Display", to: "/kitchen" },
  { label: "Open Imports", to: "/menu-import" },
  { label: "Go to Inventory", to: "/inventory" },
  { label: "Open Inventory Categories", to: "/categories" },
  { label: "Open Stock by Store", to: "/stock-detail" },
  { label: "Open Losses & Corrections", to: "/stock-losses" },
  { label: "Go to Orders", to: "/orders" },
  { label: "Go to Procurement", to: "/procurement" },
  { label: "Open Stock Requests", to: "/requisitions" },
  { label: "Open Purchase Orders", to: "/purchase-orders" },
  { label: "Open Receiving", to: "/receiving" },
  { label: "Open Supplier 360", to: "/suppliers" },
  { label: "Open Supplier Bills", to: "/supplier-bills" },
  { label: "Open Supplier Performance", to: "/supplier-performance" },
  { label: "Open CRM Overview", to: "/crm" },
  { label: "Open CRM Pipeline", to: "/crm-pipeline" },
  { label: "Open Loyalty", to: "/loyalty" },
  { label: "Open Complaints", to: "/complaints" },
  { label: "Go to People", to: "/people" },
  { label: "Open Employee 360", to: "/employees" },
  { label: "Clock in or out", to: "/attendance" },
  { label: "Open Team Timecards", to: "/schedule" },
  { label: "Open Payroll", to: "/payroll" },
  { label: "Go to Finance", to: "/finance" },
  { label: "Open Statements", to: "/statements" },
  { label: "Open General Ledger", to: "/general-ledger" },
  { label: "Go to Payments", to: "/payment-control" },
  { label: "Open Receivables", to: "/receivables" },
  { label: "Open Payables", to: "/payables" },
  { label: "Open Expenses", to: "/expenses" },
  { label: "Open Period Close", to: "/period-close" },
  { label: "Open Prime Cost", to: "/prime-cost" },
  { label: "Go to Management overview", to: "/command-centre" },
  { label: "Open Branches", to: "/branches" },
  { label: "Go to Approvals", to: "/approvals" },
  { label: "Ask Seramet AI", to: "/ai" },
  { label: "Go to Reports", to: "/reports" },
  { label: "Open Printers & Devices", to: "/seramet-printers" },
  { label: "Open Setup Centre", to: "/seramet-setup" },
  { label: "Go to Settings", to: "/settings" },
  { label: "Open UI Kit", to: "/design-system" },
];

export function CommandPalette({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const navigate = useNavigate();
  const {
    activeTenantId,
    role,
    branch,
    branchId,
    isAllBranches,
    platformState,
    permissions,
    matchesBranch,
    moduleAccess,
  } = useAppContext();
  const showKitchenDisplay =
    kitchenDisplayAvailability(platformState.branches, activeTenantId, branchId, isAllBranches) ===
    "ENABLED";
  const { state } = useTransactionEngine();
  const availableGoto = goto.filter(
    (item) =>
      (item.to !== "/kitchen" || showKitchenDisplay) &&
      roleCanAccessPath(role, item.to, branch, permissions, activeTenantId, moduleAccess),
  );
  const recentOrders = state.orders
    .filter((order) => matchesBranch(order.branchId ?? order.branch))
    .slice(0, 2);
  const recentReceipts = state.receipts
    .filter((receipt) => matchesBranch(receipt.branchId ?? receipt.branch))
    .slice(0, 2);
  const recentInvoices = state.bills
    .filter((invoice) => matchesBranch(invoice.branchId ?? invoice.branch))
    .slice(0, 2);
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput placeholder="Search orders, receipts, customers, items... or type a command" />
      <CommandList>
        <CommandEmpty>No results found.</CommandEmpty>
        <CommandGroup heading={`Recent records - ${branch}`}>
          {recentOrders.map((order) => (
            <CommandItem key={order.id} onSelect={() => navigate({ to: "/orders" })}>
              Order {order.id} - {order.customer} - {order.branch}
            </CommandItem>
          ))}
          {recentReceipts.map((receipt) => (
            <CommandItem key={receipt.id} onSelect={() => navigate({ to: "/receipts" })}>
              Receipt {receipt.id} -{" "}
              {receipt.paymentBreakdown.map((item) => item.method.replaceAll("_", " ")).join(" + ")}{" "}
              - {receipt.branch}
            </CommandItem>
          ))}
          {recentInvoices.map((invoice) => (
            <CommandItem key={invoice.id} onSelect={() => navigate({ to: "/invoices" })}>
              Invoice {invoice.id} - {invoice.customer}
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandSeparator />
        <CommandGroup heading="Navigate">
          {availableGoto.map((g) => (
            <CommandItem
              key={g.to + g.label}
              onSelect={() => {
                onOpenChange(false);
                navigate({ to: g.to });
              }}
            >
              {g.label}
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
