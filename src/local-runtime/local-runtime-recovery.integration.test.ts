import { CURRENT_SCHEMA_VERSION } from "@/server/database/schema-version";
import { bootstrapVerified } from "@/testing/verified-bootstrap";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import {
  configureTransactionRecordIdNamespace,
  type TransactionState,
} from "@/lib/transaction-engine";
import { handleHybridSyncApi } from "@/server/hybrid-sync-api";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { createLocalCore, CREDENTIAL_SECRET, type LocalCore } from "@/local-runtime/core";
import { createBackup, restoreBackup, verifyBackupFile } from "@/local-runtime/backup";
import {
  DatabaseCorruptionError,
  LocalSqliteDatabase,
  migrateLocalDatabase,
} from "@/local-runtime/database";
import { acquireInstanceLock, InstanceLockError } from "@/local-runtime/instance-lock";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { createSecretStore } from "@/local-runtime/secret-store";
import { SyncClient } from "@/local-runtime/sync-client";
import {
  CLOUD_URL,
  createCloudFixture,
  type CloudFixture,
} from "@/testing/local-runtime-cloud-fixture";

vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

let cloud: CloudFixture;
let core: LocalCore;
let directory: string;

function openCore(overrides: Record<string, unknown> = {}) {
  const paths = resolveRuntimePaths(directory);
  return createLocalCore({
    config: parseRuntimeConfig({ environment: "test", cloudBaseUrl: CLOUD_URL, ...overrides }),
    paths,
    logger: silentLogger,
    migrationsDirectory: resolve(process.cwd(), "migrations"),
    fetch: cloud.fetch,
    secrets: createSecretStore(paths.secrets, { protection: "file-permissions" }),
  });
}

async function bootstrap() {
  return bootstrapVerified(core, {
    database: core.database,
    client: core.cloudClient(CLOUD_URL)!,
    cloudBaseUrl: CLOUD_URL,
    logger: silentLogger,
  });
}

const line = (name: string, unitPrice: number, quantity = 1) => ({
  id: `line-${randomUUID().slice(0, 8)}`,
  productId: `menu-${name.toLowerCase()}`,
  name,
  category: "Food",
  quantity,
  unitPrice,
  productionStation: "KITCHEN",
});

function draft(branchId: string, cashier: string, lines = [line("PILAU", 800)]) {
  return {
    tenantId: cloud.tenantId,
    branchId,
    branch: branchId,
    customer: "Walk-in",
    channel: "TAKEAWAY",
    cashier,
    lines,
  };
}

async function localOrder(token?: string) {
  const session =
    token ?? (await core.auth.signInWithPin({ userId: "user-amina", pin: "4826" })).token;
  const actor = core.auth.authenticate(session);
  return core.transactions.execute({
    actor,
    action: "upsertAndSendKitchen",
    payload: { draft: draft(cloud.branchId, actor.id) },
    idempotencyKey: `command:${randomUUID()}`,
  });
}

async function cloudOrder(branchId: string, key = randomUUID()) {
  configureTransactionRecordIdNamespace(undefined);
  return cloud.cloudRepository.commitMutation({
    actor: { ...cloud.manager, branchId, branchScope: { type: "BRANCH", branchId } },
    action: "upsertAndSendKitchen",
    payload: { draft: draft(branchId, "user-peter") },
    idempotencyKey: `cloud-${key}`,
    requestHash: `cloud-${key}`,
    correlationId: `cloud-${key}`,
  });
}

beforeEach(async () => {
  cloud = await createCloudFixture();
  directory = mkdtempSync(join(tmpdir(), "seramet-runtime-recovery-"));
  core = openCore();
  core.secrets.set(CREDENTIAL_SECRET, cloud.credential);
});

afterEach(() => {
  try {
    core?.close();
  } catch {
    // Already closed by the test.
  }
  cloud?.close();
  rmSync(directory, { recursive: true, force: true });
  configureTransactionRecordIdNamespace(undefined);
  setConfigurationRepositoryForTests();
});

