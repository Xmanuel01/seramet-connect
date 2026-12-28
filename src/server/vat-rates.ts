import type { D1Database } from "@/server/database/d1";

/** Rates of the branch's active VAT rules, for the "VAT (16%)" label on bills and receipts. */
export async function activeVatRatesBps(db: D1Database, tenantId: string, branchId: string) {
  const now = new Date().toISOString();
  try {
    const rows = await db
      .prepare(
        `SELECT rate_bps FROM tax_service_rules
         WHERE tenant_id=? AND rule_type='TAX' AND active=1 AND (branch_id=? OR branch_id IS NULL)
           AND effective_from<=? AND (effective_to IS NULL OR effective_to>?)`,
      )
      .bind(tenantId, branchId, now, now)
      .all<{ rate_bps: number }>();
    return (rows.results ?? []).map((row) => Number(row.rate_bps)).filter(Number.isFinite);
  } catch {
    // The rate only labels the VAT row; without it the row prints as "VAT".
    return [];
  }
}
