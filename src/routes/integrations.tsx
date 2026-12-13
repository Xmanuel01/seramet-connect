import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { RefreshCw, Settings2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell } from "@/components/app/AppShell";
import { Btn, Panel, PanelHead, Segmented } from "@/components/app/ui";
import { MarketplaceConnections } from "@/components/app/MarketplaceConnections";
import { IntegrationOperations } from "@/components/integrations/IntegrationOperations";
import { getProviderRegistry } from "@/integrations/provider-registry";
import type {
  ExternalResourceMapping,
  IntegrationEvent,
  IntegrationHealthRecord,
  IntegrationOutbox,
} from "@/integrations/runtime/models";
import { getSerametAccessToken } from "@/lib/access-token";
import { useAppContext } from "@/lib/app-context";
import { permissions } from "@/platform/permissions";

type IntegrationSection = "Delivery apps" | "Payments";

export const Route = createFileRoute("/integrations")({
  validateSearch: (search: Record<string, unknown>): { section?: "delivery" | "payments" } =>
    search.section === "delivery" || search.section === "payments"
      ? { section: search.section }
      : {},
  head: () => ({
    meta: [
      { title: "Integrations - Seramet" },
      { name: "description", content: "Connect and manage services used by your restaurant." },
    ],
  }),
  component: Integrations,
});

function Integrations() {
  const { activeTenantId, branchId, branchRecords, platformState, currentUser } = useAppContext();
  const { section: requestedSection } = Route.useSearch();
  const navigate = useNavigate();
  const section: IntegrationSection =
    requestedSection === "delivery" ? "Delivery apps" : "Payments";
  const registeredAdapters = getProviderRegistry().list();
  const registeredById = new Map(
    registeredAdapters.map((adapter) => [adapter.definition.id, adapter.definition]),
  );
  const providers = platformState.providers
    .filter(
      (provider) =>
        provider.id === "provider-daraja" && provider.enabled && registeredById.has(provider.id),
    )
    .map((provider) => registeredById.get(provider.id) ?? provider);
  const connections = platformState.connections.filter(
    (connection) =>
      connection.tenantId === activeTenantId && connection.providerId === "provider-daraja",
  );

  return (
    <AppShell
      title="Integrations"
      subtitle="Connect and manage the services your restaurant uses"
      actions={
        <Link
          to="/seramet-setup"
          search={{ section: section === "Delivery apps" ? "DELIVERY_INTEGRATIONS" : "PAYMENTS" }}
          className="inline-flex h-9 items-center justify-center gap-1.5 rounded-md border border-border bg-card px-3 text-[13px] font-semibold hover:bg-secondary"
        >
          <Settings2 className="h-4 w-4" /> Connect an app
        </Link>
      }
    >
      <div className="mb-4">
        <Segmented
          options={["Payments", "Delivery apps"]}
          value={section}
          onChange={(value) =>
            void navigate({
              to: "/integrations",
              search: { section: value === "Delivery apps" ? "delivery" : "payments" },
            })
          }
        />
      </div>
      {section === "Delivery apps" ? (
        <DeliveryConnections key={`${activeTenantId}:${branchId}:${currentUser.id}`} />
      ) : (
        <IntegrationOperations
          connections={connections}
          providers={providers}
          branches={branchRecords}
          userId={currentUser.id}
          tenantId={activeTenantId}
        />
      )}
    </AppShell>
  );
}

type Diagnostics = {
  events: IntegrationEvent[];
  mappings: ExternalResourceMapping[];
  outbox: IntegrationOutbox[];
  health: IntegrationHealthRecord[];
};

const emptyDiagnostics: Diagnostics = { events: [], mappings: [], outbox: [], health: [] };

function DeliveryConnections() {
  const { activeTenantId, branchId, platformState, currentUser, timeZone, hasPermission } =
    useAppContext();
  const navigate = useNavigate();
  const canManage = hasPermission(permissions.settingsIntegrationManage);
  const providers = platformState.providers.filter((provider) => provider.category === "DELIVERY");
  const connections = platformState.connections.filter(
    (connection) =>
      connection.tenantId === activeTenantId &&
      (!connection.branchId || connection.branchId === branchId) &&
      providers.some((provider) => provider.id === connection.providerId),
  );
  const accessToken = getSerametAccessToken();
  const headers = useMemo(
    () => ({
      "content-type": "application/json",
      "x-seramet-tenant-id": activeTenantId,
      "x-seramet-user-id": currentUser.id,
      "x-seramet-branch-id": branchId,
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    }),
    [activeTenantId, branchId, currentUser.id, accessToken],
  );
  const [diagnostics, setDiagnostics] = useState<Diagnostics>(emptyDiagnostics);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState("");
  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const response = await fetch("/api/seramet/integrations/diagnostics", {
          headers,
          signal,
        });
        const payload = (await response.json()) as Diagnostics & { ok?: boolean };
        if (!response.ok || payload.ok === false) throw new Error("Connection check failed");
        if (signal?.aborted) return;
        setDiagnostics({
          events: (payload.events ?? []).filter(
            (row) => !row.branchId || row.branchId === branchId,
          ),
          mappings: (payload.mappings ?? []).filter(
            (row) => !row.branchId || row.branchId === branchId,
          ),
          outbox: (payload.outbox ?? []).filter(
            (row) => !row.branchId || row.branchId === branchId,
          ),
          health: (payload.health ?? []).filter(
            (row) => !row.branchId || row.branchId === branchId,
          ),
        });
        setNotice("");
      } catch {
        if (!signal?.aborted) {
          setDiagnostics(emptyDiagnostics);
          setNotice("We could not check the latest connection status. Try refreshing.");
        }
      }
    },
    [branchId, headers],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function check(id: string) {
    if (!canManage || working || !connections.some((connection) => connection.id === id)) return;
    setWorking(true);
    try {
      const response = await fetch(
        `/api/seramet/integrations/connections/${encodeURIComponent(id)}/test`,
        { method: "POST", headers, body: "{}" },
      );
      const payload = (await response.json()) as { ok?: boolean };
      if (!response.ok || payload.ok === false) throw new Error("Connection check failed");
      await load();
    } catch {
      setNotice("Connection check could not be completed. Try again or review the app setup.");
    } finally {
      setWorking(false);
    }
  }

  return (
    <Panel>
      <PanelHead
        title="Delivery apps"
        sub="Linked stores in your selected branch"
        right={
          <Btn onClick={() => void load()} disabled={working}>
            <RefreshCw className="h-4 w-4" /> Refresh
          </Btn>
        }
      />
      <div className="p-4">
        {notice && <p className="mb-3 text-sm text-muted-foreground">{notice}</p>}
        <MarketplaceConnections
          timeZone={timeZone}
          connections={connections}
          providers={providers}
          diagnostics={diagnostics}
          working={working}
          canManage={canManage}
          onCheck={(id) => void check(id)}
          onMenu={(id) =>
            void navigate({ to: "/marketplace", search: { store: id, view: "menu" } })
          }
        />
      </div>
    </Panel>
  );
}
