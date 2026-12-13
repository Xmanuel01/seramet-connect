import type { IntegrationConnection, ProviderDefinition } from "@/platform/types";
import { parseMarketplaceConnectionConfig } from "./types";

export function availabilityTargets(input: {
  connections: IntegrationConnection[];
  providers: ProviderDefinition[];
  tenantId: string;
  branchId: string;
  selectedConnectionId: string;
  allMarketplaces: boolean;
  resourceType: "ITEM" | "MODIFIER";
}) {
  return input.connections.filter((connection) => {
    const provider = input.providers.find((candidate) => candidate.id === connection.providerId);
    return (
      connection.tenantId === input.tenantId &&
      connection.branchId === input.branchId &&
      (input.allMarketplaces || connection.id === input.selectedConnectionId) &&
      !["DISABLED", "UNCONFIGURED", "CREDENTIALS_REQUIRED"].includes(connection.status) &&
      parseMarketplaceConnectionConfig(connection.configuration).availabilitySyncEnabled &&
      provider?.enabled &&
      provider.capabilities.includes("SYNC_AVAILABILITY") &&
      (input.resourceType !== "MODIFIER" || provider.capabilities.includes("SYNC_MODIFIERS"))
    );
  });
}