describe("cloud snapshot endpoints", () => {
  const call = async (path: string, init: RequestInit = {}, credential = cloud.credential) => {
    const response = await handleHybridSyncApi(
      new Request(`${CLOUD_URL}/api/seramet/hybrid/sync/v1/${path}`, {
        ...init,
        headers: { authorization: `Bearer ${credential}`, ...(init.headers ?? {}) },
      }),
      cloud.env,
    );
    return { status: response!.status, body: (await response!.json()) as Record<string, unknown> };
  };

  it("serves only the enrolled branch, without secrets or contact details, page by page", async () => {
    await cloudOrder(cloud.otherBranchId);
    await cloudOrder(cloud.branchId);
    expect(
      (await call("snapshot/manifest", {}, "ssd1.invalid-credential-xxxxxxxxxxxxxxxx")).status,
    ).toBe(401);
    const manifest = await call("snapshot/manifest");
    expect(manifest.status).toBe(200);
    expect(manifest.body["branchId"]).toBe(cloud.branchId);
    const counts = Object.fromEntries(
      (manifest.body["tables"] as Array<{ name: string; rowCount: number }>).map((t) => [
        t.name,
        t.rowCount,
      ]),
    );
    expect(counts["branches"]).toBe(1);
    expect(counts["users"]).toBe(2);
    expect(counts["stations"]).toBe(1);
    const users = await call("snapshot/table?name=users&limit=1");
    expect(users.body["rows"]).toHaveLength(1);
    expect(users.body["hasMore"]).toBe(true);
    expect((users.body["rows"] as Array<Record<string, unknown>>)[0]!["email"]).toBeNull();
    const rest = await call(
      `snapshot/table?name=users&cursor=${encodeURIComponent(String(users.body["nextCursor"]))}`,
    );
    expect(rest.body["rows"]).toHaveLength(1);
    expect(rest.body["hasMore"]).toBe(false);
    expect((await call("snapshot/table?name=tenant_onboarding_profiles")).status).toBe(404);
    expect((await call("snapshot/table?name=users;drop")).status).toBe(400);
    const records = await call("snapshot/records");
    const ids = (
      records.body["records"] as Array<{ entityType: string; branchId: string | null }>
    ).filter((record) => record.entityType === "state:orders");
    expect(ids).toHaveLength(1);
    expect(ids.every((record) => record.branchId === cloud.branchId)).toBe(true);
    const other = (await cloud.cloudRepository.loadState(cloud.tenantId)).orders.find(
      (order) => order.branchId === cloud.otherBranchId,
    )!;
    const byKey = await call("snapshot/records/by-key", {
      method: "POST",
      body: JSON.stringify({ refs: [{ entityType: "state:orders", entityId: other.id }] }),
    });
    expect(byKey.body["records"]).toHaveLength(0);
  });
});

