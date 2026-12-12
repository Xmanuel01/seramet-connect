import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { expect, it } from "vitest";
import { PostgresD1Database } from "@/server/database/postgres-database";
import { activeQrGuard, pricingGuards } from "./commit-guards";
import type { TransactionGuard } from "@/lib/seramet-repository";

it("evaluates pricing and QR commit predicates on PostgreSQL and detects changed rows", async () => {
  const pg = new PGlite();
  try {
    const client = {
      async query(sql: string, values?: unknown[]) {
        const result = await pg.query(sql, values);
        return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
      },
      release() {},
    };
    const db = new PostgresD1Database({
      ...client,
      connect: async () => client,
    } as unknown as Pool);
    await pg.exec(`
      CREATE TABLE menu_catalog_items (tenant_id text,id text,station_id text,price integer);
      CREATE TABLE menu_item_branch_settings (tenant_id text,branch_id text,menu_item_id text,enabled integer);
      CREATE TABLE public_branch_profiles (tenant_id text,branch_id text,id text);
      CREATE TABLE branches (tenant_id text,id text);
      CREATE TABLE tax_service_rules (tenant_id text,branch_id text,id text);
      CREATE TABLE delivery_zones (tenant_id text,branch_id text,id text);
      CREATE TABLE stations (tenant_id text,id text);
      CREATE TABLE table_qr_tokens (tenant_id text,branch_id text,id text,status text,mode text,expires_at text);
      INSERT INTO menu_catalog_items VALUES ('tenant','meal',NULL,100);
      INSERT INTO branches VALUES ('tenant','branch');
      INSERT INTO table_qr_tokens VALUES ('tenant','branch','qr','ACTIVE','ORDERING_ENABLED',NULL);
    `);
    const holds = async (guard: TransactionGuard) =>
      (
        await db
          .prepare(`SELECT CASE WHEN (${guard.predicate}) THEN 1 ELSE 0 END AS holds`)
          .bind(...guard.bindings)
          .first<{ holds: number }>()
      )?.holds;
    const snapshot = await pricingGuards(db, "tenant", "branch", ["meal"]);
    for (const guard of snapshot.guards) expect(await holds(guard)).toBe(1);
    await pg.exec("CREATE TABLE guarded_commits (base_revision integer NOT NULL)");
    const insert = (guard: TransactionGuard) =>
      db
        .prepare(
          `INSERT INTO guarded_commits VALUES (CASE WHEN (${guard.predicate}) THEN CAST(? AS INTEGER) ELSE NULL END)`,
        )
        .bind(...guard.bindings, 1)
        .run();
    await insert(snapshot.guards[0]!);
    await pg.exec("UPDATE menu_catalog_items SET price=200");
    expect(await holds(snapshot.guards[0]!)).toBe(0);
    await expect(insert(snapshot.guards[0]!)).rejects.toThrow(/null/i);
    await pg.exec("INSERT INTO tax_service_rules VALUES ('tenant',NULL,'new-tax')");
    expect(await holds(snapshot.guards[4]!)).toBe(0);
    const qr = await activeQrGuard(db, "tenant", "branch", "qr");
    expect(await holds(qr)).toBe(1);
    await pg.exec("UPDATE table_qr_tokens SET status='REVOKED'");
    expect(await holds(qr)).toBe(0);
  } finally {
    await pg.close();
  }
}, 30_000);
