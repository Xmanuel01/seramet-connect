import type { Product } from "@/lib/menu-product";
import type { ExternalResourceMapping } from "@/integrations/runtime/models";
import { stableHash } from "@/integrations/runtime/idempotency-service";
import {
  parseMarketplaceConnectionConfig,
  type ChannelAvailabilityOverride,
  type MarketplaceMenuItem,
  type MarketplaceSyncPreview,
  type NormalizedMarketplaceMenu,
  type PriceList,
} from "@/integrations/marketplace/types";
import type { StoreFacts } from "@/integrations/marketplace/store-facts";
import { vatRuleFor, type VatRule } from "@/lib/vat-rules";
import { TransactionEngine, type TransactionState } from "@/lib/transaction-engine";
import { usesOnlinePrice } from "@/lib/online-order-channels";
import { majorFromMinor } from "@/payments/money";
import type {
  Branch,
  IntegrationConnection,
  OrderChannelDefinition,
  Tenant,
} from "@/platform/types";

export type MarketplaceMenuBuildInput = {
  tenant: Tenant;
  branch: Branch;
  connection: IntegrationConnection;
  state: TransactionState;
  mappings: ExternalResourceMapping[];
  externalStoreId: string;
  catalog: Product[];
  /** The order channel this connection feeds; its "Online price" setting picks the menu price. */
  channel?: Pick<OrderChannelDefinition, "metadata">;
  /** The branch's opening hours and active VAT rules. */
  facts?: StoreFacts;
};

function menuVat(taxRuleId: string | undefined, rules: VatRule[]) {
  const rule = vatRuleFor(taxRuleId, rules);
  return rule
    ? { vat: { percent: rule.rate_bps / 100, included: rule.calculation_mode === "INCLUSIVE" } }
    : {};
}

/**
 * The price an app's menu carries for an item: the item's online price where the restaurant
 * chose online pricing and set one, otherwise the branch (store) price.
 */
export function marketplaceMenuPriceSource(
  connection: Pick<IntegrationConnection, "configuration">,
  channel: Pick<OrderChannelDefinition, "metadata"> | undefined,
) {
  return (
    parseMarketplaceConnectionConfig(connection.configuration).menuPriceSource ??
    (usesOnlinePrice(channel) ? "ONLINE" : "STORE")
  );
}

function menuPrice(product: Product, branch: string, source: "ONLINE" | "STORE", currency: string) {
  const online = product.onlinePriceMinor;
  if (
    source === "ONLINE" &&
    typeof online === "number" &&
    Number.isSafeInteger(online) &&
    online >= 0
  )
    return majorFromMinor(online, product.currency ?? currency);
  return product.branchPrices?.[branch] ?? product.price;
}