describe("inbound synchronisation", () => {
  it("applies cloud changes durably before acknowledging, once, and resumes after an outage", async () => {
    // Capture is switched on by enrollment, so cloud commits from now on produce events.
    await bootstrap();
    const client = new SyncClient(core, core.cloudClient()!);
    const first = await cloudOrder(cloud.branchId);
    await cloudOrder(cloud.otherBranchId);
    const outcome = await client.syncOnce();
    expect(outcome.kind).toBe("applied");
    const order = first.state.orders.find((row) => row.branchId === cloud.branchId)!;
    const local = await core.transactions.repository.loadState(cloud.tenantId);
    expect(local.orders.map((row) => row.id)).toContain(order.id);
    // The other branch's order never reaches this till.
    expect(local.orders.every((row) => row.branchId === cloud.branchId)).toBe(true);
    const checkpoint = core.database.get<{ inbound_checkpoint: number }>(
      "SELECT inbound_checkpoint FROM local_sync_state",
    )!;
    const cloudCheckpoint = await cloud.db
      .prepare(
        "SELECT checkpoint_sequence AS checkpoint FROM sync_devices WHERE tenant_id=? AND id=?",
      )
      .bind(cloud.tenantId, cloud.installationId)
      .first<{ checkpoint: number }>();
    expect(cloudCheckpoint!.checkpoint).toBe(checkpoint.inbound_checkpoint);
    // Re-running is harmless.
    const again = await client.syncOnce();
    expect(again).toMatchObject({ kind: "applied", events: 0 });
    // Outage: classified as offline, no state lost; resumes afterwards.
    cloud.network.offline = true;
    await cloudOrder(cloud.branchId).catch(() => undefined);
    const offline = await client.syncOnce();
    expect(offline.kind).toBe("offline");
    cloud.network.offline = false;
    const resumed = await client.syncOnce();
    expect(resumed.kind).toBe("applied");
    const events = core.database.all<{ outcome: string }>(
      "SELECT outcome FROM local_inbound_events",
    );
    expect(new Set(events.map((event) => event.outcome))).toEqual(new Set(["APPLIED"]));
  });

  it("does not acknowledge a page whose local application failed", async () => {
    await bootstrap();
    const client = new SyncClient(core, core.cloudClient()!);
    await cloudOrder(cloud.branchId);
    const before = await cloud.db
      .prepare(
        "SELECT checkpoint_sequence AS checkpoint FROM sync_devices WHERE tenant_id=? AND id=?",
      )
      .bind(cloud.tenantId, cloud.installationId)
      .first<{ checkpoint: number }>();
    // Simulate a local write failure (for example a full disk) during application.
    core.database.sqlite.exec(
      "CREATE TRIGGER fail_inbound BEFORE INSERT ON local_inbound_events BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const failed = await client.syncOnce();
    expect(failed.kind).toBe("refused");
    const after = await cloud.db
      .prepare(
        "SELECT checkpoint_sequence AS checkpoint FROM sync_devices WHERE tenant_id=? AND id=?",
      )
      .bind(cloud.tenantId, cloud.installationId)
      .first<{ checkpoint: number }>();
    expect(after!.checkpoint).toBe(before!.checkpoint);
    expect((await core.transactions.repository.loadState(cloud.tenantId)).orders).toHaveLength(0);
    core.database.sqlite.exec("DROP TRIGGER fail_inbound");
    expect((await client.syncOnce()).kind).toBe("applied");
    expect((await core.transactions.repository.loadState(cloud.tenantId)).orders).toHaveLength(1);
  });

  it("removes staff the cloud removed and signs them out after a configuration change", async () => {
    await bootstrap();
    const client = new SyncClient(core, core.cloudClient()!);
    const session = await core.auth.signInWithPin({ userId: "user-amina", pin: "4826" });
    await cloud.db
      .prepare("UPDATE users SET active=0 WHERE tenant_id=? AND id='user-amina'")
      .bind(cloud.tenantId)
      .run();
    await cloud.db
      .prepare(
        "INSERT INTO configuration_revisions (scope, revision, updated_at) VALUES (?, 5, ?) ON CONFLICT(scope) DO UPDATE SET revision=revision+1",
      )
      .bind(`tenant:${cloud.tenantId}`, new Date().toISOString())
      .run();
    const status = await core.cloudClient()!.request("GET", "status");
    expect(Number(status["configurationRevision"])).toBeGreaterThan(0);
    expect((await client.syncOnce()).kind).toBe("applied");
    expect(() => core.auth.authenticate(session.token)).toThrow();
    await expect(
      core.auth.signInWithPin({ userId: "user-amina", pin: "4826" }),
    ).rejects.toMatchObject({ code: "SIGN_IN_FAILED" });
  });
  it("replaces a changed role after a configuration change instead of keeping the old one", async () => {
    await bootstrap();
    const client = new SyncClient(core, core.cloudClient()!);
    const rolesOf = (userId: string) =>
      core.database
        .all<{ role_id: string }>(
          "SELECT role_id FROM user_roles WHERE tenant_id=? AND user_id=? ORDER BY role_id",
          cloud.tenantId,
          userId,
        )
        .map((row) => row.role_id);
    expect(rolesOf("user-peter")).toEqual(["role-supervisor"]);
    await cloud.db
      .prepare(
        "UPDATE user_roles SET role_id='role-cashier' WHERE tenant_id=? AND user_id='user-peter'",
      )
      .bind(cloud.tenantId)
      .run();
    await cloud.db
      .prepare(
        "INSERT INTO configuration_revisions (scope, revision, updated_at) VALUES (?, 5, ?) ON CONFLICT(scope) DO UPDATE SET revision=revision+1",
      )
      .bind(`tenant:${cloud.tenantId}`, new Date().toISOString())
      .run();
    expect((await client.syncOnce()).kind).toBe("applied");
    expect(rolesOf("user-peter")).toEqual(["role-cashier"]);
    expect(rolesOf("user-amina")).toEqual(["role-cashier"]);
    // Staff of another branch stay off this till.
    expect(rolesOf("user-eli")).toEqual([]);
  });
});

describe("hub reads", () => {
  it("hides staff pay from a cashier, as the cloud does", async () => {
    await bootstrap();
    const real = await core.transactions.repository.loadState(cloud.tenantId);
    const installation = core.transactions.installation();
    vi.spyOn(core.transactions.repository, "loadState").mockResolvedValue({
      ...real,
      employees: [
        {
          id: "employee-pay",
          tenantId: cloud.tenantId,
          branchId: installation.branch_id,
          name: "Pay check",
          role: "Employee",
          department: "Kitchen",
          branch: "Branch",
          shift: "Day",
          netMonthlyPay: 30000,
          monthlyWorkDays: 26,
          standardDailyHours: 8,
          active: true,
        },
      ],
    });
    const cashier = await core.auth.signInWithPin({ userId: "user-amina", pin: "4826" });
    const supervisor = await core.auth.signInWithPin({ userId: "user-peter", pin: "7391" });
    const asCashier = await core.transactions.readState(core.auth.authenticate(cashier.token));
    const asSupervisor = await core.transactions.readState(
      core.auth.authenticate(supervisor.token),
    );
    expect(asCashier.state.employees.map((row) => row.netMonthlyPay)).toEqual([0]);
    expect(asSupervisor.state.employees.map((row) => row.netMonthlyPay)).toEqual([30000]);
  });
});

describe("offline sign-in", () => {
  beforeEach(async () => {
    await bootstrap();
  });

  it("locks a person after repeated wrong PINs and never reveals who exists", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1)
      await expect(
        core.auth.signInWithPin({ userId: "user-amina", pin: "0000" }),
      ).rejects.toMatchObject({ code: "SIGN_IN_FAILED" });
    await expect(
      core.auth.signInWithPin({ userId: "user-amina", pin: "4826" }),
    ).rejects.toMatchObject({ code: "SIGN_IN_LOCKED" });
    await expect(core.auth.signInWithPin({ userId: "nobody", pin: "1234" })).rejects.toMatchObject({
      code: "SIGN_IN_FAILED",
    });
    // Staff of another branch are not on this till.
    await expect(
      core.auth.signInWithPin({ userId: "user-eli", pin: "5173" }),
    ).rejects.toMatchObject({ code: "SIGN_IN_FAILED" });
    expect(core.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM local_sessions")!.n).toBe(0);
    // Only hashes are stored.
    const stored = readFileSync(core.paths.database).toString("latin1");
    expect(stored.includes("4826")).toBe(false);
  });

  it("keeps PIN verifiers sealed at rest and seals plain rows from an older version once", async () => {
    type Verifier = { salt_base64: string; hash_base64: string };
    const sealed = core.database.all<Verifier>(
      "SELECT salt_base64, hash_base64 FROM employee_pin_credentials WHERE tenant_id=?",
      cloud.tenantId,
    );
    expect(sealed.length).toBeGreaterThan(0);
    for (const row of sealed) {
      expect(row.salt_base64).toMatch(/^enc:v1:/);
      expect(row.hash_base64).toMatch(/^enc:v1:/);
    }
    const plain = (await cloud.db
      .prepare(
        "SELECT salt_base64, hash_base64 FROM employee_pin_credentials WHERE tenant_id=? AND user_id=?",
      )
      .bind(cloud.tenantId, "user-amina")
      .first<Verifier>())!;
    const file = readFileSync(core.paths.database).toString("latin1");
    expect(file.includes(plain.hash_base64)).toBe(false);
    // A plain verifier written into the file (as an older version stored it) is never used...
    core.database.run(
      "UPDATE employee_pin_credentials SET salt_base64=?, hash_base64=? WHERE tenant_id=? AND user_id=?",
      plain.salt_base64,
      plain.hash_base64,
      cloud.tenantId,
      "user-amina",
    );
    await expect(
      core.auth.signInWithPin({ userId: "user-amina", pin: "4826" }),
    ).rejects.toMatchObject({ code: "SIGN_IN_FAILED" });
    // ...and is sealed in place at the next start, after which the PIN works again.
    core.close();
    core = openCore();
    const upgraded = core.database.get<Verifier>(
      "SELECT salt_base64, hash_base64 FROM employee_pin_credentials WHERE tenant_id=? AND user_id=?",
      cloud.tenantId,
      "user-amina",
    )!;
    expect(upgraded.hash_base64).toMatch(/^enc:v1:/);
    expect(upgraded.salt_base64).toMatch(/^enc:v1:/);
    const session = await core.auth.signInWithPin({ userId: "user-amina", pin: "4826" });
    expect(session.token).toEqual(expect.any(String));
  });

  it("refuses sign-in and sessions once the offline authorisation period has passed", async () => {
    const session = await core.auth.signInWithPin({ userId: "user-amina", pin: "4826" });
    const later = new Date(Date.now() + 73 * 3_600_000);
    // The cloud last confirmed this person's access more than 72 hours ago.
    core.database.run(
      "UPDATE local_staff_authorisation SET verified_at=?",
      new Date(Date.now() - 73 * 3_600_000).toISOString(),
    );
    expect(() => core.auth.authenticate(session.token)).toThrow(/confirm/);
    await expect(
      core.auth.signInWithPin({ userId: "user-amina", pin: "4826" }),
    ).rejects.toMatchObject({
      code: "OFFLINE_AUTHORISATION_EXPIRED",
    });
    // Idle and old sessions end.
    core.database.run(
      "UPDATE local_staff_authorisation SET verified_at=?",
      new Date().toISOString(),
    );
    expect(() => core.auth.authenticate(session.token, new Date(Date.now() + 31 * 60_000))).toThrow(
      /session ended/,
    );
    expect(() => core.auth.authenticate(session.token, later)).toThrow(/session ended/);
  });

  it("requires a recent online confirmation for sensitive steps", async () => {
    core.authority.grant({ actorId: "user-peter", reason: "Certification" });
    const placed = await localOrder();
    core.database.run(
      "UPDATE local_staff_authorisation SET verified_at=?",
      new Date(Date.now() - 13 * 3_600_000).toISOString(),
    );
    const actor = core.auth.actorFor("user-peter");
    await expect(
      core.transactions.execute({
        actor,
        action: "cancelOrder",
        payload: { orderId: placed.state.orders[0]!.id, input: { reason: "Wrong table" } },
        idempotencyKey: `command:${randomUUID()}`,
      }),
    ).rejects.toMatchObject({ code: "ONLINE_VERIFICATION_REQUIRED" });
  });
});

