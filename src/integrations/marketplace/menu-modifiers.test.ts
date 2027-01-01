import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serializeUberMenu } from "@/integrations/delivery/uber-eats/adapter";
import { buildMarketplaceMenu } from "@/integrations/marketplace/marketplace-service";
import { createMenuCatalogReader } from "@/integrations/marketplace/menu-catalog-reader";
import type { ExternalResourceMapping } from "@/integrations/runtime/models";
import type { MenuModifierGroup } from "@/lib/menu-modifier-groups";
import { parseMenuModifierGroups } from "@/lib/menu-modifier-groups";
import type { Product } from "@/lib/menu-product";
import { createEmptyTransactionState } from "@/lib/transaction-engine";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import type { IntegrationConnection } from "@/platform/types";
import type { D1Database } from "@/server/database/d1";

const repository = () => new ConfigurationRepository(createDefaultDemoPlatformState());
beforeEach(() => setConfigurationRepositoryForTests(repository()));
afterEach(() => setConfigurationRepositoryForTests(undefined));

const sides: MenuModifierGroup = {
  id: "group-sides",
  name: "Choose a side",
  required: true,
  minimum: 1,
  maximum: 1,
  options: [
    { id: "opt-chips", name: "Chips", priceMinor: 0, available: true },
    { id: "opt-rice", name: "Coconut rice", priceMinor: 15_000, available: false },
  ],
};

const catalog: Product[] = [
  {
    id: "pilau",
    name: "Beef pilau",
    category: "Mains",
    price: 950,
    currency: "KES",
    prep: 15,
    modifierGroups: [sides],
  },
  {
    id: "biryani",
    name: "Chicken biryani",
    category: "Mains",
    price: 1100,
    prep: 15,
    currency: "KES",
    modifierGroups: [sides],
  },
  { id: "soda", name: "Soda", category: "Drinks", price: 150, prep: 1, currency: "KES" },
];

describe("modifier groups on an app's menu", () => {
  it("come from the catalogue, shared once across the items that use them", async () => {
    const menu = await build(catalog);
    expect(menu.items.map((item) => [item.internalId, item.modifierGroupIds])).toEqual([
      ["pilau", ["group-sides"]],
      ["biryani", ["group-sides"]],
      ["soda", []],
    ]);
    expect(menu.modifierGroups).toEqual([
      {
        internalId: "group-sides",
        name: "Choose a side",
        minSelections: 1,
        maxSelections: 1,
        modifiers: [
          { internalId: "opt-chips", name: "Chips", price: 0, available: true, metadata: {} },
          {
            internalId: "opt-rice",
            name: "Coconut rice",
            price: 150,
            available: false,
            metadata: {},
          },
        ],
        metadata: { required: true },
      },
    ]);
  });

  it("keep the app's own ids once groups and options are mapped", async () => {
    const menu = await build(catalog, [
      mapping("MODIFIER_GROUP", "group-sides", "uber-group-9"),
      mapping("MODIFIER", "opt-rice", "uber-opt-4"),
    ]);
    const uber = serializeUberMenu(menu);
    expect(uber.modifier_groups).toEqual([
      {
        id: "uber-group-9",
        title: { translations: { en_ke: "Choose a side" } },
        quantity_info: { quantity: { min_permitted: 1, max_permitted: 1 } },
        modifier_options: [
          { id: "opt-chips", type: "ITEM" },
          { id: "uber-opt-4", type: "ITEM" },
        ],
      },
    ]);
    expect(uber.items.find((item) => item.id === "uber-opt-4")).toMatchObject({
      price_info: { price: 15_000 },
      suspension_info: { suspension: { suspend_until: 4_102_444_799 } },
    });
    expect(uber.items.find((item) => item.external_data === "pilau")).toMatchObject({
      modifier_group_ids: { ids: ["uber-group-9"] },
    });
  });

  it("are refused when one group id is set up differently on two items", async () => {
    const changed = { ...sides, maximum: 2 };
    await expect(
      build([catalog[0]!, { ...catalog[1]!, modifierGroups: [changed] }]),
    ).rejects.toThrow(/Choose a side.*set up differently/);
  });

  it("are refused when one option is priced differently on two items", async () => {
    const repriced = {
      ...sides,
      options: [{ ...sides.options[0]!, priceMinor: 5_000 }, sides.options[1]!],
    };
    await expect(
      build([catalog[0]!, { ...catalog[1]!, modifierGroups: [repriced] }]),
    ).rejects.toThrow(/Chips.*set up differently/);
  });

  it("are refused when an option reuses a menu item's id", async () => {
    const clash = { ...sides, options: [{ ...sides.options[0]!, id: "soda" }] };
    await expect(build([{ ...catalog[0]!, modifierGroups: [clash] }, catalog[2]!])).rejects.toThrow(
      /uses the id of a menu item/,
    );
  });

  it("read from a catalogue payload the same way the guest menu does", () => {
    expect(
      parseMenuModifierGroups({
        modifierGroups: [
          {
            id: "g",
            name: "Extras",
            minimum: 0,
            options: [{ id: "o", name: "Cheese", priceMinor: 5000 }, { name: "No id" }],
          },
          { name: "Group without id" },
        ],
      }),
    ).toEqual([
      {
        id: "g",
        name: "Extras",
        required: false,
        minimum: 0,
        maximum: 1,
        options: [{ id: "o", name: "Cheese", priceMinor: 5000, available: true }],
      },
    ]);
    expect(parseMenuModifierGroups(undefined)).toEqual([]);
  });
});

