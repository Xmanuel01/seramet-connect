import { House, ReceiptText, type LucideIcon } from "lucide-react";
import type { NavGroup, NavItem } from "./nav";

// Presentation priority only: every selected item must come from the authorised navigation.
// Phone tab bar order follows the approved mobile design: Home, POS, Orders, Reports, then
// whichever authorised workspace a restricted role uses most.
const preferredPaths = [
  "/",
  "/pos",
  "/orders",
  "/reports",
  "/kitchen",
  "/bar",
  "/attendance",
  "/inventory",
  "/delivery",
];

// Tab labels have room for one short word; the full label stays in the More sheet.
const tabLabels: Readonly<Record<string, string>> = {
  "/": "Home",
  "/kitchen": "Kitchen",
  "/attendance": "Clock in",
  "/inventory": "Stock",
};

// Distinct tab icons where the sidebar reuses one (Dashboard and More are both grids; POS and
// Orders are both carts in the sidebar).
const tabIcons: Readonly<Record<string, LucideIcon>> = {
  "/": House,
  "/orders": ReceiptText,
};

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
    if (item && !items.some((existing) => existing.to === item.to))
      items.push({
        ...item,
        label: tabLabels[item.to ?? ""] ?? item.label,
        icon: tabIcons[item.to ?? ""] ?? item.icon,
      });
    if (items.length === 4) break;
  }
  return items;
}
