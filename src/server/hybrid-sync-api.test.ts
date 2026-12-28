import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticateSerametRequest, type SerametEnv, type ServerActor } from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import { HYBRID_POLICY_KEY } from "@/hybrid/rollout-contract";
import { sha256Hex } from "@/hybrid/domain-events";
import { commandRecordsCheck } from "@/server/database/command-records";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import type { D1Database } from "@/server/database/d1";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { PosIdentityService } from "@/server/pos-auth-service";
import { handleHybridSyncApi } from "./hybrid-sync-api";
import { handleHybridRolloutApi } from "./hybrid-rollout-api";
import { pruneSyncEventHistory } from "./hybrid-sync-store";

vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

const tenantA = "tenant-a";
const tenantB = "tenant-b";
const branchA = "branch-a";
const branchA2 = "branch-a2";
const deviceA = "device-a";
const deviceA2 = "device-a2";
const deviceB = "device-b";
const base = "https://seramet.test/api/seramet/hybrid/sync/v1/";

// Test-side views of the JSON the API returns. Fields not listed are not read by assertions.
type SyncEvent = { sequence: number; branchId: string | null; [key: string]: unknown };
type ResponseBody = {
  [key: string]: unknown;
  code?: string;
  credential?: unknown;
  checkpoint?: number;
  head?: number;
  nextCursor?: number;
  resolved?: number;
  quarantined?: number[];
  events?: SyncEvent[];
  failures?: Array<{ sequence: number; status: string; attempts: number; nextRetryAt: string }>;
  devices?: Array<{ lag: number | null }>;
  stream?: { head: number; oldestUnacknowledgedAt: string | null };
};

let db: SqliteD1TestDatabase;
let env: SerametEnv;

function manager(tenantId = tenantA, branchId = branchA): ServerActor {
  return {
    id: `manager-${tenantId}`,
    name: "Manager",
    tenantId,
    branchId,
    sessionId: `session-${tenantId}`,
    roleIds: [],
    permissions: [permissions.deviceActivate, "orders.create", "orders.update", "payments.collect"],
    assignedBranchIds: [branchId],
    assignedBranches: [{ id: branchId, name: branchId }],
    branchScope: { type: "BRANCH", branchId },
    branch: branchId,
    role: "Manager",
    authLevel: "FULL",
  };
}

const asUser = (actor: ServerActor) =>
  vi.mocked(authenticateSerametRequest).mockResolvedValue(actor);

