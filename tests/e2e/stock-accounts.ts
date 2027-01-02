import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fixture } from "./pos-stability-helpers";

/** Links the disposable business's stock accounts, without which no stock can be posted. */
export function linkStockAccounts() {
  const db = new DatabaseSync(resolve(".seramet", "development.sqlite"));
  // This disposable fixture shares SQLite with the running Worker. Wait for a short
  // concurrent write to finish instead of failing immediately with SQLITE_BUSY.
  db.exec("PRAGMA busy_timeout = 5000");
  try {
    const stamp = new Date().toISOString();
    for (const [id, type] of [
      ["inventory", "ASSET"],
      ["cogs", "COGS"],
      ["waste", "EXPENSE"],
      ["variance", "EXPENSE"],
      ["payable", "LIABILITY"],
      ["opening", "EQUITY"],
    ])
      db.prepare(
        `INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json)
         VALUES (?,?,?,?,?,'KES',1,'{}') ON CONFLICT DO NOTHING`,
      ).run(
        fixture.tenantId,
        `e2e-si-${id}`,
        `SI-${id!.toUpperCase()}`,
        `Store issue ${id}`,
        type!,
      );
    db.prepare(
      `INSERT INTO inventory_account_mappings
        (tenant_id,id,inventory_account_id,opening_balance_account_id,accounts_payable_account_id,
         cogs_account_id,wastage_account_id,variance_account_id,accounting_mode,active,created_at,updated_at)
       VALUES (?,'e2e-si-mapping','e2e-si-inventory','e2e-si-opening','e2e-si-payable','e2e-si-cogs',
         'e2e-si-waste','e2e-si-variance','PERPETUAL',1,?,?) ON CONFLICT DO NOTHING`,
    ).run(fixture.tenantId, stamp, stamp);
  } finally {
    db.close();
  }
}
