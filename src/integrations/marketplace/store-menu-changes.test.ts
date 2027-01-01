import { describe, expect, it } from "vitest";
import {
  snapshot,
  storeMenuChanges,
  type StoreMenuChange,
} from "@/integrations/marketplace/marketplace-service";
import { storeMenuPlan } from "@/integrations/marketplace/store-menu-plan";
import type {
  MarketplaceMenuItem,
  NormalizedMarketplaceMenu,
} from "@/integrations/marketplace/types";
import type { ExternalResourceMapping } from "@/integrations/runtime/models";

const dish = (id: string, change: Partial<MarketplaceMenuItem> = {}): MarketplaceMenuItem => ({
  internalId: id,
  name: id,
  price: 450,
  available: true,
  categoryIds: ["drinks"],
  modifierGroupIds: [],
  metadata: {},
  ...change,
});
const menuOf = (...items: MarketplaceMenuItem[]) =>
  ({ items, modifierGroups: [] as unknown[] }) as NormalizedMarketplaceMenu;
const linked = (
  item: MarketplaceMenuItem,
  metadata: Record<string, unknown> = {},
  syncStatus = "SYNCED",
) =>
  ({
    resourceType: "ITEM",
    internalId: item.internalId,
    externalId: item.internalId,
    status: "MAPPED",
    syncStatus,
    metadata: {
      displayName: item.name,
      lastSyncedSnapshot: snapshot(item),
      lastAvailabilitySync: { available: item.available },
      ...metadata,
    },
  }) as unknown as ExternalResourceMapping;
const kinds = (...args: Parameters<typeof storeMenuChanges>) =>
  storeMenuChanges(...args).map((change) => `${change.internalId} ${change.kind}`);

describe("what the app does not have yet", () => {
  const juice = dish("juice");
  const pilau = dish("pilau", { price: 1090 });

  it("lists nothing when the app has the menu", () => {
    expect(kinds(menuOf(juice, pilau), [linked(juice), linked(pilau)])).toEqual([]);
  });

  it("tells new, removed, renamed, repriced and sold-out dishes apart", () => {
    const stored = [linked(juice), linked(pilau)];
    expect(kinds(menuOf(juice, pilau, dish("chai")), stored)).toEqual(["chai NEW"]);
    expect(kinds(menuOf(juice), stored)).toEqual(["pilau OFF"]);
    expect(kinds(menuOf(juice, { ...pilau, name: "Beef pilau" }), stored)).toEqual([
      "pilau DETAILS",
    ]);
    expect(kinds(menuOf({ ...juice, price: 500 }, pilau), stored)).toEqual(["juice PRICE"]);
    expect(kinds(menuOf({ ...juice, available: false }, pilau), stored)).toEqual(["juice STOCK"]);
  });

  it("leaves out what is already on its way, and shows it again when it failed", () => {
    const dearer = { ...juice, price: 500 };
    const sending = { priceOverride: { version: "1", price: 500 } };
    expect(kinds(menuOf(dearer), [linked(juice, sending, "PENDING")])).toEqual([]);
    expect(kinds(menuOf(dearer), [linked(juice, sending, "FAILED")])).toEqual(["juice PRICE"]);
    expect(kinds(menuOf({ ...juice, price: 550 }), [linked(juice, sending, "PENDING")])).toEqual([
      "juice PRICE",
    ]);
  });

  it("forgets a dish the last sent menu no longer had", () => {
    const stored = [linked(juice), linked(pilau)];
    expect(kinds(menuOf(juice), stored, menuOf(juice))).toEqual([]);
    expect(kinds(menuOf(juice), stored, menuOf(juice, pilau))).toEqual(["pilau OFF"]);
    // Put back, it has to be sent again although the app confirmed it before.
    expect(kinds(menuOf(juice, pilau), stored, menuOf(juice))).toEqual(["pilau NEW"]);
  });

  it("notices a changed choice on a dish", () => {
    const withChoice = { ...pilau, modifierGroupIds: ["meat"] };
    const menu = (price: number, maxSelections = 1) => ({
      ...menuOf(juice, withChoice),
      modifierGroups: [
        {
          internalId: "meat",
          name: "Meat",
          minSelections: 1,
          maxSelections,
          modifiers: [{ internalId: "beef", name: "Beef", price, available: true, metadata: {} }],
          metadata: {},
        },
      ],
    });
    const stored = [linked(juice), linked(withChoice)];
    expect(kinds(menu(100), stored, menu(100))).toEqual([]);
    expect(kinds(menu(150), stored, menu(100))).toEqual(["pilau DETAILS"]);
    expect(kinds(menu(100, 2), stored, menu(100))).toEqual(["pilau DETAILS"]);
  });
});

describe("how the changes go out", () => {
  const change = (kind: StoreMenuChange["kind"], internalId = "juice") => ({
    internalId,
    name: internalId,
    kind,
  });
  const all = { menu: true, prices: true, stock: true };

  it("sends nothing when nothing changed, and only stock when only stock changed", () => {
    expect(storeMenuPlan([], all)).toMatchObject({ publish: false, prices: [], stock: false });
    expect(storeMenuPlan([change("STOCK")], all)).toMatchObject({ publish: false, stock: true });
  });

  it("sends the whole menu once for anything else", () => {
    for (const kind of ["NEW", "OFF", "DETAILS", "PRICE"] as const)
      expect(storeMenuPlan([change(kind), change("STOCK", "pilau")], all)).toEqual({
        publish: true,
        prices: [],
        stock: false,
        unsendable: [],
      });
  });

  it("names what an app without menu updates can't be given", () => {
    const changes = [change("NEW"), change("PRICE", "pilau"), change("STOCK", "chai")];
    expect(storeMenuPlan(changes, { ...all, menu: false })).toEqual({
      publish: false,
      prices: ["pilau"],
      stock: true,
      unsendable: [changes[0]],
    });
    expect(
      storeMenuPlan(changes, { menu: false, prices: false, stock: false }).unsendable,
    ).toHaveLength(3);
  });
});