async function admin(path: string, method = "GET", body?: unknown) {
  const response = await handleHybridSyncApi(
    new Request(base + path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  );
  return { status: response!.status, body: (await response!.json()) as ResponseBody };
}

async function device(credential: string, path: string, method = "GET", body?: unknown) {
  const response = await handleHybridSyncApi(
    new Request(base + path, {
      method,
      headers: { authorization: `Bearer ${credential}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  );
  return { status: response!.status, body: (await response!.json()) as ResponseBody };
}

async function seed(tenantId: string, branches: Array<[string, string]>) {
  const stamp = "2026-12-01T00:00:00.000Z";
  await db
    .prepare(
      `INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at)
       VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,?,?,?)`,
    )
    .bind(
      tenantId,
      tenantId,
      tenantId,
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
      stamp,
    )
    .run();
  for (const [branchId, deviceId] of branches) {
    await db
      .prepare(
        `INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,lifecycle_state,payload_json)
         VALUES (?,?,?,?,'Africa/Nairobi',240,1,'ACTIVE',?)`,
      )
      .bind(
        tenantId,
        branchId,
        branchId,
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
      )
      .run();
    await db
      .prepare(
        `INSERT INTO hardware_devices (tenant_id,id,branch_id,device_type,name,trust_status,lifecycle_state,registered_at,payload_json)
         VALUES (?,?,?,'POS_TERMINAL','Till','ACTIVE','ACTIVE',?,'{}')`,
      )
      .bind(tenantId, deviceId, branchId, stamp)
      .run();
  }
  await db
    .prepare(
      "INSERT INTO users (tenant_id,id,email,name,password_version,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,1,1,'{}',?,?)",
    )
    .bind(tenantId, `manager-${tenantId}`, `${tenantId}@test.local`, "Manager", stamp, stamp)
    .run();
}

async function allowCloudSync(tenantId: string, rules: Array<Record<string, unknown>>) {
  await db
    .prepare(
      "INSERT INTO feature_flags (tenant_id,key,enabled,configuration_json,updated_by,updated_at) VALUES (?,?,1,?,?,?)",
    )
    .bind(
      tenantId,
      HYBRID_POLICY_KEY,
      JSON.stringify({ protocolVersion: 1, revision: 1, rules }),
      "platform-admin",
      new Date().toISOString(),
    )
    .run();
}

async function register(hardwareDeviceId = deviceA, key = `registration-${hardwareDeviceId}-0001`) {
  return admin("devices", "POST", {
    hardwareDeviceId,
    registrationKey: key,
    protocolVersion: 1,
    appVersion: "0.0.1-test",
  });
}

function order(label: string, branchId = branchA) {
  return {
    tenantId: tenantA,
    branchId,
    branch: branchId,
    customer: label,
    channel: "DINE_IN" as const,
    cashier: `manager-${tenantA}`,
    lines: [
      {
        id: `line-${label}`,
        productId: "product-a",
        name: "Dish",
        category: "Food",
        quantity: 1,
        unitPrice: 1000,
        productionStation: "MAIN KITCHEN",
      },
    ],
  };
}

function commitOrder(
  repository: D1AuthoritativeTransactionRepository,
  key: string,
  actor = manager(),
  branchId = branchA,
) {
  return repository.commitMutation({
    actor,
    action: "upsertOrderDraft",
    payload: { draft: order(key, branchId), targetStatus: "OPEN" },
    idempotencyKey: key,
    requestHash: `hash-${key}`,
    correlationId: `correlation-${key}`,
    deviceId: deviceA,
  });
}

const count = async (sql: string, ...values: unknown[]) =>
  Number(
    (
      await db
        .prepare(sql)
        .bind(...values)
        .first<{ n: number }>()
    )?.n ?? 0,
  );

describe.sequential("hybrid Phase 2 cloud event and sync foundation", () => {
  beforeEach(async () => {
    db = createMigratedTestDatabase();
    env = { SERAMET_DB: db, SERAMET_ENVIRONMENT: "production" };
    await seed(tenantA, [
      [branchA, deviceA],
      [branchA2, deviceA2],
    ]);
    await seed(tenantB, [["branch-b", deviceB]]);
    await hydrateSeededTenantsForTests(db, env);
    asUser(manager());
  });

  afterEach(() => {
    db.close();
    setConfigurationRepositoryForTests();
    vi.restoreAllMocks();
  });

  it("records no events and adds no statements for a restaurant without an installation", async () => {
    const repository = new D1AuthoritativeTransactionRepository(db);
    await commitOrder(repository, "cloud-only-order");
    expect(await count("SELECT COUNT(*) AS n FROM domain_events")).toBe(0);
    expect(
      await db
        .prepare(
          "SELECT event_capture, event_sequence FROM tenant_state_read_models WHERE tenant_id=?",
        )
        .bind(tenantA)
        .first(),
    ).toEqual({ event_capture: 0, event_sequence: 0 });
  });

  it("refuses registration unless the rollout policy enables cloud sync for that device", async () => {
    expect((await register()).body.code).toBe("POLICY_DISABLED");
    await allowCloudSync(tenantA, [
      { capability: "cloud-sync", branchId: branchA, deviceId: deviceA2, enabled: true },
    ]);
    expect((await register()).status).toBe(403);
    asUser({ ...manager(), permissions: ["orders.view"] });
    expect((await register()).status).toBe(403);
    asUser({ ...manager(), authLevel: "POS_PIN" });
    expect((await register()).status).toBe(403);
    expect(await count("SELECT COUNT(*) AS n FROM sync_devices")).toBe(0);
  });

  it("commits each changed record's event atomically, in order, once", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    const registered = await register();
    expect(registered.status).toBe(201);
    expect(registered.body).toMatchObject({ initialCheckpoint: 0, snapshotRequired: true });
    const credential = registered.body.credential as string;
    expect(credential).toMatch(/^ssd1\./);
    expect(
      await count("SELECT COUNT(*) AS n FROM sync_devices WHERE credential_hash = ?", credential),
    ).toBe(0);

    const repository = new D1AuthoritativeTransactionRepository(db);
    const first = await commitOrder(repository, "order-one");
    const events = await db
      .prepare(
        "SELECT sequence, event_type, commit_revision, causation_id, branch_id, payload_json, payload_hash FROM domain_events WHERE tenant_id=? ORDER BY sequence",
      )
      .bind(tenantA)
      .all<{
        sequence: number;
        event_type: string;
        commit_revision: number;
        causation_id: string;
        branch_id: string | null;
        payload_json: string;
        payload_hash: string;
      }>();
    const rows = events.results ?? [];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((row) => Number(row.sequence))).toEqual(rows.map((_, index) => index + 1));
    expect(rows.every((row) => Number(row.commit_revision) === first.revision)).toBe(true);
    expect(rows.every((row) => row.causation_id === "order-one")).toBe(true);
    expect(rows.map((row) => row.event_type)).toContain("pos.order.created");
    for (const row of rows) expect(row.payload_hash).toBe(await sha256Hex(row.payload_json));
    const head = await count(
      "SELECT event_sequence AS n FROM tenant_state_read_models WHERE tenant_id=?",
      tenantA,
    );
    expect(head).toBe(rows.length);

    // The same command retried (lost acknowledgement, second click) records nothing new.
    await commitOrder(repository, "order-one");
    expect(await count("SELECT COUNT(*) AS n FROM domain_events")).toBe(rows.length);
    // A reused key with a different request is refused, with no event.
    await expect(
      repository.commitMutation({
        actor: manager(),
        action: "upsertOrderDraft",
        payload: { draft: order("other"), targetStatus: "OPEN" },
        idempotencyKey: "order-one",
        requestHash: "different-hash",
        correlationId: "x",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await count("SELECT COUNT(*) AS n FROM domain_events")).toBe(rows.length);

    // A second commit continues the sequence without gaps.
    const second = await commitOrder(repository, "order-two");
    const after = await db
      .prepare(
        "SELECT sequence, commit_revision FROM domain_events WHERE tenant_id=? ORDER BY sequence",
      )
      .bind(tenantA)
      .all<{ sequence: number; commit_revision: number }>();
    const sequences = (after.results ?? []).map((row) => Number(row.sequence));
    expect(sequences).toEqual(sequences.map((_, index) => index + 1));
    expect(Number(after.results!.at(-1)!.commit_revision)).toBe(second.revision);
  });

  it("adds no database statement per sale while capture is off and exactly one while on", async () => {
    const statementsFor = async (key: string) => {
      let prepared = 0;
      const counting: D1Database = {
        provider: db.provider,
        batch: (statements) => db.batch(statements),
        prepare: (query) => {
          prepared += 1;
          return db.prepare(query);
        },
      };
      // The tests' own second run of each command reads the database too; count only the app's.
      const verify = commandRecordsCheck.verify;
      delete commandRecordsCheck.verify;
      try {
        await commitOrder(new D1AuthoritativeTransactionRepository(counting), key);
      } finally {
        if (verify) commandRecordsCheck.verify = verify;
      }
      return prepared;
    };
    // Warm the same code path once so both measured commits update an existing order set.
    await commitOrder(new D1AuthoritativeTransactionRepository(db), "warm-up");
    const off = await statementsFor("measure-off");
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    await register();
    const on = await statementsFor("measure-on");
    expect(on - off).toBe(1);
  });

  it("refuses a commit whose capture state changed after it was read, leaving nothing behind", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    const flipping: D1Database = {
      provider: db.provider,
      batch: (statements) => db.batch(statements),
      prepare: (query) => {
        const statement = db.prepare(query);
        if (!query.includes("SELECT revision, event_capture")) return statement;
        const bind = statement.bind.bind(statement);
        return {
          ...statement,
          bind: (...values: unknown[]) => {
            const bound = bind(...values);
            return {
              ...bound,
              first: async <T>() => {
                const value = await bound.first<T>();
                // Registration lands between the commit's read and its write.
                await db
                  .prepare(
                    `INSERT INTO tenant_state_read_models (tenant_id,schema_version,revision,payload_json,updated_by,updated_at,event_capture)
                     VALUES (?,3,0,'{}','x','x',1) ON CONFLICT(tenant_id) DO UPDATE SET event_capture=1`,
                  )
                  .bind(tenantA)
                  .run();
                return value;
              },
            };
          },
        };
      },
    };
    const repository = new D1AuthoritativeTransactionRepository(flipping);
    await expect(commitOrder(repository, "raced-order")).rejects.toMatchObject({ status: 409 });
    expect(
      await count("SELECT COUNT(*) AS n FROM mutation_commits WHERE idempotency_key='raced-order'"),
    ).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM domain_events")).toBe(0);
    // Retried after the change, the commit records its events.
    await commitOrder(new D1AuthoritativeTransactionRepository(db), "raced-order");
    expect(await count("SELECT COUNT(*) AS n FROM domain_events")).toBeGreaterThan(0);
  });

  it("serves events in bounded pages, acknowledges progress and reports status", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    const credential = (await register()).body.credential as string;
    const repository = new D1AuthoritativeTransactionRepository(db);
    for (const key of ["p-1", "p-2", "p-3"]) await commitOrder(repository, key);
    const head = await count(
      "SELECT event_sequence AS n FROM tenant_state_read_models WHERE tenant_id=?",
      tenantA,
    );

    const page = await device(credential, "events?after=0&limit=2");
    expect(page.status).toBe(200);
    expect(page.body.events).toHaveLength(2);
    expect(page.body).toMatchObject({ hasMore: true, nextCursor: 2, pollAfterMs: 0, head });
    const rest = await device(credential, `events?after=${page.body.nextCursor}&limit=500`);
    expect(rest.body).toMatchObject({ hasMore: false, nextCursor: head });
    const all = [...page.body.events!, ...rest.body.events!];
    expect(all.map((event) => event.sequence)).toEqual(
      Array.from({ length: head }, (_, index) => index + 1),
    );
    expect(all[0]).not.toHaveProperty("actorId");

    const idle = await device(credential, `events?after=${head}&idle=3`);
    expect(idle.body).toMatchObject({ events: [], hasMore: false, pollAfterMs: 40_000 });

    expect((await device(credential, "ack", "POST", { checkpoint: head + 1 })).body.code).toBe(
      "CURSOR_AHEAD",
    );
    expect((await device(credential, "ack", "POST", { checkpoint: head })).body.checkpoint).toBe(
      head,
    );
    // An older, repeated acknowledgement never moves the checkpoint back.
    expect((await device(credential, "ack", "POST", { checkpoint: 1 })).body.checkpoint).toBe(head);
    const status = await device(credential, "status");
    expect(status.body).toMatchObject({ checkpoint: head, head, lag: 0, captureEnabled: true });
    expect(typeof status.body.configurationRevision).toBe("number");

    expect((await device(credential, `events?after=${head + 5}`)).body.code).toBe("CURSOR_AHEAD");
    expect((await device(credential, "events?after=abc")).status).toBe(400);
    expect((await device(credential, "events?limit=501")).status).toBe(400);
  });

  it("isolates restaurants and branches and rejects missing, unknown or browser credentials", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    await allowCloudSync(tenantB, [{ capability: "cloud-sync", enabled: true }]);
    const credentialA = (await register()).body.credential as string;
    asUser({ ...manager(tenantA, branchA2) });
    const credentialA2 = (await register(deviceA2)).body.credential as string;
    asUser(manager(tenantB, "branch-b"));
    const credentialB = (await register(deviceB)).body.credential as string;
    // A tenant cannot enroll another tenant's device, whatever it sends.
    expect((await register(deviceA, "registration-cross-tenant-1")).status).toBe(404);

    const branchOneActor = manager();
    const repository = new D1AuthoritativeTransactionRepository(db);
    await commitOrder(repository, "branch-one-order", branchOneActor);

    const seenByA = (await device(credentialA, "events?after=0")).body.events as SyncEvent[];
    const seenByA2 = (await device(credentialA2, "events?after=0")).body.events as SyncEvent[];
    const seenByB = (await device(credentialB, "events?after=0")).body.events as SyncEvent[];
    expect(seenByA.length).toBeGreaterThan(0);
    expect(seenByA.every((event) => event.branchId === branchA || event.branchId === null)).toBe(
      true,
    );
    expect(seenByA2.some((event) => event.branchId === branchA)).toBe(false);
    expect(seenByB).toEqual([]);

    expect((await device("ssd1." + "x".repeat(43), "status")).body.code).toBe("CREDENTIAL_INVALID");
    const none = await handleHybridSyncApi(new Request(base + "status"), env);
    expect(none!.status).toBe(401);
    const cookie = await handleHybridSyncApi(
      new Request(base + "status", { headers: { cookie: "seramet_device=abc" } }),
      env,
    );
    expect(cookie!.status).toBe(401);
  });

  it("retries failed events with backoff, quarantines them and keeps them retained", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    const credential = (await register()).body.credential as string;
    await commitOrder(new D1AuthoritativeTransactionRepository(db), "failing-order");
    const head = await count(
      "SELECT event_sequence AS n FROM tenant_state_read_models WHERE tenant_id=?",
      tenantA,
    );
    const failure = { checkpoint: head, failures: [{ sequence: 1, code: "PROJECTION_FAILED" }] };
    for (let attempt = 1; attempt < 5; attempt += 1) {
      const result = await device(credential, "ack", "POST", failure);
      expect(result.body.quarantined).toEqual([]);
    }
    const retrying = (await device(credential, "status")).body.failures![0]!;
    expect(retrying).toMatchObject({ sequence: 1, status: "RETRYING", attempts: 4 });
    expect(Date.parse(retrying.nextRetryAt)).toBeGreaterThan(Date.now());
    expect((await device(credential, "ack", "POST", failure)).body.quarantined).toEqual([1]);
    expect(
      (
        await device(credential, "ack", "POST", {
          checkpoint: head,
          failures: [{ sequence: head + 9, code: "X1" }],
        })
      ).body.code,
    ).toBe("CURSOR_AHEAD");

    // Everything is acknowledged, but the quarantined event stays until someone resolves it.
    const future = new Date(Date.now() + 10 * 86_400_000);
    await pruneSyncEventHistory(
      db,
      { minRetentionHours: 1, maxRetentionDays: 30, credentialDays: 90 },
      future,
    );
    expect(await count("SELECT COUNT(*) AS n FROM domain_events WHERE sequence = 1")).toBe(1);
    const deviceId = (await db.prepare("SELECT id FROM sync_devices").first<{ id: string }>())!.id;
    expect(
      (await admin(`devices/${deviceId}/failures/resolve`, "POST", { sequences: [1] })).body
        .resolved,
    ).toBe(1);
    await pruneSyncEventHistory(
      db,
      { minRetentionHours: 1, maxRetentionDays: 30, credentialDays: 90 },
      future,
    );
    expect(await count("SELECT COUNT(*) AS n FROM domain_events")).toBe(0);
  });

  it("replays retained events without repeating any business transaction and resynchronises", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    const credential = (await register()).body.credential as string;
    const repository = new D1AuthoritativeTransactionRepository(db);
    await commitOrder(repository, "replay-one");
    await commitOrder(repository, "replay-two");
    const head = await count(
      "SELECT event_sequence AS n FROM tenant_state_read_models WHERE tenant_id=?",
      tenantA,
    );
    await device(credential, "ack", "POST", { checkpoint: head });
    const commitsBefore = await count("SELECT COUNT(*) AS n FROM mutation_commits");
    const stateBefore = await repository.loadState(tenantA);

    expect((await device(credential, "replay", "POST", { fromSequence: 1 })).body.checkpoint).toBe(
      0,
    );
    const replayed = (await device(credential, "events?after=0&limit=500")).body
      .events as SyncEvent[];
    expect(replayed).toHaveLength(head);
    expect(await count("SELECT COUNT(*) AS n FROM mutation_commits")).toBe(commitsBefore);
    expect(await repository.loadState(tenantA)).toEqual(stateBefore);
    expect(
      await count("SELECT COUNT(*) AS n FROM audit_events WHERE action='HYBRID_SYNC_REPLAY'"),
    ).toBe(1);

    // Pruned history: the old cursor is refused and the installation resynchronises.
    await device(credential, "ack", "POST", { checkpoint: head });
    await pruneSyncEventHistory(
      db,
      { minRetentionHours: 1, maxRetentionDays: 30, credentialDays: 90 },
      new Date(Date.now() + 2 * 86_400_000),
    );
    await commitOrder(repository, "replay-three");
    const stale = await device(credential, "events?after=0");
    expect(stale.status).toBe(410);
    expect(stale.body.code).toBe("RESYNC_REQUIRED");
    expect((await device(credential, "replay", "POST", { fromSequence: 1 })).status).toBe(410);
    const resync = await device(credential, "resync", "POST");
    expect(resync.body).toMatchObject({ snapshotRequired: true });
    expect(resync.body.checkpoint).toBe(resync.body.head);
  });

  it("keeps unacknowledged events for an offline installation until the maximum age", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    const credential = (await register()).body.credential as string;
    await commitOrder(new D1AuthoritativeTransactionRepository(db), "offline-order");
    const total = await count("SELECT COUNT(*) AS n FROM domain_events");
    const policy = { minRetentionHours: 1, maxRetentionDays: 30, credentialDays: 90 };
    await pruneSyncEventHistory(db, policy, new Date(Date.now() + 20 * 86_400_000));
    expect(await count("SELECT COUNT(*) AS n FROM domain_events")).toBe(total);
    await pruneSyncEventHistory(db, policy, new Date(Date.now() + 31 * 86_400_000));
    expect(await count("SELECT COUNT(*) AS n FROM domain_events")).toBe(0);
    expect((await device(credential, "events?after=0")).body.code).toBe("RESYNC_REQUIRED");
  });

  it("rotates credentials in two phases, expires them and refuses revoked installations", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    const original = (await register()).body.credential as string;
    const rotated = (await device(original, "credentials/rotate", "POST")).body
      .credential as string;
    // Until the new credential is used, the old one keeps working (a lost response is safe).
    expect((await device(original, "status")).status).toBe(200);
    expect(((await device(rotated, "status")).body.credential as { version: number }).version).toBe(
      2,
    );
    expect((await device(original, "status")).body.code).toBe("CREDENTIAL_INVALID");

    await db
      .prepare("UPDATE sync_devices SET credential_expires_at = ?")
      .bind(new Date(Date.now() - 1_000).toISOString())
      .run();
    expect((await device(rotated, "status")).body.code).toBe("CREDENTIAL_EXPIRED");
    await db
      .prepare("UPDATE sync_devices SET credential_expires_at = ?")
      .bind(new Date(Date.now() + 86_400_000).toISOString())
      .run();

    // Rollout switched off: refused at once, with no other change needed.
    await db.prepare("UPDATE feature_flags SET enabled = 0").run();
    expect((await device(rotated, "status")).body.code).toBe("POLICY_DISABLED");
    await db.prepare("UPDATE feature_flags SET enabled = 1").run();

    const deviceId = (await db.prepare("SELECT id FROM sync_devices").first<{ id: string }>())!.id;
    expect(
      (await admin(`devices/${deviceId}/revoke`, "POST", { reason: "Lost laptop" })).status,
    ).toBe(200);
    expect((await device(rotated, "status")).body.code).toBe("DEVICE_REVOKED");
    expect(
      await count(
        "SELECT event_capture AS n FROM tenant_state_read_models WHERE tenant_id=?",
        tenantA,
      ),
    ).toBe(0);
    expect((await admin(`devices/${deviceId}/revoke`, "POST", { reason: "Again" })).status).toBe(
      409,
    );
  });

  it("revokes the sync enrollment when its hardware device is revoked", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    const credential = (await register()).body.credential as string;
    await new PosIdentityService(db).revokeDevice(manager(), deviceA, "Stolen till");
    expect((await device(credential, "status")).body.code).toBe("DEVICE_REVOKED");
    expect(
      await count(
        "SELECT event_capture AS n FROM tenant_state_read_models WHERE tenant_id=?",
        tenantA,
      ),
    ).toBe(0);
  });

  it("makes registration retry-safe and refuses an unrelated reuse of its key", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    const first = await register(deviceA, "registration-key-shared-1");
    const retry = await register(deviceA, "registration-key-shared-1");
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ deviceId: first.body.deviceId, replayed: true });
    expect((await device(first.body.credential as string, "status")).body.code).toBe(
      "CREDENTIAL_INVALID",
    );
    expect((await device(retry.body.credential as string, "status")).status).toBe(200);
    // Once the installation has connected, the key can no longer mint credentials.
    expect((await register(deviceA, "registration-key-shared-1")).body.code).toBe(
      "REGISTRATION_KEY_REUSED",
    );
    asUser({ ...manager(), assignedBranchIds: [branchA, branchA2], branchScope: { type: "ALL" } });
    expect((await register(deviceA2, "registration-key-shared-1")).body.code).toBe(
      "REGISTRATION_KEY_REUSED",
    );
    expect((await register(deviceA, "registration-key-second-01")).body.code).toBe(
      "ALREADY_ENROLLED",
    );
    expect(await count("SELECT COUNT(*) AS n FROM sync_devices")).toBe(1);
  });

  it("never serves a stored event that fails its integrity check", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    const credential = (await register()).body.credential as string;
    await commitOrder(new D1AuthoritativeTransactionRepository(db), "integrity-order");
    await expect(
      db.prepare("UPDATE domain_events SET payload_json = '{}' WHERE sequence = 1").run(),
    ).rejects.toThrow(/immutable/);
    await db.prepare("DELETE FROM domain_events WHERE sequence = 1").run();
    await db
      .prepare(
        `INSERT INTO domain_events (tenant_id,sequence,id,branch_id,event_type,schema_version,aggregate_type,aggregate_id,aggregate_version,commit_revision,command,correlation_id,causation_id,actor_id,device_id,occurred_at,payload_json,payload_hash)
         VALUES (?,1,?,?,'pos.order.created',1,'pos.order','tampered',1,1,'x','x','x','x',NULL,?,'{"change":"created"}',?)`,
      )
      .bind(tenantA, crypto.randomUUID(), branchA, new Date().toISOString(), "0".repeat(64))
      .run();
    const response = await device(credential, "events?after=0");
    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({ code: "EVENT_INTEGRITY_FAILED", sequence: 1 });
  });

  it("shows stream health, lag and failures to managers of the branch only", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    await register();
    await commitOrder(new D1AuthoritativeTransactionRepository(db), "monitor-order");
    const monitor = await admin("monitor");
    expect(monitor.body.stream).toMatchObject({ captureEnabled: true, oldestRetained: 1 });
    expect(monitor.body.devices![0]!.lag).toBe(monitor.body.stream!.head);
    expect(monitor.body.stream!.oldestUnacknowledgedAt).toEqual(expect.any(String));
    asUser(manager(tenantA, branchA2));
    expect((await admin("devices")).body.devices).toEqual([]);
    asUser({ ...manager(), permissions: [permissions.reportsView] });
    expect((await admin("monitor")).status).toBe(403);
  });

  it("reports cloud sync as effective in hybrid status once the policy requests it", async () => {
    await allowCloudSync(tenantA, [{ capability: "cloud-sync", enabled: true }]);
    asUser({ ...manager(), deviceId: deviceA });
    const response = await handleHybridRolloutApi(
      new Request("https://seramet.test/api/seramet/hybrid/status"),
      env,
    );
    const status = (await response!.json()) as {
      mode: string;
      capabilities: Array<{ capability: string; requested: boolean; effective: boolean }>;
    };
    expect(status.mode).toBe("cloud");
    expect(status.capabilities.find((entry) => entry.capability === "cloud-sync")).toMatchObject({
      requested: true,
      effective: true,
    });
    expect(status.capabilities.find((entry) => entry.capability === "offline-sales")).toMatchObject(
      {
        effective: false,
      },
    );
  });
});
