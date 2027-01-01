import { describe, expect, it } from "vitest";
import { serializeUberMenu, uberMenuProblem } from "@/integrations/delivery/uber-eats/adapter";
import {
  buildMarketplaceMenu,
  unconfirmedDishes,
} from "@/integrations/marketplace/marketplace-service";
import type { ExternalResourceMapping } from "@/integrations/runtime/models";
import { storeHours } from "@/integrations/marketplace/store-facts";
import type { Product } from "@/lib/menu-product";
import type { VatRule } from "@/lib/vat-rules";
import { createEmptyTransactionState } from "@/lib/transaction-engine";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
} from "@/platform/demo/default-demo-data";

// Uber's upload page, read 1 Jan 2027: service_availability and tax_info are required,
// modifier_group_ids is an object, periods are longer than 60 minutes, ids avoid / and ;.
const open = (from: string, to: string) => ({ open: from, close: to, closed: false });
const vat = (id: string, mode: VatRule["calculation_mode"], bps = 1600): VatRule => ({
  id,
  rule_type: "TAX",
  rate_bps: bps,
  calculation_mode: mode,
});
const dish = (id: string, more: Partial<Product> = {}) =>
  ({
    id,
    sku: id.toUpperCase(),
    name: id,
    category: "MAIN",
    price: 950,
    prep: 0,
    ...more,
  }) as Product;

function build(saved: unknown, catalog = [dish("pilau")], taxRules = [vat("vat", "INCLUSIVE")]) {
  const platform = createDefaultDemoPlatformState();
  return buildMarketplaceMenu({
    tenant: platform.tenants.find((row) => row.id === DEMO_TENANT_ID)!,
    branch: platform.branches.find((row) => row.id === DEMO_WESTLANDS_BRANCH_ID)!,
    connection: { ...platform.connections[0]!, configuration: {} },
    state: createEmptyTransactionState(DEMO_TENANT_ID),
    mappings: [],
    externalStoreId: "uber-store",
    catalog,
    facts: { hours: storeHours(saved), taxRules },
  });
}

it("counts a changed stock quantity as not yet confirmed", async () => {
  const menu = await build({});
  const item = { ...menu.items[0]!, quantityAvailable: 2 };
  const changed = (quantityAvailable: number) =>
    unconfirmedDishes({ ...menu, items: [item] }, [
      {
        resourceType: "ITEM",
        internalId: item.internalId,
        status: "MAPPED",
        metadata: {
          lastSyncedSnapshot: { price: item.price, quantityAvailable: 10 },
          lastAvailabilitySync: { available: item.available, quantityAvailable },
        },
      } as unknown as ExternalResourceMapping,
    ]).availability.length;
  expect(changed(10)).toBe(1);
  expect(changed(2)).toBe(0);
});

describe("the menu sent to Uber", () => {
  it("carries the branch's opening hours, and leaves out days it is closed", async () => {
    const menu = await build({
      monday: open("09:30", "22:00"),
      tuesday: { ...open("09:30", "22:00"), closed: true },
    });
    expect(uberMenuProblem(menu)).toBeUndefined();
    expect(serializeUberMenu(menu).menus[0]).toMatchObject({
      service_availability: [
        { day_of_week: "monday", time_periods: [{ start_time: "09:30", end_time: "22:00" }] },
      ],
    });
  });

  it("splits trading past midnight over two days, joined where it meets the next opening", async () => {
    const menu = await build({
      friday: open("10:00", "02:00"),
      saturday: open("01:30", "00:30"),
      sunday: open("10:00", "00:00"),
    });
    const { service_availability: days } = serializeUberMenu(menu).menus[0] as unknown as {
      service_availability: unknown[];
    };
    expect(days).toEqual([
      { day_of_week: "friday", time_periods: [{ start_time: "10:00", end_time: "23:59" }] },
      { day_of_week: "saturday", time_periods: [{ start_time: "00:00", end_time: "23:59" }] },
      // Saturday's half hour after midnight is shorter than Uber allows.
      { day_of_week: "sunday", time_periods: [{ start_time: "10:00", end_time: "23:59" }] },
    ]);
  });

  it("keeps a short stretch after midnight that runs into the next opening", async () => {
    const menu = await build({
      friday: open("10:00", "00:30"),
      saturday: [{ opensAt: "00:15", closesAt: "22:00" }],
    });
    expect(serializeUberMenu(menu).menus[0]).toMatchObject({
      service_availability: [
        { day_of_week: "friday" },
        { day_of_week: "saturday", time_periods: [{ start_time: "00:00", end_time: "22:00" }] },
      ],
    });
  });

  it("states no VAT for a business without a VAT rule", async () => {
    const menu = await build({ monday: open("09:30", "22:00") }, [dish("pilau")], []);
    expect(serializeUberMenu(menu).items[0]).toMatchObject({
      tax_info: { vat_rate_percentage: 0 },
    });
  });

  it("states VAT as included or added, per dish, and lists option groups as Uber asks", async () => {
    const menu = await build(
      { monday: open("09:30", "22:00") },
      [dish("pilau"), dish("water", { taxRuleId: "zero" })],
      [vat("vat", "INCLUSIVE"), vat("zero", "EXCLUSIVE", 0)],
    );
    expect(serializeUberMenu(menu).items).toMatchObject([
      { id: "PILAU", tax_info: { vat_rate_percentage: 16 }, modifier_group_ids: { ids: [] } },
      { id: "WATER", tax_info: { tax_rate: 0 } },
    ]);
  });

  it("is refused here, with the reason, when Uber would refuse it", async () => {
    expect(uberMenuProblem(await build({}))).toMatch(/opening hours/);
    expect(
      uberMenuProblem(
        await build({ monday: open("09:30", "22:00") }, [dish("pilau", { sku: "A/1" })]),
      ),
    ).toMatch(/Change the code of: pilau\./);
  });
});
