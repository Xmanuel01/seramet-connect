/** How many items of a menu category are made at one station (or at none). */
export type CategoryStationRow = { category: string; stationId: string | null; items: number };

export const MIXED_STATIONS = "mixed";
export const NO_STATION = "none";

/** One entry per menu category; a category made in more than one place is marked as mixed. */
export function byCategory(rows: readonly CategoryStationRow[]) {
  const categories = new Map<string, CategoryStationRow[]>();
  for (const row of rows)
    categories.set(row.category, [...(categories.get(row.category) ?? []), row]);
  return [...categories].map(([category, places]) => ({
    category,
    items: places.reduce((sum, place) => sum + place.items, 0),
    chosen: places.length > 1 ? MIXED_STATIONS : (places[0]!.stationId ?? NO_STATION),
    places,
  }));
}
