import type { MenuModifierGroup } from "@/lib/menu-modifier-groups";

export type Product = {
  id: string;
  itemCode?: string;
  sku?: string;
  barcode?: string;
  name: string;
  category: string;
  price: number;
  priceMinor?: number;
  onlinePriceMinor?: number;
  currency?: string;
  taxRuleId?: string;
  serviceChargeApplicable?: boolean;
  prep: number;
  imageFilename?: string;
  imageUrl?: string;
  imageCredit?: import("@/menu-images/types").ImageCredit;
  popular?: boolean;
  out?: boolean;
  productionStation?: string;
  branchAvailability?: Partial<Record<string, boolean>>;
  branchPrices?: Partial<Record<string, number>>;
  importSource?: "manager" | "menu-import";
  /** Choices configured on the catalogue item (sizes, sides, extras), with option prices in minor units. */
  modifierGroups?: MenuModifierGroup[];
};