describe("the catalogue the app menu is built from", () => {
  it("carries each item's configured modifier groups and its currency", async () => {
    let query = "";
    const row = (id: string, payload: string | null) => ({
      id,
      code: id.toUpperCase(),
      sku: null,
      name: id,
      category_code: "MAINS",
      selling_price_minor: 95_000,
      currency: "KES",
      payload_json: payload,
      station_code: "MAIN",
      branch_price_minor: null,
      available: 1,
    });
    const database = {
      prepare: (sql: string) => {
        query = sql;
        return {
          bind: () => ({
            all: async () => ({
              results: [
                row("pilau", JSON.stringify({ modifierGroups: [{ ...sides }] })),
                row("soda", null),
                row("broken", "{not json"),
              ],
            }),
          }),
        };
      },
    } as unknown as D1Database;
    const products = await createMenuCatalogReader(database)(DEMO_TENANT_ID, "branch-1");
    expect(query).toContain("m.payload_json");
    expect(
      products.map((product) => [product.id, product.currency, product.modifierGroups]),
    ).toEqual([
      ["pilau", "KES", [sides]],
      ["soda", "KES", undefined],
      ["broken", "KES", undefined],
    ]);
  });
});

function mapping(
  resourceType: ExternalResourceMapping["resourceType"],
  internalId: string,
  externalId: string,
): ExternalResourceMapping {
  return {
    id: `mapping-${internalId}`,
    tenantId: DEMO_TENANT_ID,
    connectionId: "connection-demo-uber",
    resourceType,
    internalId,
    externalId,
    status: "ACTIVE",
    metadata: {},
  } as unknown as ExternalResourceMapping;
}

function build(products: Product[], mappings: ExternalResourceMapping[] = []) {
  const config = repository();
  const connection = {
    id: "connection-demo-uber",
    tenantId: DEMO_TENANT_ID,
    branchId: DEMO_WESTLANDS_BRANCH_ID,
    providerId: "provider-delivery-uber-eats",
    environment: "SANDBOX",
    status: "ACTIVE",
    displayName: "Uber Eats",
    configuration: {},
    metadata: {},
    consecutiveFailures: 0,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  } as IntegrationConnection;
  return buildMarketplaceMenu({
    tenant: config.getTenant(DEMO_TENANT_ID),
    branch: config.getBranch(DEMO_TENANT_ID, DEMO_WESTLANDS_BRANCH_ID),
    connection,
    state: createEmptyTransactionState(DEMO_TENANT_ID),
    mappings,
    externalStoreId: "store-1",
    catalog: products,
  });
}