describe("transaction authority", () => {
  it("fails a commit made under a stale grant and leaves nothing behind", async () => {
    await bootstrap();
    core.authority.grant({ actorId: "user-peter", reason: "Certification" });
    const stale = core.authority.current();
    core.authority.suspend({ actorId: "user-peter", reason: "Network partition drill" });
    core.authority.grant({ actorId: "user-peter", reason: "New epoch" });
    // Simulate a request that read the old grant just before it changed.
    core.authority.requireLocalAuthority = () => stale as typeof stale & { fencingToken: string };
    await expect(localOrder()).rejects.toMatchObject({ code: "LOCAL_WRITE_AUTHORITY_CHANGED" });
    expect((await core.transactions.repository.loadState(cloud.tenantId)).orders).toHaveLength(0);
    expect(
      core.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM local_outbound_commands")!.n,
    ).toBe(0);
    expect(core.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM mutation_commits")!.n).toBe(
      0,
    );
  });

  it("refuses new work when the disk is nearly full", async () => {
    core.close();
    core = openCore({
      database: {
        busyTimeoutMs: 5_000,
        statementCacheSize: 256,
        minimumFreeBytes: Number.MAX_SAFE_INTEGER,
      },
    });
    await bootstrap();
    core.authority.grant({ actorId: "user-peter", reason: "Certification" });
    await expect(localOrder()).rejects.toMatchObject({ code: "INSUFFICIENT_DISK_SPACE" });
  });
});

