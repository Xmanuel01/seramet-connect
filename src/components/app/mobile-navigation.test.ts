import { describe, expect, it } from "vitest";
import { mobileNavigationItems } from "./mobile-navigation";

describe("mobile shortcuts", () => {
  it("only exposes authorised items, prioritises common paths and limits to four", () => {
    const items = mobileNavigationItems([
      {
        group: "Sales",
        items: [
          { label: "Orders", to: "/orders" },
          { label: "POS", to: "/pos" },
          { label: "Store", to: "/marketplace", search: { store: "test" } },
          { label: "Orders again", to: "/orders" },
          { label: "Kitchen", to: "/kitchen" },
          { label: "Reports", to: "/reports" },
          { label: "Stock", to: "/inventory" },
        ],
      },
    ]);
    expect(items.map((item) => item.to)).toEqual(["/pos", "/orders", "/reports", "/kitchen"]);
    expect(items.map((item) => item.label)).toEqual(["POS", "Orders", "Reports", "Kitchen"]);
  });
  it("puts Home first with a short tab label when the dashboard is granted", () => {
    const items = mobileNavigationItems([
      {
        group: "",
        items: [
          { label: "Dashboard", to: "/" },
          { label: "Orders", to: "/orders" },
          { label: "POS", to: "/pos" },
          { label: "Reports", to: "/reports" },
        ],
      },
    ]);
    expect(items.map((item) => item.label)).toEqual(["Home", "POS", "Orders", "Reports"]);
  });
  it("supports restricted staff without adding dashboard or other ungranted links", () => {
    expect(
      mobileNavigationItems([
        { group: "Kitchen", items: [{ label: "Kitchen", to: "/kitchen" }] },
      ]).map((item) => item.to),
    ).toEqual(["/kitchen"]);
    expect(mobileNavigationItems([])).toEqual([]);
  });
});