export async function buildMarketplaceMenu(
  input: MarketplaceMenuBuildInput,
): Promise<NormalizedMarketplaceMenu> {
  const priceList = parsePriceList(input.connection.configuration["priceList"], input.tenant.id);
  const overrides = parseAvailabilityOverrides(
    input.connection.configuration["availabilityOverrides"],
  );
  if (input.catalog.length === 0) {
    throw new Error("The authoritative menu catalog is empty; marketplace sync was not prepared");
  }
  const priceSource = marketplaceMenuPriceSource(input.connection, input.channel);
  const categories = Array.from(new Set(input.catalog.map((product) => product.category)));
  const items: MarketplaceMenuItem[] = input.catalog.map((product) => {
    const mapping = findMapping(input.mappings, "ITEM", product.id);
    const availability = TransactionEngine.getProductAvailability(
      input.state,
      input.branch.name,
      product.id,
    );
    const override = overrides.find(
      (candidate) =>
        candidate.connectionId === input.connection.id &&
        candidate.branchId === input.branch.id &&
        candidate.internalItemId === product.id,
    );
    const configuredPrice = priceList?.items.find(
      (candidate) => candidate.internalItemId === product.id && candidate.active,
    )?.price;
    const persistedOverride = mapping?.metadata["availabilityOverride"] as
      { available?: boolean } | undefined;
    const available =
      persistedOverride?.available ??
      override?.available ??
      (product.branchAvailability?.[input.branch.name] !== false &&
        !product.out &&
        availability.available);
    return {
      internalId: product.id,
      ...(mapping?.externalId ? { externalId: mapping.externalId } : {}),
      ...(product.sku || product.itemCode ? { sku: product.sku ?? product.itemCode } : {}),
      name: product.name,
      price:
        (mapping?.metadata["priceOverride"] as { price?: number } | undefined)?.price ??
        configuredPrice ??
        menuPrice(product, input.branch.name, priceSource, input.tenant.defaultCurrency),
      ...menuVat(product.taxRuleId, input.facts?.taxRules ?? []),
      available,
      ...(override?.quantityAvailable !== undefined
        ? { quantityAvailable: override.quantityAvailable }
        : availability.portions !== undefined
          ? { quantityAvailable: Math.max(0, Math.floor(availability.portions)) }
          : {}),
      categoryIds: [categoryId(product.category)],
      modifierGroupIds: (product.modifierGroups ?? []).map((group) => group.id),
      // Sourcing approval is not permission to publish photographs to marketplaces.
      ...(product.imageUrl && !product.imageCredit?.representative
        ? { imageUrl: product.imageUrl }
        : {}),
      metadata: {
        productionStation: product.productionStation ?? "NONE",
        prepMinutes: product.prep,
      },
    };
  });
  return {
    storeId: input.externalStoreId,
    currency: priceList?.currency ?? input.tenant.defaultCurrency,
    locale: input.tenant.locale,
    menus: [
      {
        internalId: `menu-${input.branch.id}`,
        name: `${input.branch.name} Menu`,
        categoryIds: categories.map(categoryId),
        ...(input.facts?.hours.length ? { serviceAvailability: input.facts.hours } : {}),
      },
    ],
    categories: categories.map((name) => {
      const internalId = categoryId(name);
      const mapping = findMapping(input.mappings, "CATEGORY", internalId);
      return {
        internalId,
        ...(mapping?.externalId ? { externalId: mapping.externalId } : {}),
        name,
        itemIds: input.catalog
          .filter((product) => product.category === name)
          .map((product) => product.id),
        metadata: {},
      };
    }),
    items,
    ...menuVat(undefined, input.facts?.taxRules ?? []),
    modifierGroups: marketplaceModifierGroups(input),
    metadata: {
      tenantId: input.tenant.id,
      branchId: input.branch.id,
      connectionId: input.connection.id,
      sourceOfTruth: parseMarketplaceConnectionConfig(input.connection.configuration).menuSyncMode,
      priceSource,
    },
  };
}

