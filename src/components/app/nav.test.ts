import { describe, expect, it } from "vitest";
import {
  getVisibleNavGroups,
  movedPaths,
  navItemIsActive,
  roleCanAccessPath,
} from "@/components/app/nav";
import { allPermissionCodes, permissions } from "@/platform/permissions";

const setupItems = (granted: readonly string[]) =>
  getVisibleNavGroups("Owner", undefined, [...granted] as typeof allPermissionCodes)
    .find((group) => group.group === "Setup")
    ?.items.map((item) => [item.label, item.to]);

it("gathers restaurant administration under one Setup entry, without the UI kit", () => {
  expect(setupItems(allPermissionCodes)).toEqual([["Setup", "/setup"]]);
  const setup = getVisibleNavGroups("Owner", undefined, [...allPermissionCodes]).find(
    (group) => group.group === "Setup",
  )!.items[0]!;
  // The pages it gathers keep the Setup entry highlighted.
  for (const path of [
    "/settings",
    "/seramet-setup",
    "/seramet-printers",
    "/integrations",
    "/system-health",
  ])
    expect(navItemIsActive(setup, path, {})).toBe(true);
  expect(navItemIsActive(setup, "/design-system", {})).toBe(false);
  // The menu page moved to Kitchen, so Setup no longer lights up for it.
  for (const path of ["/menu-import", "/menu-images"])
    expect(navItemIsActive(setup, path, {})).toBe(false);
});

// Owner request, 2 Jan 2027: move the menu page from Settings to the Kitchen section, as is.
it("lists the menu page under Kitchen, at the same address and for the same people", () => {
  const menu = getVisibleNavGroups("Owner", undefined, [...allPermissionCodes])
    .flatMap((group) => group.items.map((item) => ({ group: group.group, item })))
    .filter(({ item }) => item.to === "/menu-import");
  expect(menu.map(({ group, item }) => [group, item.label])).toEqual([["Kitchen", "Menu"]]);
  // Its Image Manager keeps the Menu entry highlighted.
  expect(navItemIsActive(menu[0]!.item, "/menu-import", {})).toBe(true);
  expect(navItemIsActive(menu[0]!.item, "/menu-images", {})).toBe(true);
  // Access is unchanged: the page still needs Setup access, not kitchen access.
  const kitchenOnly = [permissions.kitchenView, permissions.kitchenOperate];
  expect(pathsFor(kitchenOnly).some((item) => item.to === "/menu-import")).toBe(false);
  expect(roleCanAccessPath("Owner", "/menu-import", undefined, kitchenOnly)).toBe(false);
  for (const setupAccess of [permissions.settingsView, permissions.setupView]) {
    const paths = pathsFor([setupAccess]).filter((item) => item.to === "/menu-import");
    expect(paths.map((item) => item.group)).toEqual(["Kitchen"]);
  }
});

it("shows Setup to anyone who may open one of its pages, and to nobody else", () => {
  // A manager who only looks after printers still reaches them through Setup.
  expect(setupItems([permissions.settingsHardwareView])).toEqual([["Setup", "/setup"]]);
  expect(roleCanAccessPath("Owner", "/setup", undefined, [permissions.settingsHardwareView])).toBe(
    true,
  );
  expect(setupItems([permissions.ordersView])).toBeUndefined();
});

it("keeps shortcuts to pages that became tabs, for people who can open the new page", () => {
  for (const [path, target] of Object.entries(movedPaths)) {
    expect(roleCanAccessPath("Owner", path, undefined, [...allPermissionCodes])).toBe(true);
    expect(roleCanAccessPath("Owner", target, undefined, [...allPermissionCodes])).toBe(true);
  }
  // Without inventory access the moved inventory pages stay hidden.
  const noInventory = allPermissionCodes.filter((code) => code !== permissions.inventoryView);
  expect(roleCanAccessPath("Owner", "/wastage", undefined, [...noInventory])).toBe(false);
});

const pathsFor = (granted: readonly string[]) =>
  getVisibleNavGroups("Owner", undefined, [...granted] as typeof allPermissionCodes).flatMap(
    (group) => group.items.map((item) => ({ group: group.group, to: item.to, label: item.label })),
  );

it("lists no placeholder pages, and their old addresses lead to the real page", () => {
  const visible = pathsFor(allPermissionCodes).map((item) => item.to);
  for (const path of [
    "/decisions",
    "/tasks",
    "/notifications",
    "/audit-trail",
    "/leave",
    "/recruitment",
    "/returns",
  ]) {
    expect(visible).not.toContain(path);
    expect(visible).toContain(movedPaths[path]);
  }
});

it("shows every page once, Stock Requests where the person's other work is", () => {
  const owner = pathsFor(allPermissionCodes).map((item) => item.to);
  expect(owner.length).toBe(new Set(owner).size);
  // A head chef (kitchen, no buying) finds it under Kitchen.
  const headChef = pathsFor([
    permissions.kitchenView,
    permissions.kitchenOperate,
    permissions.productionView,
    permissions.cookbookView,
    permissions.procurementRequisitionCreate,
  ]).filter((item) => item.to === "/requisitions");
  expect(headChef.map((item) => item.group)).toEqual(["Kitchen"]);
  // A buyer (procurement, no kitchen screen) finds it under Procurement.
  const buyer = pathsFor([
    permissions.procurementView,
    permissions.procurementRequisitionCreate,
    permissions.procurementApprove,
  ]).filter((item) => item.to === "/requisitions");
  expect(buyer.map((item) => item.group)).toEqual(["Procurement"]);
});

it("names the two attendance pages for what they do", () => {
  const workforce = pathsFor(allPermissionCodes).filter((item) => item.group === "Workforce");
  expect(workforce.find((item) => item.to === "/attendance")?.label).toBe("Clock In/Out");
  expect(workforce.find((item) => item.to === "/schedule")?.label).toBe("Team Timecards");
});

describe("marketplace store entries in the side menu", () => {
  const marketplace = { label: "Marketplace", to: "/marketplace" };
  const grill = { label: "Uber Eats · Grill", to: "/marketplace", search: { store: "c-grill" } };
  const swahili = { label: "Uber Eats · Swahili", to: "/marketplace", search: { store: "c-sw" } };
  const items = [marketplace, grill, swahili];

  it("highlights only the open store, and Marketplace when no store is open", () => {
    const open = (search: Record<string, unknown>) =>
      items
        .filter((item) => navItemIsActive(item, "/marketplace", search, items))
        .map((i) => i.label);
    expect(open({ store: "c-grill" })).toEqual(["Uber Eats · Grill"]);
    expect(open({})).toEqual(["Marketplace"]);
    expect(navItemIsActive(grill, "/orders", { store: "c-grill" }, items)).toBe(false);
  });
});

it("consolidates delivery navigation without losing either existing access permission", () => {
  for (const permission of [permissions.deliveryDispatch, permissions.ridersManage]) {
    const paths = pathsFor([permission]);
    expect(paths.filter((item) => item.to === "/delivery")).toEqual([
      { group: "Sales", to: "/delivery", label: "Delivery Management" },
    ]);
    expect(paths.some((item) => item.to === "/riders")).toBe(false);
    expect(roleCanAccessPath("Owner", "/riders", undefined, [permission])).toBe(true);
  }
  expect(pathsFor([]).some((item) => item.to === "/delivery")).toBe(false);
});
