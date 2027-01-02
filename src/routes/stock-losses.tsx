import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { AppShell } from "@/components/app/AppShell";
import { ViewChips } from "@/components/app/page-parts";
import { useQuietRefresh } from "@/hooks/use-quiet-refresh";
import { useTransactionEngine } from "@/hooks/use-transaction-engine";
import { BreakagesPanel } from "@/inventory/losses/BreakagesPanel";
import { CorrectionsPanel } from "@/inventory/losses/CorrectionsPanel";
import { WastagePanel } from "@/inventory/losses/WastagePanel";
import { useInventoryOperations } from "@/inventory/use-inventory-operations";
import { useAppContext } from "@/lib/app-context";
import { permissions } from "@/platform/permissions";

const tabs = [
  { key: "wastage", label: "Wastage" },
  { key: "breakages", label: "Breakages" },
  { key: "corrections", label: "Corrections" },
] as const;
type Tab = (typeof tabs)[number]["key"];

export const Route = createFileRoute("/stock-losses")({
  validateSearch: (search: Record<string, unknown>): { tab?: Tab; item?: string } => ({
    tab: tabs.find((tab) => tab.key === search.tab)?.key,
    ...(typeof search.item === "string" && search.item ? { item: search.item } : {}),
  }),
  head: () => ({ meta: [{ title: "Losses - Seramet" }] }),
  component: StockLosses,
});

/**
 * Everything that takes stock out or corrects it, recorded the same way: someone records it and
 * a manager approves it before stock changes. Each kind shows only to people allowed to use it.
 */
function StockLosses() {
  const { hasPermission } = useAppContext();
  const navigate = useNavigate({ from: "/stock-losses" });
  const { tab, item = "" } = Route.useSearch();
  const { persistenceMode } = useTransactionEngine({ records: "open" });
  const authoritative = persistenceMode === "authoritative";
  const operations = useInventoryOperations(authoritative);
  useQuietRefresh(operations.refresh, authoritative);
  const allowed = tabs.filter(({ key }) =>
    hasPermission(key === "corrections" ? permissions.inventoryAdjust : permissions.wasteRecord),
  );
  const active = (allowed.find(({ key }) => key === tab) ?? allowed[0])?.key;

  return (
    <AppShell title="Losses">
      {active ? (
        <div className="grid gap-3">
          <ViewChips
            label="Kind"
            views={allowed}
            value={active}
            onChange={(next) => void navigate({ search: { tab: next }, replace: true })}
          />
          {active === "wastage" && <WastagePanel operations={operations} />}
          {active === "breakages" && <BreakagesPanel operations={operations} />}
          {active === "corrections" && (
            <CorrectionsPanel
              operations={operations}
              startItemId={item}
              onStarted={() => void navigate({ search: { tab: "corrections" }, replace: true })}
            />
          )}
        </div>
      ) : (
        <p className="text-[13px] text-muted-foreground">
          Ask the owner to give your role access to stock losses.
        </p>
      )}
    </AppShell>
  );
}
