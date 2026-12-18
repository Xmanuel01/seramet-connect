import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  loadTenantConfigurationState,
  tenantConfigurationStatement,
} from "@/server/database/authoritative-configuration";
import type { D1Database } from "@/server/database/d1";
import { PostgresD1Database } from "@/server/database/postgres-database";
import {
  compileSqliteMigrationForPostgres,
  postgresCompatibilityPrelude,
} from "@/server/database/postgres-migration-compiler";
import { migrationFiles } from "@/server/database/sqlite-test-adapter";
import type { PlatformState } from "@/platform/types";

const tenantId = "tenant-config";
const otherTenantId = "tenant-other";
const stamp = "2026-12-17T08:00:00.000Z";

let postgres: PGlite;

beforeAll(async () => {
  postgres = new PGlite();
  await postgres.exec(postgresCompatibilityPrelude);
  for (const file of migrationFiles) {
    await postgres.exec(
      compileSqliteMigrationForPostgres(
        readFileSync(resolve(process.cwd(), "migrations", file), "utf8"),
      ).sql,
    );
  }
  const db = database().db;
  await seedRestaurant(db, tenantId);
  await seedRestaurant(db, otherTenantId);
}, 120_000);

afterAll(async () => {
  await postgres?.close();
});

/**
 * The repository's PostgreSQL adapter over embedded PostgreSQL, recording each statement.
 * `failCombined` makes the single-statement read fail, as a database that refuses it would.
 */
function database(options: { failCombined?: boolean } = {}) {
  const statements: string[] = [];
  const query = async (sql: string, values?: unknown[]) => {
    statements.push(sql);
    if (options.failCombined && sql.includes("json_agg"))
      throw new Error("json_agg refused by this test");
    const result = await postgres.query(sql, values);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };
  const db = new PostgresD1Database({
    query,
    connect: async () => ({ query, release() {} }),
  } as unknown as Pool) as D1Database;
  return { db, statements };
}

async function seedRestaurant(db: D1Database, tenant: string) {
  const run = (sql: string, ...values: unknown[]) =>
    db
      .prepare(sql)
      .bind(...values)
      .run();
  await run(
    `INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,
       active,payload_json,created_at,updated_at)
     VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)`,
    tenant,
    tenant,
    `${tenant} Ltd`,
    tenant,
    stamp,
    stamp,
  );
  await run(
    `INSERT INTO tenant_onboarding_profiles (tenant_id,country_code,created_by,created_at,updated_by,updated_at)
     VALUES (?,'KE','owner',?,'owner',?)`,
    tenant,
    stamp,
    stamp,
  );
  for (const [suffix, code, payload] of [
    ["main", "MAIN", '{"note":"quotes \\" and \\\\ survive"}'],
    ["annex", "ANNEX", "{}"],
  ] as const) {
    await run(
      `INSERT INTO branches (tenant_id,id,code,name,timezone,active,payload_json)
       VALUES (?,?,?,?,'Africa/Nairobi',1,?)`,
      tenant,
      `${tenant}-${suffix}`,
      code,
      `${tenant} ${suffix}`,
      payload,
    );
  }
  await run(
    `INSERT INTO stations (tenant_id,id,branch_id,code,name,station_type,active,payload_json)
     VALUES (?,?,?,'KITCHEN','Kitchen','KITCHEN',1,'{}')`,
    tenant,
    `${tenant}-kitchen`,
    `${tenant}-main`,
  );
  await run(
    `INSERT INTO payment_methods (tenant_id,id,code,category,active,payload_json)
     VALUES (?,?,'CASH','CASH',1,'{}')`,
    tenant,
    `${tenant}-cash`,
  );
  await run(
    `INSERT INTO roles (tenant_id,id,code,name,active,payload_json)
     VALUES (?,?,'MANAGER','Manager',1,'{}')`,
    tenant,
    `${tenant}-manager`,
  );
  for (const code of ["orders.create", "pos.access"]) {
    await run(
      "INSERT INTO role_permissions (tenant_id,role_id,permission_code) VALUES (?,?,?)",
      tenant,
      `${tenant}-manager`,
      code,
    );
  }
  await run(
    `INSERT INTO users (tenant_id,id,email,name,password_version,active,payload_json,created_at,updated_at)
     VALUES (?,?,?,'Amina',3,1,'{}',?,?)`,
    tenant,
    `${tenant}-amina`,
    `amina@${tenant}.example`,
    stamp,
    stamp,
  );
  await run(
    "INSERT INTO user_roles (tenant_id,user_id,role_id) VALUES (?,?,?)",
    tenant,
    `${tenant}-amina`,
    `${tenant}-manager`,
  );
  for (const suffix of ["main", "annex"]) {
    await run(
      "INSERT INTO user_branches (tenant_id,user_id,branch_id) VALUES (?,?,?)",
      tenant,
      `${tenant}-amina`,
      `${tenant}-${suffix}`,
    );
  }
  // The second branch is the primary one, so the primary-first order is visible.
  await run(
    `INSERT INTO user_primary_branches (tenant_id,user_id,branch_id,assigned_at)
     VALUES (?,?,?,?)`,
    tenant,
    `${tenant}-amina`,
    `${tenant}-annex`,
    stamp,
  );
  for (const [id, trust] of [
    ["till", "ACTIVE"],
    ["old-till", "REVOKED"],
  ] as const) {
    await run(
      `INSERT INTO hardware_devices (tenant_id,id,branch_id,device_type,name,trust_status,registered_at)
       VALUES (?,?,?,'POS_TERMINAL',?,?,?)`,
      tenant,
      `${tenant}-${id}`,
      `${tenant}-main`,
      id,
      trust,
      stamp,
    );
  }
  for (const [id, type] of [
    ["receipt", "RECEIPT"],
    ["logo", "RECEIPT_LOGO"],
  ] as const) {
    await run(
      `INSERT INTO document_templates (tenant_id,id,document_type,layout_version,active,payload_json)
       VALUES (?,?,?,'1',1,'{}')`,
      tenant,
      `${tenant}-${id}`,
      type,
    );
  }
}

