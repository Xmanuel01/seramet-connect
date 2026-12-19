import type { NavGroup, NavItem } from "./nav";

// Presentation priority only: every selected item must come from the authorised navigation.
const preferredPaths = [
  "/",
  "/orders",
  "/pos",
  "/reports",
  "/inventory",
  "/kitchen",
  "/bar",
  "/delivery",
  "/attendance",
];

export function mobileNavigationItems(groups: readonly NavGroup[]): NavItem[] {
  const available = groups
    .flatMap((group) => group.items)
    .filter((item) => item.to && !item.search && !item.child);
  const ranked = [
    ...preferredPaths.map((path) => available.find((item) => item.to === path)),
    ...available,
  ];
  const items: NavItem[] = [];
  for (const item of ranked) {
    if (item && !items.some((existing) => existing.to === item.to)) items.push(item);
    if (items.length === 4) break;
  }
  return items;
}
