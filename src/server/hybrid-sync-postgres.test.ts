import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ServerActor } from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import { HYBRID_POLICY_KEY } from "@/hybrid/rollout-contract";
import { sha256Hex } from "@/hybrid/domain-events";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import { PostgresD1Database } from "@/server/database/postgres-database";
import {
  compileSqliteMigrationForPostgres,
  postgresCompatibilityPrelude,
} from "@/server/database/postgres-migration-compiler";
import { migrationFiles } from "@/server/database/sqlite-test-adapter";
import {
  acknowledgeEvents,
  authenticateSyncDevice,
  pruneSyncEventHistory,
  readDomainEvents,
  registerSyncDevice,
} from "./hybrid-sync-store";
import { confirmDeviceAuthority, grantBranchAuthority } from "./hybrid-authority-store";
import type { SyncDeviceContext } from "./hybrid-sync-store";

/**
 * The same flows as hybrid-sync-api.test.ts on the compiled PostgreSQL schema and the
 * production adapter (SERIALIZABLE batches, json_each/json_extract compatibility functions).
 */
describe("hybrid Phase 2 events and sync on compiled PostgreSQL", () => {
  let postgres: PGlite;
  let db: PostgresD1Database;
  const tenantId = "pg-tenant";
  const branchId = "pg-branch";
  const hardwareDeviceId = "pg-till";
  const policy = { minRetentionHours: 1, maxRetentionDays: 30, credentialDays: 90 };
  const actor: ServerActor = {
    id: "pg-manager",
    name: "Manager",
    tenantId,
    branchId,
    sessionId: "pg-session",
    roleIds: [],
    permissions: [permissions.deviceActivate, "orders.create", "orders.update"],
    assignedBranchIds: [branchId],
    assignedBranches: [{ id: branchId, name: branchId }],
    branchScope: { type: "BRANCH", branchId },
    branch: branchId,
    role: "Manager",
    authLevel: "FULL",
  };
  const order = (key: string) => ({
    actor,
    action: "upsertOrderDraft",
    payload: {
      draft: {
        tenantId,
        branchId,
        branch: branchId,
        customer: key,
        channel: "DINE_IN" as const,
        cashier: actor.id,
        lines: [
          {
            id: `line-${key}`,
            productId: "product-a",
            name: "Dish",
            category: "Food",
            quantity: 1,
            unitPrice: 1000,
            productionStation: "MAIN KITCHEN",
          },
        ],
      },
      targetStatus: "OPEN",
    },
    idempotencyKey: key,
    requestHash: `hash-${key}`,
    correlationId: `correlation-${key}`,
  });
  const scalar = async (sql: string, values: unknown[] = []) =>
    Number(Object.values((await postgres.query(sql, values)).rows[0] as object)[0]);

  beforeAll(async () => {
    postgres = new PGlite();
    await postgres.exec(postgresCompatibilityPrelude);
    for (const file of migrationFiles)
      await postgres.exec(
        compileSqliteMigrationForPostgres(
          readFileSync(resolve(process.cwd(), "migrations", file), "utf8"),
        ).sql,
      );
    const query = async (sql: string, values?: unknown[]) => {
      const result = await postgres.query(sql, values);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    };
    db = new PostgresD1Database({
      query,
      connect: async () => ({ query, release() {} }),
    } as unknown as Pool);
    const stamp = "2026-12-01T00:00:00.000Z";
    await postgres.query(
      `INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at)
       VALUES ($1,$1,$1,$1,'KES','Africa/Nairobi','en-KE',1,$2,$3,$3)`,
      [
        tenantId,
        JSON.stringify({
          id: tenantId,
          slug: tenantId,
          legalName: tenantId,
          tradingName: tenantId,
          active: true,
          defaultCurrency: "KES",
          timezone: "Africa/Nairobi",
          locale: "en-KE",
          countryCode: "KE",
          createdAt: stamp,
          updatedAt: stamp,
        }),
        stamp,
      ],
    );
    await postgres.query(
      `INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,lifecycle_state,payload_json)
       VALUES ($1,$2,$2,$2,'Africa/Nairobi',240,1,'ACTIVE',$3)`,
      [
        tenantId,
        branchId,
        JSON.stringify({
          id: branchId,
          tenantId,
          code: branchId,
          name: branchId,
          address: "",
          phone: "",
          email: "",
          active: true,
          metadata: {},
        }),
      ],
    );
    await postgres.query(
      `INSERT INTO hardware_devices (tenant_id,id,branch_id,device_type,name,trust_status,lifecycle_state,registered_at,payload_json)
       VALUES ($1,$2,$3,'POS_TERMINAL','Till','ACTIVE','ACTIVE',$4,'{}')`,
      [tenantId, hardwareDeviceId, branchId, stamp],
    );
    await postgres.query(
      "INSERT INTO users (tenant_id,id,email,name,password_version,active,payload_json,created_at,updated_at) VALUES ($1,$2,'m@test.local','Manager',1,1,'{}',$3,$3)",
      [tenantId, actor.id, stamp],
    );
    await hydrateSeededTenantsForTests(db, { SERAMET_DB: db });
  }, 120_000);

  afterAll(async () => {
    setConfigurationRepositoryForTests();
    await postgres?.close();
  });

  it("records nothing while capture is off and commits events atomically once it is on", async () => {
    const repository = new D1AuthoritativeTransactionRepository(db);
    await repository.commitMutation(order("pg-before"));
    expect(await scalar("SELECT COUNT(*) FROM domain_events")).toBe(0);

    await postgres.query(
      `INSERT INTO feature_flags (tenant_id,key,enabled,configuration_json,updated_by,updated_at)
       VALUES ($1,$2,1,$3,'admin',$4)`,
      [
        tenantId,
        HYBRID_POLICY_KEY,
        JSON.stringify({
          protocolVersion: 1,
          revision: 1,
          rules: [{ capability: "cloud-sync", enabled: true }],
        }),
        new Date().toISOString(),
      ],
    );
    const registered = await registerSyncDevice(
      db,
      actor,
      { hardwareDeviceId, registrationKey: "pg-registration-key-0001", protocolVersion: 1 },
      policy,
    );
    expect(registered.initialCheckpoint).toBe(0);

    const committed = await repository.commitMutation(order("pg-after"));
    const rows = (
      await postgres.query<{
        sequence: number;
        commit_revision: number;
        payload_json: string;
        payload_hash: string;
        branch_id: string | null;
      }>(
        "SELECT sequence, commit_revision, payload_json, payload_hash, branch_id FROM domain_events WHERE tenant_id=$1 ORDER BY sequence",
        [tenantId],
      )
    ).rows;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((row) => row.sequence)).toEqual(rows.map((_, index) => index + 1));
    expect(rows.every((row) => row.commit_revision === committed.revision)).toBe(true);
    for (const row of rows) expect(row.payload_hash).toBe(await sha256Hex(row.payload_json));
    expect(
      await scalar("SELECT event_sequence FROM tenant_state_read_models WHERE tenant_id=$1", [
        tenantId,
      ]),
    ).toBe(rows.length);

    // Retried command: no second set of events.
    await repository.commitMutation(order("pg-after"));
    expect(await scalar("SELECT COUNT(*) FROM domain_events")).toBe(rows.length);
    await expect(
      postgres.query("UPDATE domain_events SET command='x' WHERE tenant_id=$1", [tenantId]),
    ).rejects.toThrow(/immutable/);

    const device = await authenticateSyncDevice(db, registered.credential, policy);
    const page = await readDomainEvents(db, device, 0, 500);
    expect(page.events.map((event) => event.sequence)).toEqual(rows.map((row) => row.sequence));
    expect(page.nextCursor).toBe(rows.length);
    expect(
      (await acknowledgeEvents(db, device, { checkpoint: rows.length, failures: [], resolved: [] }))
        .checkpoint,
    ).toBe(rows.length);

    expect(
      (await pruneSyncEventHistory(db, policy, new Date(Date.now() + 3 * 86_400_000))).removed,
    ).toBe(rows.length);
    expect(await scalar("SELECT COUNT(*) FROM domain_events")).toBe(0);
  });

  it("Phase 4: fences cloud writers while a till holds the branch, on PostgreSQL", async () => {
    const repository = new D1AuthoritativeTransactionRepository(db);
    const deviceId = String(
      (
        await postgres.query<{ id: string }>("SELECT id FROM sync_devices WHERE tenant_id=$1", [
          tenantId,
        ])
      ).rows[0]!.id,
    );
    const granted = await grantBranchAuthority(db, actor, {
      branchId,
      deviceId,
      reason: "PostgreSQL fencing drill",
      expectedEpoch: 0,
      ingestRequested: async () => true,
    });
    expect(granted.epoch).toBe(1);
    expect(granted.mode).toBe("CLOUD");
    const localBranches = () =>
      scalar("SELECT COUNT(*) FROM hybrid_branch_authority WHERE tenant_id=$1 AND mode='LOCAL'", [
        tenantId,
      ]);
    // The grant waits for the till's confirmation: the cloud keeps selling, the epoch cannot write.
    expect(await localBranches()).toBe(0);
    await repository.commitMutation(order("pg-while-pending"));
    await expect(
      repository.commitMutation({
        ...order("pg-pending-holder"),
        hybridWriter: { deviceId, branchId, epoch: 1, uploadSequence: 1 },
      }),
    ).rejects.toMatchObject({ code: "HYBRID_WRITER_FENCED" });
    // The till confirms with the token it collected; only now is the branch handed over.
    const token = String(
      (
        await postgres.query<{ undelivered_token: string }>(
          "SELECT undelivered_token FROM hybrid_authority_epochs WHERE tenant_id=$1 AND epoch=1",
          [tenantId],
        )
      ).rows[0]!.undelivered_token,
    );
    const device = {
      tenantId,
      deviceId,
      branchId,
      hardwareDeviceId,
      ingestSequence: 0,
    } as unknown as SyncDeviceContext;
    await expect(
      confirmDeviceAuthority(db, device, { epoch: 1, fencingToken: token }),
    ).resolves.toMatchObject({ confirmed: true, mode: "LOCAL" });
    expect(await localBranches()).toBe(1);
    // A second grant against a stale epoch is refused (compare-and-set).
    await expect(
      grantBranchAuthority(db, actor, {
        branchId,
        deviceId,
        reason: "PostgreSQL fencing drill again",
        expectedEpoch: 0,
        ingestRequested: async () => true,
      }),
    ).rejects.toMatchObject({ code: expect.any(String) });

    const events = await scalar("SELECT COUNT(*) FROM domain_events");
    await expect(repository.commitMutation(order("pg-fenced"))).rejects.toMatchObject({
      code: "HYBRID_WRITER_FENCED",
    });
    expect(await scalar("SELECT COUNT(*) FROM domain_events")).toBe(events);

    // The holder of the epoch may write; a writer naming an older epoch may not.
    await repository.commitMutation({
      ...order("pg-holder"),
      hybridWriter: { deviceId, branchId, epoch: 1, uploadSequence: 1 },
    });
    expect(await scalar("SELECT COUNT(*) FROM domain_events")).toBeGreaterThan(events);
    await expect(
      repository.commitMutation({
        ...order("pg-stale"),
        hybridWriter: { deviceId, branchId, epoch: 2, uploadSequence: 2 },
      }),
    ).rejects.toMatchObject({ code: "HYBRID_WRITER_FENCED" });

    await postgres.query(
      "UPDATE hybrid_branch_authority SET mode='CLOUD' WHERE tenant_id=$1 AND branch_id=$2",
      [tenantId, branchId],
    );
    await repository.commitMutation(order("pg-cloud-again"));
  });
});
