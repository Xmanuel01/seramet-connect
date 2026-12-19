import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { authenticateSerametRequest, type ServerActor } from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import { PostgresD1Database } from "@/server/database/postgres-database";
import {
  compileSqliteMigrationForPostgres,
  postgresCompatibilityPrelude,
} from "@/server/database/postgres-migration-compiler";
import { migrationFiles } from "@/server/database/sqlite-test-adapter";
import { handleHybridRolloutApi } from "./hybrid-rollout-api";

vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

describe("hybrid rollout on compiled PostgreSQL schema and production adapter", () => {
  let postgres: PGlite;
  let db: PostgresD1Database;
  const tenantId = "postgres-test-tenant";
  const branchId = "postgres-test-branch";
  const actor: ServerActor = {
    id: "platform-test-admin",
    tenantId,
    branchId,
    name: "Test administrator",
    roleIds: [],
    permissions: [permissions.platformTenantsProvision],
    assignedBranchIds: [branchId],
    assignedBranches: [{ id: branchId, name: branchId }],
    branchScope: { type: "BRANCH", branchId },
    branch: branchId,
    role: "Admin",
    authLevel: "FULL",
  };
  const call = (path: string, method: string, body?: unknown) =>
    handleHybridRolloutApi(
      new Request("https://seramet.test/api/seramet/" + path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      { SERAMET_DB: db, SERAMET_PLATFORM_ADMINS: tenantId + ":" + actor.id },
    );
  const target = "platform/hybrid/rollout?tenantId=" + tenantId;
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
    const query = async (sql: string, values?: unknown[]) => {
      const result = await postgres.query(sql, values);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    };
    db = new PostgresD1Database({
      query,
      connect: async () => ({ query, release() {} }),
    } as unknown as Pool);
    await db
      .prepare(
        "INSERT INTO tenants(id,slug,legal_name,trading_name,default_currency,timezone,locale,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .bind(
        tenantId,
        tenantId,
        tenantId,
        tenantId,
        "KES",
        "Africa/Nairobi",
        "en-KE",
        "2026-01-01",
        "2026-01-01",
      )
      .run();
    await db
      .prepare("INSERT INTO branches(tenant_id,id,code,name,timezone) VALUES (?,?,?,?,?)")
      .bind(tenantId, branchId, branchId, branchId, "Africa/Nairobi")
      .run();
    vi.mocked(authenticateSerametRequest).mockResolvedValue(actor);
  }, 120_000);
  afterAll(async () => {
    await postgres?.close();
  });
  it("commits policy and audit in the PostgreSQL transaction, rejects stale update and disables", async () => {
    const input = {
      expectedRevision: 0,
      enabled: true,
      rules: [{ capability: "companion", branchId, enabled: true }],
      reason: "Controlled test rollout",
    };
    expect(await (await call(target, "PUT", input))!.json()).toMatchObject({
      enabled: true,
      policy: { revision: 1 },
    });
    expect(await (await call("hybrid/status", "GET"))!.json()).toMatchObject({
      mode: "cloud",
      revision: 1,
    });
    await expect(call(target, "PUT", input)).rejects.toMatchObject({ status: 409 });
    expect(
      await (await call(target, "PUT", {
        ...input,
        expectedRevision: 1,
        enabled: false,
        rules: [],
      }))!.json(),
    ).toMatchObject({ enabled: false, policy: { revision: 2 } });
    const audit = await postgres.query(
      "SELECT action,reason FROM audit_events WHERE tenant_id=$1",
      [tenantId],
    );
    expect(audit.rows).toHaveLength(2);
    expect(audit.rows).toEqual(
      Array.from({ length: 2 }, () => ({ action: "HYBRID_ROLLOUT_CHANGED", reason: input.reason })),
    );
  });
  it("resets a corrupt record through the PostgreSQL adapter with compare-and-set and audit", async () => {
    await postgres.query(
      "UPDATE feature_flags SET configuration_json='not json',enabled=1 WHERE tenant_id=$1 AND key='hybrid.rollout.v1'",
      [tenantId],
    );
    await expect(call("hybrid/status", "GET")).rejects.toMatchObject({ status: 503 });
    const reset = {
      expectedRevision: 0,
      enabled: false,
      rules: [],
      reason: "Reset corrupt record",
    };
    expect(await (await call(target, "PUT", reset))!.json()).toMatchObject({
      enabled: false,
      policy: { revision: 1, rules: [] },
    });
    const audit = await postgres.query(
      "SELECT COUNT(*)::int n FROM audit_events WHERE tenant_id=$1 AND action='HYBRID_ROLLOUT_RESET'",
      [tenantId],
    );
    expect(audit.rows).toEqual([{ n: 1 }]);
    expect(await (await call("hybrid/status", "GET"))!.json()).toMatchObject({ mode: "cloud" });
  });
});