function withoutClock(state: PlatformState) {
  return { ...state, updatedAt: "" };
}

describe("restaurant configuration on PostgreSQL", () => {
  it("reads every configuration table in one statement", async () => {
    const { db, statements } = database();
    const state = await loadTenantConfigurationState(db, {}, tenantId);

    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain("json_agg");

    expect(state.tenants.map((tenant) => tenant.id)).toEqual([tenantId]);
    expect(state.branches.map((branch) => branch.id).sort()).toEqual([
      `${tenantId}-annex`,
      `${tenantId}-main`,
    ]);
    expect(state.roles.map((role) => [role.id, [...role.permissions].sort()])).toEqual([
      [`${tenantId}-manager`, ["orders.create", "pos.access"]],
    ]);
    const [user] = state.users;
    expect(user?.id).toBe(`${tenantId}-amina`);
    expect(user?.roleIds).toEqual([`${tenantId}-manager`]);
    // Primary branch first, as the table-by-table read orders it.
    expect(user?.assignedBranchIds).toEqual([`${tenantId}-annex`, `${tenantId}-main`]);
    expect(user?.primaryBranchId).toBe(`${tenantId}-annex`);
    // Revoked devices and receipt logos stay out, and no other restaurant's rows come back.
    expect(state.devices.map((device) => device.id)).toEqual([`${tenantId}-till`]);
    expect(JSON.stringify(state)).not.toContain(otherTenantId);
    expect(JSON.stringify(state)).not.toContain(`${tenantId}-logo`);
  });

  it("builds the same configuration as the table-by-table read", async () => {
    const combined = await loadTenantConfigurationState(database().db, {}, tenantId);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const fallback = database({ failCombined: true });
      const perTable = await loadTenantConfigurationState(fallback.db, {}, tenantId);
      // The refused statement, then one query per table.
      expect(fallback.statements.length).toBeGreaterThan(20);
      expect(warn).toHaveBeenCalledOnce();
      expect(withoutClock(combined)).toEqual(withoutClock(perTable));
    } finally {
      warn.mockRestore();
    }
  });

  it("binds the restaurant to every table read", () => {
    const sql = tenantConfigurationStatement();
    const reads = sql.match(/FROM \(/g) ?? [];
    const placeholders = sql.match(/\?/g) ?? [];
    expect(reads.length).toBe(21);
    expect(placeholders.length).toBe(reads.length);
  });
});
