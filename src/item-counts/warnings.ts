import type { ItemCount } from "@/item-counts/types";

export const countPage = (count: Pick<ItemCount, "kind">) =>
  count.kind === "FOOD" ? "/portions" : "/inventory-items";

export function countWarning(count: Pick<ItemCount, "name" | "quantity">) {
  return count.quantity <= 0
    ? `${count.name} is sold out`
    : `${count.name} is running low: ${count.quantity} left`;
}

/** One short line for everything that just ran low, however many there are. */
export function warningLine(counts: readonly ItemCount[]) {
  const [only] = counts;
  if (only && counts.length === 1) return { title: countWarning(only), detail: "" };
  return {
    title: `${counts.length} items are low or sold out`,
    detail: counts
      .map((count) => `${count.name} ${count.quantity <= 0 ? "sold out" : count.quantity}`)
      .join(", "),
  };
}

/** What is low or sold out now, the emptiest first. */
export const lowCounts = (counts: readonly ItemCount[]) =>
  counts
    .filter((count) => count.level !== "OK")
    .sort((a, b) => a.quantity - b.quantity || a.name.localeCompare(b.name));

/** Count id to the moment its level last changed, as this device last showed it. */
export type SeenWarnings = Record<string, string>;

/**
 * What to pop up now. Only what is still low is remembered, so an item that was topped up shows
 * again the next time it runs low, and once more when it goes from low to sold out.
 */
export function newWarnings(low: readonly ItemCount[], seen: SeenWarnings) {
  const now: SeenWarnings = Object.fromEntries(low.map((count) => [count.id, count.levelSince]));
  return { fresh: Object.keys(now).filter((id) => seen[id] !== now[id]), now };
}

const key = (branchId: string) => `seramet.item-warnings.v1:${branchId}`;

export function readSeenWarnings(branchId: string): SeenWarnings {
  try {
    const saved = JSON.parse(localStorage.getItem(key(branchId)) ?? "{}") as unknown;
    return saved && typeof saved === "object" ? (saved as SeenWarnings) : {};
  } catch {
    return {};
  }
}

export function saveSeenWarnings(branchId: string, seen: SeenWarnings) {
  try {
    localStorage.setItem(key(branchId), JSON.stringify(seen));
  } catch {
    // Without storage it shows again on the next visit, which is harmless.
  }
}
