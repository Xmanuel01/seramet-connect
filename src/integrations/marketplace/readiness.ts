import type { IntegrationConnection, ProviderDefinition } from "@/platform/types";
import type {
  ExternalResourceMapping,
  IntegrationEvent,
  IntegrationHealthRecord,
  IntegrationOutbox,
} from "@/integrations/runtime/models";

export function marketplaceReadiness(
  connection: IntegrationConnection,
  provider: ProviderDefinition | undefined,
  diagnostics: {
    mappings: ExternalResourceMapping[];
    events: IntegrationEvent[];
    health: IntegrationHealthRecord[];
    outbox: IntegrationOutbox[];
  },
) {
  const mappings = diagnostics.mappings.filter((row) => row.connectionId === connection.id);
  const simulated = Boolean(connection.metadata["localSimulation"]);
  const supports = (capability: ProviderDefinition["capabilities"][number]) =>
    Boolean(provider?.enabled && provider.capabilities.includes(capability));
  const receives = supports("RECEIVE_ORDERS");
  const accepts = supports("ACCEPT_ORDER");
  const linked = mappings.some((row) => row.resourceType === "STORE" && row.status === "MAPPED");
  const menuRequired = receives || supports("SYNC_MENU") || supports("SYNC_AVAILABILITY");
  const steps = [
    {
      label: "Connect account",
      applicable: Boolean(provider?.enabled),
      done: diagnostics.health.some(
        (row) => row.connectionId === connection.id && row.credentialValid === true,
      ),
    },
    { label: "Link store", applicable: Boolean(provider?.enabled), done: linked },
    {
      label: "Link menu",
      applicable: menuRequired,
      done:
        mappings.some(
          (row) => row.resourceType === "ITEM" && ["MAPPED", "AUTO_MATCHED"].includes(row.status),
        ) && !mappings.some((row) => ["UNMAPPED", "CONFLICT"].includes(row.status)),
    },
    {
      label: accepts ? "Verify order acceptance" : "Verify order receipt",
      applicable: receives,
      done: diagnostics.events.some(
        (row) =>
          row.connectionId === connection.id &&
          row.eventType === "ORDER_CREATED" &&
          row.status === "PROCESSED" &&
          (!accepts ||
            diagnostics.outbox.some(
              (action) =>
                action.connectionId === connection.id &&
                action.resourceId === row.externalResourceId &&
                action.eventType === "ORDER_ACCEPTED" &&
                action.status === "PROCESSED",
            )),
      ),
    },
    {
      label: "Activate",
      applicable: Boolean(provider?.enabled),
      done: connection.environment === "PRODUCTION" && connection.status === "ACTIVE",
    },
  ];
  return steps.map((step) => ({ ...step, done: !simulated && step.applicable && step.done }));
}
