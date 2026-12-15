import { useAppContext } from "@/lib/app-context";
import { Link } from "@tanstack/react-router";
import { roleCanAccessPath } from "./nav";
import { cn } from "@/lib/utils";

export function OrdersWorkspaceTabs({ active }: { active: "all" | "online" }) {
  const { role, branch, permissions, activeTenantId, moduleAccess } = useAppContext();
  const tabs = [
    { key: "all", label: "All orders", to: "/orders" },
    { key: "online", label: "Online orders", to: "/online-orders" },
  ] as const;
  return (
    <nav aria-label="Orders views" className="mb-4 flex gap-1 border-b border-border">
      {tabs
        .filter((tab) =>
          roleCanAccessPath(role, tab.to, branch, permissions, activeTenantId, moduleAccess),
        )
        .map((tab) => (
          <Link
            key={tab.key}
            to={tab.to}
            aria-current={active === tab.key ? "page" : undefined}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-[13px] font-semibold",
              active === tab.key
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {tab.label}
          </Link>
        ))}
    </nav>
  );
}