export async function previewMarketplaceMenuSync(
  connection: IntegrationConnection,
  menu: NormalizedMarketplaceMenu,
  mappings: ExternalResourceMapping[],
): Promise<MarketplaceSyncPreview> {
  const operations: MarketplaceSyncPreview["operations"] = [];
  for (const item of menu.items) {
    const mapping = findMapping(mappings, "ITEM", item.internalId);
    const next = snapshot(item);
    const internalHash = await stableHash(next);
    const previous = objectValue(mapping?.metadata["lastSyncedSnapshot"]);
    const changedExternally = Boolean(
      mapping?.lastExternalHash &&
      mapping.lastSyncedHash &&
      mapping.lastExternalHash !== mapping.lastSyncedHash,
    );
    const changedInternally = Boolean(
      mapping?.lastSyncedHash && internalHash !== mapping.lastSyncedHash,
    );
    let operation: MarketplaceSyncPreview["operations"][number]["operation"];
    if (!mapping) operation = "CREATE";
    else if (changedExternally && changedInternally) operation = "CONFLICT";
    else if (!Object.keys(previous).length) operation = "UPDATE";
    else if (Number(previous["price"]) !== item.price) operation = "UPDATE_PRICE";
    else if (Boolean(previous["available"]) !== item.available) operation = "UPDATE_AVAILABILITY";
    else if (mapping.lastInternalHash && mapping.lastInternalHash === internalHash)
      operation = "UNCHANGED";
    else operation = "UPDATE";
    operations.push({
      internalId: item.internalId,
      ...(mapping?.externalId ? { externalId: mapping.externalId } : {}),
      name: item.name,
      operation,
      ...(Object.keys(previous).length ? { previous } : {}),
      next,
    });
  }
  const currentIds = new Set(menu.items.map((item) => item.internalId));
  mappings
    .filter(
      (mapping) =>
        mapping.resourceType === "ITEM" &&
        mapping.status !== "DISABLED" &&
        !currentIds.has(mapping.internalId),
    )
    .forEach((mapping) =>
      operations.push({
        internalId: mapping.internalId,
        externalId: mapping.externalId,
        name: String(mapping.metadata["displayName"] ?? mapping.internalId),
        operation: "REMOVE",
        previous: objectValue(mapping.metadata["lastSyncedSnapshot"]),
      }),
    );
  const count = (operation: MarketplaceSyncPreview["operations"][number]["operation"]) =>
    operations.filter((candidate) => candidate.operation === operation).length;
  return {
    connectionId: connection.id,
    providerId: connection.providerId,
    menuHash: await stableHash(menu),
    generatedAt: new Date().toISOString(),
    counts: {
      unchanged: count("UNCHANGED"),
      priceChanges: count("UPDATE_PRICE"),
      availabilityChanges: count("UPDATE_AVAILABILITY"),
      newItems: count("CREATE"),
      unmapped: operations.filter(
        (operation) => operation.operation !== "REMOVE" && !operation.externalId,
      ).length,
      removed: count("REMOVE"),
      conflicts: count("CONFLICT"),
    },
    operations,
    destructive: count("REMOVE") > 0,
  };
}

export async function itemSyncHash(item: MarketplaceMenuItem) {
  return stableHash(snapshot(item));
}

export function snapshot(item: MarketplaceMenuItem) {
  return {
    internalId: item.internalId,
    sku: item.sku ?? null,
    name: item.name,
    description: item.description ?? null,
    price: item.price,
    available: item.available,
    quantityAvailable: item.quantityAvailable ?? null,
    categoryIds: [...item.categoryIds].sort(),
    modifierGroupIds: [...item.modifierGroupIds].sort(),
    imageUrl: item.imageUrl ?? null,
    vat: item.vat ?? null,
  };
}

/**
 * Dishes on the provider whose availability or price differs from what it last confirmed.
 * Dishes still waiting for their first menu publish are left out: the publish carries both.
 */
export function unconfirmedDishes(
  menu: NormalizedMarketplaceMenu,
  mappings: ExternalResourceMapping[],
) {
  const rows = menu.items.flatMap((item) => {
    const mapping = mappings.find(
      (row) =>
        row.resourceType === "ITEM" &&
        row.internalId === item.internalId &&
        ["MAPPED", "AUTO_MATCHED"].includes(row.status),
    );
    if (!mapping) return [];
    const { metadata } = mapping;
    const published = metadata["lastSyncedSnapshot"] as
      { price?: number; quantityAvailable?: number | null } | undefined;
    if (!published && metadata["pendingSnapshot"]) return [];
    const confirmed = metadata["lastAvailabilitySync"] as
      { available?: boolean; quantityAvailable?: number } | undefined;
    const price = metadata["priceOverride"] as { version: string; price: number } | undefined;
    return [
      {
        item,
        mapping,
        available: confirmed?.available,
        quantity: confirmed?.quantityAvailable ?? published?.quantityAvailable ?? undefined,
        price:
          price && metadata["confirmedPriceVersion"] === price.version
            ? price.price
            : published?.price,
      },
    ];
  });
  return {
    availability: rows.filter(
      (row) =>
        row.available !== row.item.available ||
        (row.item.quantityAvailable !== undefined && row.quantity !== row.item.quantityAvailable),
    ),
    price: rows.filter((row) => row.price !== row.item.price),
  };
}

