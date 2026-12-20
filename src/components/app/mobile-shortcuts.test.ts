import { describe, expect, it } from "vitest";
import type { NavGroup } from "./nav";
import {
  MAX_RECENT,
  navItemForPath,
  navItemKey,
  parseStoredKeys,
  pushRecentKey,
  resolveShortcutKeys,
  shortcutStorageKey,
  toggleKey,
} from "./mobile-shortcuts";

const groups: NavGroup[] = [
  { group: "", items: [{ label: "Dashboard", to: "/" }] },
  {
    group: "Sales",
    items: [
      { label: "Orders", to: "/orders", activePaths: ["/online-orders"] },
      { label: "Marketplace", to: "/marketplace" },
      { label: "Store A", to: "/marketplace", search: { store: "a" }, child: true },
    ],
  },
];

describe("phone side panel shortcuts", () => {
  it("keys entries by page and query so store pages stay distinct", () => {
    expect(navItemKey({ label: "Orders", to: "/orders" })).toBe("/orders");
    expect(navItemKey(groups[1]!.items[2]!)).toBe("/marketplace?store=a");
    expect(navItemKey({ label: "No page" })).toBe("");
  });

  it("pins and unpins pages, keeping the newest when the limit is reached", () => {
    expect(toggleKey([], "/orders")).toEqual(["/orders"]);
    expect(toggleKey(["/orders"], "/orders")).toEqual([]);
    expect(toggleKey(["/a", "/b"], "/c", 2)).toEqual(["/b", "/c"]);
  });

  it("keeps recent pages newest first without duplicates", () => {
    expect(pushRecentKey(["/a", "/b"], "/b")).toEqual(["/b", "/a"]);
    const many = Array.from({ length: MAX_RECENT + 3 }, (_, index) => `/p${index}`);
    expect(many.reduce<string[]>((keys, key) => pushRecentKey(keys, key), [])).toHaveLength(
      MAX_RECENT,
    );
  });

  it("drops stored pages the person can no longer see", () => {
    const items = resolveShortcutKeys(["/gone", "/marketplace?store=a", "/orders"], groups);
    expect(items.map((item) => item.label)).toEqual(["Store A", "Orders"]);
  });

  it("records a visit against the plain entry for the page", () => {
    expect(navItemForPath("/online-orders", groups)?.label).toBe("Orders");
    expect(navItemForPath("/marketplace", groups)?.label).toBe("Marketplace");
    expect(navItemForPath("/unknown", groups)).toBeUndefined();
  });

  it("stores per tenant and user and ignores damaged storage", () => {
    expect(shortcutStorageKey("pinned", "t1", "u1")).toBe("seramet.mobile.pinned.t1.u1");
    expect(shortcutStorageKey("recent", "", "")).toBe("seramet.mobile.recent.none.none");
    expect(parseStoredKeys('["/a",2,"/b"]')).toEqual(["/a", "/b"]);
    expect(parseStoredKeys("{bad")).toEqual([]);
    expect(parseStoredKeys(null)).toEqual([]);
  });
});
