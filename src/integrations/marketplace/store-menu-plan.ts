import type { StoreMenuChange } from "@/integrations/marketplace/marketplace-service";

/** What this connection lets staff send to the app. */
export type StoreMenuAbilities = { menu: boolean; prices: boolean; stock: boolean };

export type StoreMenuPlan = {
  /** Send the whole menu, which also carries every price and what is sold out. */
  publish: boolean;
  /** Dishes to reprice one by one, for apps that can't take a whole menu. */
  prices: string[];
  /** Send only what is sold out or back. */
  stock: boolean;
  /** Changes this app can't be given from here. */
  unsendable: StoreMenuChange[];
};

/**
 * The lightest way to give the app what it is missing. Repricing a dish on its own also fixes
 * its price for that store, so price changes made on the branch menu go out with the whole menu.
 */
export function storeMenuPlan(changes: StoreMenuChange[], can: StoreMenuAbilities): StoreMenuPlan {
  const stockOnly = changes.every((change) => change.kind === "STOCK");
  if (can.menu && changes.length > 0 && !(stockOnly && can.stock))
    return { publish: true, prices: [], stock: false, unsendable: [] };
  const sendable = (change: StoreMenuChange) =>
    (change.kind === "STOCK" && can.stock) || (change.kind === "PRICE" && can.prices);
  return {
    publish: false,
    prices: can.prices
      ? changes.filter((change) => change.kind === "PRICE").map((change) => change.internalId)
      : [],
    stock: can.stock && changes.some((change) => change.kind === "STOCK"),
    unsendable: changes.filter((change) => !sendable(change)),
  };
}