/** One dish the app does not have as Seramet has it now. */
export type StoreMenuChange = {
  internalId: string;
  name: string;
  /** Only PRICE and STOCK can go out dish by dish; the others need the whole menu sent. */
  kind: "NEW" | "OFF" | "DETAILS" | "PRICE" | "STOCK";
};

/**
 * What still has to be sent to the app, one line a dish. `sent` is the last whole menu that was
 * queued and did not fail: what it carries, or what is already on its way, is not a change.
 */
export function storeMenuChanges(
  menu: NormalizedMarketplaceMenu,
  mappings: ExternalResourceMapping[],
  sent?: Pick<NormalizedMarketplaceMenu, "items" | "modifierGroups">,
): StoreMenuChange[] {
  const unconfirmed = unconfirmedDishes(menu, mappings);
  const prices = new Set(unconfirmed.price.map(({ item }) => item.internalId));
  const stock = new Set(unconfirmed.availability.map(({ item }) => item.internalId));
  // Price and stock also travel on their own, so they are compared on their own.
  const details = (row: Record<string, unknown>) =>
    JSON.stringify({ ...row, price: 0, available: true, quantityAvailable: null });
  const choices = (group: MarketplaceModifierGroup) =>
    JSON.stringify([
      group.name,
      group.minSelections,
      group.maxSelections,
      group.modifiers.map((option) => [
        option.internalId,
        option.name,
        option.price,
        option.available,
      ]),
    ]);
  const sentChoices = new Map(
    sent?.modifierGroups.map((group) => [group.internalId, choices(group)]),
  );
  const changedGroups = new Set(
    menu.modifierGroups
      .filter((group) => sent && sentChoices.get(group.internalId) !== choices(group))
      .map((group) => group.internalId),
  );
  const changes = menu.items.flatMap((item): StoreMenuChange[] => {
    const change = (kind: StoreMenuChange["kind"]) => [
      { internalId: item.internalId, name: item.name, kind },
    ];
    const mapping = findMapping(mappings, "ITEM", item.internalId);
    const last = sent?.items.find((row) => row.internalId === item.internalId);
    const before = last ? snapshot(last) : objectValue(mapping?.metadata["lastSyncedSnapshot"]);
    // A dish the last sent menu left out is off the app, whatever it once confirmed.
    if (!mapping || (sent && !last) || !Object.keys(before).length) return change("NEW");
    if (item.modifierGroupIds.some((id) => changedGroups.has(id))) return change("DETAILS");
    const now = snapshot(item);
    const known = Object.fromEntries(
      Object.keys(now).map((key) => [key, (before as Record<string, unknown>)[key] ?? null]),
    );
    if (details(known) !== details(now)) return change("DETAILS");
    const onItsWay = ["PENDING", "SYNCING"].includes(mapping.syncStatus ?? "");
    const price = objectValue(mapping.metadata["priceOverride"])["price"] ?? last?.price;
    if (prices.has(item.internalId) && !(onItsWay && price === item.price)) return change("PRICE");
    const available =
      objectValue(mapping.metadata["availabilityOverride"])["available"] ?? last?.available;
    if (stock.has(item.internalId) && !(onItsWay && available === item.available))
      return change("STOCK");
    return [];
  });
  const current = new Set(menu.items.map((item) => item.internalId));
  const gone = mappings.filter(
    (mapping) =>
      mapping.resourceType === "ITEM" &&
      mapping.status !== "DISABLED" &&
      !current.has(mapping.internalId) &&
      (!sent || sent.items.some((item) => item.internalId === mapping.internalId)),
  );
  return [
    ...changes,
    ...gone.map((mapping) => ({
      internalId: mapping.internalId,
      name: String(mapping.metadata["displayName"] ?? mapping.internalId),
      kind: "OFF" as const,
    })),
  ];
}