describe("backup and restore", () => {
  it("restores a verified backup without reissuing numbers and without silently losing later sales", async () => {
    await bootstrap();
    core.authority.grant({ actorId: "user-peter", reason: "Certification" });
    const first = await localOrder();
    const backup = await createBackup(core, "test");
    expect(backup.outboundHighWater).toBe(1);
    const later = await localOrder();
    const laterId = later.state.orders.find(
      (order) => !first.state.orders.some((row) => row.id === order.id),
    )!.id;
    const backupPath = join(core.paths.backups, backup.fileName);
    expect(verifyBackupFile(backupPath, core.secrets, core.paths.backups).ok).toBe(true);
    // A damaged file is detected.
    const damaged = join(core.paths.backups, "damaged.srmbak");
    const bytes = readFileSync(backupPath);
    bytes[bytes.length - 40] = bytes[bytes.length - 40]! ^ 0xff;
    writeFileSync(damaged, bytes);
    expect(() => verifyBackupFile(damaged, core.secrets, core.paths.backups)).toThrow(/damaged/);
    core.close();
    expect(() =>
      restoreBackup({
        databasePath: core.paths.database,
        backupPath,
        secrets: core.secrets,
        scratchDirectory: core.paths.backups,
      }),
    ).toThrow(/newer than this backup/);
    const restored = restoreBackup({
      databasePath: core.paths.database,
      backupPath,
      secrets: core.secrets,
      scratchDirectory: core.paths.backups,
      acceptLossOfLaterTransactions: true,
    });
    expect(restored.lostTransactions).toBe(1);
    core = openCore();
    expect(core.authority.current().mode).toBe("SUSPENDED");
    core.authority.grant({ actorId: "user-peter", reason: "Reviewed after restore" });
    const next = await localOrder();
    const nextId = next.state.orders.find(
      (order) => !first.state.orders.some((row) => row.id === order.id),
    )!.id;
    expect(nextId).not.toBe(laterId);
    expect(nextId.split("-")[1]).not.toBe(laterId.split("-")[1]);
  });
});

