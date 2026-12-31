export type ItemCountKind = "FOOD" | "GOODS";
export type ItemCountLevel = "OK" | "LOW" | "OUT";

/** One pot of food or one kind of bought goods, as every screen of the branch sees it. */
export type ItemCount = {
  id: string;
  kind: ItemCountKind;
  name: string;
  quantity: number;
  /** Set on this count, or null when it follows the branch's setting. */
  lowBelow: number | null;
  /** The number that applies now. */
  warnBelow: number;
  level: ItemCountLevel;
  levelSince: string;
  version: number;
  updatedAt: string;
  items: { menuItemId: string; name: string; unitsPerSale: number }[];
};

export type ItemCountSettings = {
  foodLowBelow: number;
  goodsLowBelow: number;
  stopAtZero: boolean;
};

export const defaultItemCountSettings: ItemCountSettings = {
  foodLowBelow: 5,
  goodsLowBelow: 5,
  stopAtZero: true,
};

export type ItemCountMovement = {
  id: string;
  reason: "ADDED" | "COUNTED" | "REMOVED" | "SALE" | "SALE_RETURNED";
  change: number;
  after: number;
  orderId: string | null;
  note: string | null;
  actorName: string;
  createdAt: string;
};

export function levelOf(quantity: number, warnBelow: number): ItemCountLevel {
  return quantity <= 0 ? "OUT" : quantity < warnBelow ? "LOW" : "OK";
}

/**
 * How many more of a menu item can be sold, from every count it takes from. Undefined when
 * nothing counts it, which means it is not limited.
 */
export function sellableOf(counts: readonly ItemCount[], menuItemId: string): number | undefined {
  let left: number | undefined;
  for (const count of counts)
    for (const item of count.items)
      if (item.menuItemId === menuItemId) {
        const sellable = Math.max(0, Math.floor(count.quantity / item.unitsPerSale));
        left = left === undefined ? sellable : Math.min(left, sellable);
      }
  return left;
}

/** The counts as they will be once this order is sent: dishes sharing a pot use the same number. */
export function afterOrder(
  counts: readonly ItemCount[],
  unsent: Readonly<Record<string, number>>,
): ItemCount[] {
  return counts.map((count) => {
    const taken = count.items.reduce(
      (sum, item) => sum + Math.max(0, unsent[item.menuItemId] ?? 0) * item.unitsPerSale,
      0,
    );
    return taken ? { ...count, quantity: count.quantity - taken } : count;
  });
}

/** Whether any count this item takes from is low or out, for showing "3 left" on the till. */
export function isRunningLow(counts: readonly ItemCount[], menuItemId: string) {
  return counts.some(
    (count) => count.level !== "OK" && count.items.some((item) => item.menuItemId === menuItemId),
  );
}

/** A menu item that can be counted, for choosing what a count covers. */
export type CountableItem = {
  id: string;
  name: string;
  category: string;
  /** Made at the bar or a coffee station, or handed over as bought: not cooked in the kitchen. */
  fromKitchen: boolean;
};

export type ItemCountRights = { recordFood: boolean; recordGoods: boolean; manage: boolean };

/** A whole number as typed, or undefined when it is not one. */
export function wholeNumber(typed: string) {
  const text = typed.trim();
  return /^\d{1,6}$/.test(text) ? Number(text) : undefined;
}