function findMapping(
  mappings: ExternalResourceMapping[],
  type: ExternalResourceMapping["resourceType"],
  internalId: string,
) {
  return mappings.find(
    (mapping) =>
      mapping.resourceType === type &&
      mapping.internalId === internalId &&
      mapping.status !== "DISABLED",
  );
}

type MarketplaceModifierGroup = NormalizedMarketplaceMenu["modifierGroups"][number];

/**
 * The catalogue's modifier groups as one shared list. Delivery apps keep groups and their options
 * as menu-wide entities, so a group or option id used by several items must mean the same thing
 * everywhere; a menu where it does not is refused rather than published with the wrong choices.
 */
function marketplaceModifierGroups(input: MarketplaceMenuBuildInput): MarketplaceModifierGroup[] {
  const groups = new Map<string, { group: MarketplaceModifierGroup; fingerprint: string }>();
  const options = new Map<string, string>();
  const itemIds = new Set(input.catalog.map((product) => product.id));
  for (const product of input.catalog) {
    const currency = product.currency ?? input.tenant.defaultCurrency;
    for (const source of product.modifierGroups ?? []) {
      const modifiers = source.options.map((option) => {
        if (itemIds.has(option.id))
          throw new Error(
            `Modifier option "${option.name}" uses the id of a menu item; give it its own id before publishing`,
          );
        const mapping = findMapping(input.mappings, "MODIFIER", option.id);
        const modifier = {
          internalId: option.id,
          ...(mapping?.externalId ? { externalId: mapping.externalId } : {}),
          name: option.name,
          price: majorFromMinor(option.priceMinor, currency),
          available: option.available,
          metadata: {},
        };
        const fingerprint = JSON.stringify([modifier.name, modifier.price, modifier.available]);
        const seen = options.get(option.id);
        if (seen !== undefined && seen !== fingerprint)
          throw new Error(
            `Modifier option "${option.name}" is set up differently on two items; make it match before publishing`,
          );
        options.set(option.id, fingerprint);
        return modifier;
      });
      const mapping = findMapping(input.mappings, "MODIFIER_GROUP", source.id);
      const group: MarketplaceModifierGroup = {
        internalId: source.id,
        ...(mapping?.externalId ? { externalId: mapping.externalId } : {}),
        name: source.name,
        minSelections: source.minimum,
        maxSelections: source.maximum,
        modifiers,
        metadata: { required: source.required },
      };
      const fingerprint = JSON.stringify([
        group.name,
        group.minSelections,
        group.maxSelections,
        modifiers.map((modifier) => modifier.internalId),
      ]);
      const seen = groups.get(source.id);
      if (seen && seen.fingerprint !== fingerprint)
        throw new Error(
          `Modifier group "${source.name}" is set up differently on two items; make it match before publishing`,
        );
      if (!seen) groups.set(source.id, { group, fingerprint });
    }
  }
  return Array.from(groups.values(), (entry) => entry.group);
}

function categoryId(name: string) {
  return `category-${name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")}`;
}

function parsePriceList(value: unknown, tenantId: string): PriceList | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Partial<PriceList>;
  if (!row.id || !row.name || !row.currency || row.active === false || !Array.isArray(row.items))
    return undefined;
  return {
    id: row.id,
    tenantId,
    name: row.name,
    currency: row.currency,
    active: true,
    items: row.items.filter(
      (item) =>
        Boolean(item) && typeof item.internalItemId === "string" && Number.isFinite(item.price),
    ),
    metadata: objectValue(row.metadata),
  };
}

function parseAvailabilityOverrides(value: unknown): ChannelAvailabilityOverride[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (row): row is ChannelAvailabilityOverride =>
      Boolean(row) &&
      typeof row === "object" &&
      typeof (row as ChannelAvailabilityOverride).tenantId === "string" &&
      typeof (row as ChannelAvailabilityOverride).branchId === "string" &&
      typeof (row as ChannelAvailabilityOverride).connectionId === "string" &&
      typeof (row as ChannelAvailabilityOverride).internalItemId === "string" &&
      typeof (row as ChannelAvailabilityOverride).available === "boolean",
  );
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