describe("database start-up safety", () => {
  it("rolls back an interrupted migration and completes it on the next start", () => {
    const migrations = join(directory, "migrations");
    mkdirSync(migrations);
    for (const file of readdirSync(resolve(process.cwd(), "migrations")).filter((name) =>
      name.endsWith(".sql"),
    ))
      copyFileSync(resolve(process.cwd(), "migrations", file), join(migrations, file));
    const broken = readdirSync(migrations).filter((name) => name.startsWith("0010"))[0]!;
    const original = readFileSync(join(migrations, broken), "utf8");
    writeFileSync(join(migrations, broken), `${original}\nTHIS IS NOT SQL;`);
    const path = join(directory, "migrate.sqlite");
    const database = new LocalSqliteDatabase(path, { busyTimeoutMs: 1000, statementCacheSize: 32 });
    expect(() => migrateLocalDatabase(database, migrations)).toThrow();
    const version = database.get<{ v: number }>(
      "SELECT MAX(version) AS v FROM schema_migrations",
    )!.v;
    expect(version).toBe(9);
    writeFileSync(join(migrations, broken), original);
    const report = migrateLocalDatabase(database, migrations);
    expect(report.cloudSchemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(report.appliedCloud[0]).toBe(10);
    database.close();
  });

  it("refuses to open a corrupt database", () => {
    const path = join(directory, "corrupt.sqlite");
    const database = new LocalSqliteDatabase(path, { busyTimeoutMs: 1000, statementCacheSize: 32 });
    database.sqlite.exec(
      "PRAGMA journal_mode=DELETE; CREATE TABLE t(x); INSERT INTO t VALUES (1);",
    );
    database.close();
    const bytes = readFileSync(path);
    bytes.fill(0x41, 100, 4096);
    writeFileSync(path, bytes);
    expect(() =>
      createLocalCore({
        config: parseRuntimeConfig({ environment: "test" }),
        paths: { ...resolveRuntimePaths(directory), database: path },
        logger: silentLogger,
        migrationsDirectory: resolve(process.cwd(), "migrations"),
      }),
    ).toThrow();
    void DatabaseCorruptionError;
  });

  it("allows one runtime per data directory and recovers a stale lock", () => {
    const path = join(directory, "lock-test.lock");
    const held = acquireInstanceLock(path);
    expect(() => acquireInstanceLock(path)).toThrow(InstanceLockError);
    held.release();
    writeFileSync(path, JSON.stringify({ pid: 2_147_483_000 }));
    const recovered = acquireInstanceLock(path);
    expect(recovered.recoveredStalePid).toBe(2_147_483_000);
    recovered.release();
  });
});

describe("record identity", () => {
  it("gives local records an installation namespace and leaves cloud identifiers unchanged", async () => {
    await bootstrap();
    core.authority.grant({ actorId: "user-peter", reason: "Certification" });
    const local = await localOrder();
    const cloudPlaced = await cloudOrder(cloud.branchId);
    const localId = local.state.orders[0]!.id;
    const cloudId = cloudPlaced.state.orders[0]!.id;
    expect(localId).toMatch(/^ORD-L[0-9A-Z]{7}-00001$/);
    expect(cloudId).toBe("ORD-00001");
    const namespace = core.installation()!.record_namespace;
    expect(localId).toContain(namespace);
    // Bills from both writers stay distinct too.
    const state: TransactionState = local.state;
    expect(state.orders.every((order) => order.id !== cloudId)).toBe(true);
  });
});
