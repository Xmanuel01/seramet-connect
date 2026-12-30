import type { VatRule } from "@/lib/vat-rules";
import type { D1Database } from "@/server/database/d1";
import { effectiveMenuImage } from "@/menu-images/image-state";

/** The tax and service rules in force at a branch, the branch's own first. */
export async function readPricingRules(
  db: D1Database,
  input: { tenantId: string; branchId: string },
) {
  const now = new Date().toISOString();
  const rules = await db
    .prepare(
      `SELECT id,code,rule_type,rate_bps,calculation_mode
     FROM tax_service_rules
     WHERE tenant_id=? AND active=1 AND (branch_id=? OR branch_id IS NULL)
       AND effective_from<=? AND (effective_to IS NULL OR effective_to>?)
     ORDER BY CASE WHEN branch_id=? THEN 0 ELSE 1 END,id`,
    )
    .bind(input.tenantId, input.branchId, now, now, input.branchId)
    .all<VatRule & { code: string }>();
  return rules.results ?? [];
}

/** An item's price on channels set to use the online price, or null when it has none. */
export function onlinePriceOf(payloadJson: unknown): number | null {
  return menuDisplayFields(payloadJson).online_price_minor;
}

/**
 * The till's menu read: sellable items with the branch's price, station and availability, and the
 * tax and service rules in force. Shared by the cloud catalog endpoint and the hybrid local
 * runtime so both price the same menu the same way. Exposes display and pricing fields only.
 */
export async function readOperationalMenuCatalog(
  db: D1Database,
  input: { tenantId: string; branchId: string; canSell: boolean },
) {
  // The tax and service rules load alongside the items rather than after them.
  const rulesQuery = input.canSell ? readPricingRules(db, input) : undefined;
  // Awaited below; this only keeps a failure from going unobserved if the items query fails.
  void rulesQuery?.catch(() => undefined);
  const rows = await db
    .prepare(
      `SELECT m.id,m.code,m.sku,m.barcode,m.name,m.category_code,m.description,m.selling_price_minor,
            m.currency,m.tax_rule_id,m.service_charge_applicable,bs.station_id,
            s.code AS station_code,m.sellable,
            COALESCE(bs.selling_price_minor,m.selling_price_minor) AS effective_price_minor,
            bs.available AS available,m.payload_json
     FROM menu_catalog_items m
     JOIN menu_item_branch_settings bs ON bs.tenant_id=m.tenant_id
       AND bs.menu_item_id=m.id AND bs.branch_id=?
     LEFT JOIN stations s ON s.tenant_id=m.tenant_id AND s.id=COALESCE(bs.station_id,m.station_id)
       AND s.branch_id=?
     WHERE m.tenant_id=? AND m.active=1 AND m.sellable=1 AND bs.available=1
     ORDER BY m.category_code,m.name LIMIT 5000`,
    )
    .bind(input.branchId, input.branchId, input.tenantId)
    .all<Record<string, unknown>>();
  // Expose only display/pricing fields, never the full import payload.
  const items = (rows.results ?? []).map(({ payload_json, ...row }) => ({
    ...row,
    ...menuDisplayFields(payload_json, input.branchId),
  }));
  if (!input.canSell || !rulesQuery) {
    return {
      items: items.map((row) => ({ ...row, effective_price_minor: 0, online_price_minor: null })),
      pricingRules: [],
    };
  }
  const rules = await rulesQuery;
  return { items, pricingRules: rules };
}

function menuDisplayFields(payloadJson: unknown, branchId?: string) {
  const empty = { image_url: null, online_price_minor: null };
  if (typeof payloadJson !== "string") return empty;
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown> | null;
    const assignment = effectiveMenuImage(payload ?? {}, branchId);
    const image = assignment.imageUrl;
    const online = payload?.["onlinePriceMinor"];
    return {
      image_url: typeof image === "string" ? image : null,
      image_credit: assignment.imageCredit,
      thumbnail_url: assignment.thumbnailUrl,
      online_price_minor:
        typeof online === "number" && Number.isSafeInteger(online) && online >= 0 ? online : null,
    };
  } catch {
    return empty;
  }
}
