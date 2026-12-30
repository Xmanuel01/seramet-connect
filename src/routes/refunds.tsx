import { createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/components/app/AppShell";
import { RefundsWorkspace } from "@/components/app/RefundsWorkspace";
import { useAppContext } from "@/lib/app-context";
import { canAccessPath } from "@/platform/module-access-registry";

export const Route = createFileRoute("/refunds")({
  head: () => ({ meta: [{ title: "Refunds - Seramet" }] }),
  component: RefundsPage,
});

function RefundsPage() {
  const { moduleAccess, activeTenantId, branchId, currentUser, isAllBranches } = useAppContext();
  return (
    <AppShell title="Refunds">
      {canAccessPath(moduleAccess, "/refunds") ? (
        <RefundsWorkspace
          key={`${activeTenantId}:${branchId}:${currentUser.id}:${isAllBranches}`}
        />
      ) : (
        <p role="alert" className="p-4 text-sm text-muted-foreground">
          Your role can't open refunds. Ask the account owner for access.
        </p>
      )}
    </AppShell>
  );
}
