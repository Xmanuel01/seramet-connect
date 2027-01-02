import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SerametEnv } from "@/lib/seramet-auth";
import type { D1Database } from "@/server/database/d1";
import { PostgresD1Database } from "@/server/database/postgres-database";
import {
  compileSqliteMigrationForPostgres,
  postgresCompatibilityPrelude,
} from "@/server/database/postgres-migration-compiler";
import {
  createMigratedTestDatabase,
  migrationFiles,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import {
  DAILY_SUMMARY_QUIET_MS,
  QUIET_RECALCULATION_MAX_AGE_MS,
  QUIET_RESTAURANT_AFTER_MS,
  changeDrivenRecalculationTypes,
  findTenantsNeedingRecalculation,
  findTenantsWithSweepWork,
  probedSweepJobTypes,
  PHOTO_SEARCHES_PER_MINUTE,
  scheduleDurableWork,
  type SerametWorkerMessage,
} from "@/server/workers";

// Two restaurants: one with nothing going on, one with some of everything.
const idle = "sweep-idle";
const busy = "sweep-busy";
const branch = "sweep-branch";
// 08:03 UTC: no hourly or daily job is due, and it isn't a five-minute summary check.
const at = new Date("2026-11-11T08:03:00.000Z");
const minutesFrom = (minutes: number) => new Date(at.getTime() + minutes * 60_000).toISOString();

async function seedTenants(db: D1Database) {
  for (const id of [idle, busy]) {
    await db
      .prepare(
        `INSERT INTO tenants
          (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at)
         VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)`,
      )
      .bind(id, id, id, id, minutesFrom(-600), minutesFrom(-600))
      .run();
  }
}

function record(db: D1Database, entityType: string, id: string, status: string, payload: object) {
  return db
    .prepare(
      `INSERT INTO authoritative_records
        (tenant_id,entity_type,entity_id,status,payload_json,version,created_at,updated_at)
       VALUES (?,?,?,?,?,1,?,?)`,
    )
    .bind(busy, entityType, id, status, JSON.stringify(payload), minutesFrom(-60), minutesFrom(-60))
    .run();
}

function reservation(db: D1Database, id: string, startsAt: string, updatedAt: string) {
  return db
    .prepare(
      `INSERT INTO reservations
        (tenant_id,id,branch_id,guest_name,contact_email,party_size,starts_at,ends_at,business_date,
         status,source,confirmation_state,manage_token_hash,idempotency_key,created_by,created_at,updated_at)
       VALUES (?,?,?,'Guest','guest@example.test',2,?,?,'2026-11-12','CONFIRMED','WEB','NOT_REQUIRED',?,?,
               'guest',?,?)`,
    )
    .bind(
      busy,
      id,
      branch,
      startsAt,
      new Date(Date.parse(startsAt) + 7_200_000).toISOString(),
      `manage-${id}`,
      `reservation-${id}`,
      updatedAt,
      updatedAt,
    )
    .run();
}

function notificationEvent(db: D1Database, id: string, key: string, status: string) {
  return db
    .prepare(
      `INSERT INTO guest_notification_events
        (tenant_id,id,branch_id,purpose,channel,template_key,destination_hash,source_type,source_id,
         status,attempts,idempotency_key,scheduled_at,created_at,updated_at)
       VALUES (?,?,?,'RESERVATION_CONFIRMATION','EMAIL','reservation-confirmation','hash',
               'RESERVATION',?,?,0,?,?,?,?)`,
    )
    .bind(busy, id, branch, id, status, key, minutesFrom(-1), minutesFrom(-1), minutesFrom(-1))
    .run();
}

/** Work for each probed sweep at the busy restaurant only. */
async function seedBusyWork(db: D1Database) {
  await record(db, "state:orders", "held-order", "HELD", {
    id: "held-order",
    status: "HELD",
    externalSource: { scheduledReleaseAt: minutesFrom(30) },
  });
  await record(db, "payments:intents", "waiting-prompt", "AWAITING_CUSTOMER", {
    id: "waiting-prompt",
  });
  await db
    .prepare(
      `INSERT INTO integration_outbox
        (tenant_id,id,connection_id,event_type,resource_type,resource_id,payload_json,idempotency_key,
         correlation_id,status,attempt_count,next_attempt_at,created_at,updated_at)
       VALUES (?,'due-outbox','connection','ORDER_UPDATED','ORDER','order','{}','due-outbox','c',
               'RETRY_PENDING',1,?,?,?)`,
    )
    .bind(busy, minutesFrom(-1), minutesFrom(-10), minutesFrom(-10))
    .run();
  await db
    .prepare(
      `INSERT INTO campaigns
        (tenant_id,id,name,status,objective,segment_id,channels_json,schedule_at,template_body,
         created_by,created_at,updated_at)
       VALUES (?,'due-campaign','Weekend','SCHEDULED','RETENTION','segment','["EMAIL"]',?,'Hi',
               'owner',?,?)`,
    )
    .bind(busy, minutesFrom(-1), minutesFrom(-60), minutesFrom(-60))
    .run();
  await db
    .prepare(
      `INSERT INTO guest_sessions
        (tenant_id,id,branch_id,session_type,token_hash,status,channel_code,expires_at,last_seen_at,created_at)
       VALUES (?,'expired-session',?,'WEB','token-hash','ACTIVE','WEB',?,?,?)`,
    )
    .bind(busy, branch, minutesFrom(-1), minutesFrom(-30), minutesFrom(-60))
    .run();
  // Confirmed a minute ago and not yet sent a confirmation.
  await reservation(db, "new-booking", minutesFrom(3 * 24 * 60), minutesFrom(-1));
  // A delivery-app store linked on a working connection.
  await db
    .prepare(
      `INSERT INTO provider_connections
        (tenant_id,id,branch_id,provider_id,environment,status,payload_json,created_at,updated_at)
       VALUES (?,'app-connection',NULL,'provider','SANDBOX','CONFIGURED','{}',?,?)`,
    )
    .bind(busy, minutesFrom(-60), minutesFrom(-60))
    .run();
  await db
    .prepare(
      `INSERT INTO provider_mappings (tenant_id,id,branch_id,connection_id,provider_id,resource_type,internal_id,external_id,status,sync_status,metadata_json,created_at,updated_at)
       VALUES (?,'app-store',?,'app-connection','provider','STORE',?,'external-store','MAPPED','SYNCED','{}',?,?)`,
    )
    .bind(busy, branch, branch, minutesFrom(-60), minutesFrom(-60))
    .run();
}

async function sweepTenants(db: D1Database, options?: { dailySummary?: boolean }) {
  const work = await findTenantsWithSweepWork(db, at, options);
  return Object.fromEntries(
    probedSweepJobTypes.map((type) => [type, [idle, busy].filter((id) => work[type].has(id))]),
  );
}

describe("frequent sweeps write a job only when there is work", () => {
  let db: SqliteD1TestDatabase;
  let sent: SerametWorkerMessage[];
  let env: SerametEnv;
  const jobs = async (tenantId: string) =>
    (
      await db
        .prepare("SELECT job_type FROM worker_jobs WHERE tenant_id=? ORDER BY job_type")
        .bind(tenantId)
        .all<{ job_type: string }>()
    ).results?.map((row) => row.job_type) ?? [];

  beforeEach(async () => {
    db = createMigratedTestDatabase();
    // The rows reference catalogue and provider data these checks never read.
    db.sqlite.exec("PRAGMA foreign_keys = OFF");
    await seedTenants(db);
    sent = [];
    env = {
      SERAMET_DB: db,
      SERAMET_ENVIRONMENT: "test",
      SERAMET_WORK_QUEUE: {
        async send(body) {
          sent.push(body as SerametWorkerMessage);
        },
      },
    };
  });
  afterEach(() => db.close());

  it("writes no job row for a restaurant with nothing to do", async () => {
    expect(await scheduleDurableWork(env, at)).toEqual({ queued: 0 });
    expect(await jobs(idle)).toEqual([]);
    expect(await jobs(busy)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("schedules each sweep only for the restaurant that has its work, once per minute", async () => {
    await seedBusyWork(db);
    await scheduleDurableWork(env, at);
    expect(await jobs(idle)).toEqual([]);
    expect(await jobs(busy)).toEqual([
      "CRM_CAMPAIGN_DISPATCH",
      "GUEST_LIFECYCLE_MAINTENANCE",
      "GUEST_NOTIFICATION_DISPATCH",
      "INTEGRATION_OUTBOX_RECOVERY",
      "PAYMENT_PROMPT_STATUS_CHECK",
      "SCHEDULED_ORDER_RELEASE",
    ]);
    expect(sent.filter((message) => message.tenantId === busy)).toHaveLength(6);
    // The per-minute idempotency key still stops a repeated run from duplicating work.
    await scheduleDurableWork(env, at);
    expect(await jobs(busy)).toHaveLength(6);
  });

  it("still re-sends a sweep job waiting to retry after its work is gone", async () => {
    await db
      .prepare(
        `INSERT INTO worker_jobs
          (tenant_id,id,job_type,payload_json,idempotency_key,correlation_id,status,attempt_count,
           max_attempts,scheduled_at,created_at,updated_at)
         VALUES (?,'retrying','INTEGRATION_OUTBOX_RECOVERY','{}','retrying','c','RETRY_PENDING',1,8,?,?,?)`,
      )
      .bind(busy, minutesFrom(-1), minutesFrom(-5), minutesFrom(-1))
      .run();
    await scheduleDurableWork(env, at);
    expect(sent).toEqual([expect.objectContaining({ tenantId: busy, jobId: "retrying" })]);
  });

  it("keeps hundreds of waiting photo searches from holding up other work", async () => {
    const insert = (id: string, type: string, scheduled: string, status = "RETRY_PENDING") =>
      db
        .prepare(
          `INSERT INTO worker_jobs
            (tenant_id,id,job_type,payload_json,idempotency_key,correlation_id,status,attempt_count,
             max_attempts,lease_expires_at,scheduled_at,created_at,updated_at)
           VALUES (?,?,?,'{}',?,'c',?,1,8,?,?,?,?)`,
        )
        .bind(busy, id, type, id, status, minutesFrom(-1), scheduled, scheduled, scheduled)
        .run();
    for (let index = 0; index < 600; index += 1)
      await insert(`photo-${index}`, "MENU_IMAGE_SEARCH", minutesFrom(-600 + index / 10));
    await insert("photo-interrupted", "MENU_IMAGE_SEARCH", minutesFrom(-900), "RUNNING");
    await insert("finance", "MANAGEMENT_INTELLIGENCE_RECALCULATION", minutesFrom(-1), "PENDING");

    await scheduleDurableWork(env, at);

    const ids = sent.map((message) => (message.kind === "worker-job" ? message.jobId : ""));
    expect(ids).toEqual(["finance", "photo-interrupted", "photo-0", "photo-1", "photo-2"]);
    expect(ids).toHaveLength(1 + PHOTO_SEARCHES_PER_MINUTE);
  });

  it("checks each sweep's own condition", async () => {
    await seedBusyWork(db);
    expect(await sweepTenants(db)).toMatchObject({
      SCHEDULED_ORDER_RELEASE: [busy],
      PAYMENT_PROMPT_STATUS_CHECK: [busy],
      DAILY_SUMMARY_DISPATCH: [],
    });
    // A held order nobody scheduled, a settled prompt, a paused campaign: nothing to do.
    await db.exec(`UPDATE authoritative_records SET payload_json='{"id":"held-order","status":"HELD"}'
      WHERE entity_type='state:orders';
      UPDATE authoritative_records SET status='SUCCEEDED' WHERE entity_type='payments:intents';
      UPDATE campaigns SET status='PAUSED';
      UPDATE integration_outbox SET next_attempt_at='${minutesFrom(5)}';
      UPDATE guest_sessions SET expires_at='${minutesFrom(5)}';
      UPDATE provider_connections SET status='DISABLED' WHERE id='app-connection'`);
    // The new booking's confirmation and (early, as the job creates it) reminder exist.
    await notificationEvent(db, "confirmation", "reservation-confirmation:new-booking", "SENT");
    await notificationEvent(
      db,
      "early-reminder",
      `reservation-reminder:new-booking:${minutesFrom(3 * 24 * 60)}`,
      "SENT",
    );
    // Stays in the reminder window for two hours, but its reminder was already created.
    const tomorrow = minutesFrom(24 * 60);
    await reservation(db, "tomorrow", tomorrow, minutesFrom(-600));
    await notificationEvent(db, "confirm-2", "reservation-confirmation:tomorrow", "SENT");
    await notificationEvent(db, "remind-2", `reservation-reminder:tomorrow:${tomorrow}`, "SENT");
    expect(await sweepTenants(db)).toEqual(
      Object.fromEntries(probedSweepJobTypes.map((type) => [type, []])),
    );
    // A due notification only counts when a provider can send it.
    await notificationEvent(db, "queued", "queued-key", "QUEUED");
    expect((await sweepTenants(db)).GUEST_NOTIFICATION_DISPATCH).toEqual([]);
    await db
      .prepare(
        `INSERT INTO communication_provider_configs
          (tenant_id,id,provider_key,display_name,status,created_by,created_at,updated_at)
         VALUES (?,'provider','email','Email','CONFIGURED','owner',?,?)`,
      )
      .bind(busy, minutesFrom(-60), minutesFrom(-60))
      .run();
    expect((await sweepTenants(db)).GUEST_NOTIFICATION_DISPATCH).toEqual([busy]);
  });

  it.each(["ITEM", "MODIFIER", "STORE"])(
    "schedules %s restoration without a held order and recovers pending publication",
    async (resource) => {
      const key = resource === "STORE" ? "storeOverride" : "availabilityOverride";
      const deadline = resource === "STORE" ? "resumeAt" : "restoreAt";
      await db
        .prepare(
          `INSERT INTO provider_mappings (tenant_id,id,branch_id,connection_id,provider_id,resource_type,internal_id,external_id,status,sync_status,metadata_json,created_at,updated_at)
      VALUES (?,'timer',?,'connection','provider',?,'item','external','MAPPED','SYNCED',?,?,?)`,
        )
        .bind(
          busy,
          branch,
          resource,
          JSON.stringify({
            metadata: {
              [key]: { version: "v1", [deadline]: minutesFrom(-1) },
            },
          }),
          minutesFrom(-5),
          minutesFrom(-5),
        )
        .run();
      expect((await sweepTenants(db)).SCHEDULED_ORDER_RELEASE).toEqual([busy]);
      await db
        .prepare(
          "UPDATE provider_mappings SET metadata_json = ?, sync_status = 'PENDING' WHERE id = 'timer'",
        )
        .bind(JSON.stringify({ metadata: { [key]: { version: "v2" } } }))
        .run();
      expect((await sweepTenants(db)).SCHEDULED_ORDER_RELEASE).toEqual([busy]);
      await db.exec("UPDATE provider_mappings SET sync_status = 'SYNCED' WHERE id = 'timer'");
      expect((await sweepTenants(db)).SCHEDULED_ORDER_RELEASE).toEqual([]);
    },
  );

  it.each([
    ["ITEM", "priceOverride", "confirmedPriceVersion"],
    ["ORDER", "readyTimeOverride", "confirmedReadyVersion"],
  ] as const)(
    "recovers unconfirmed %s edits even without an outbox row",
    async (type, key, confirmed) => {
      const metadata = { [key]: { version: "v2" }, [confirmed]: "v1" };
      await db
        .prepare(
          `INSERT INTO provider_mappings (tenant_id,id,branch_id,connection_id,provider_id,resource_type,internal_id,external_id,status,sync_status,metadata_json,created_at,updated_at)
       VALUES (?,'edit',?,'connection','provider',?,'item','external','MAPPED','SYNCED',?,?,?)`,
        )
        .bind(busy, branch, type, JSON.stringify({ metadata }), minutesFrom(-5), minutesFrom(-5))
        .run();
      expect((await sweepTenants(db)).SCHEDULED_ORDER_RELEASE).toEqual([busy]);
      await db
        .prepare("UPDATE provider_mappings SET metadata_json=? WHERE id='edit'")
        .bind(JSON.stringify({ metadata: { ...metadata, [confirmed]: "v2" } }))
        .run();
      expect((await sweepTenants(db)).SCHEDULED_ORDER_RELEASE).toEqual([]);
    },
  );

  it("wakes up for a failed dish change only when it is due to be sent again", async () => {
    await db
      .prepare(
        `INSERT INTO provider_mappings (tenant_id,id,branch_id,connection_id,provider_id,resource_type,internal_id,external_id,status,sync_status,metadata_json,created_at,updated_at)
      VALUES (?,'dish',?,'connection','provider','ITEM','item','external','MAPPED','FAILED','{}',?,?)`,
      )
      .bind(busy, branch, minutesFrom(-5), minutesFrom(-5))
      .run();
    const wakes = async (document: object) => {
      await db
        .prepare("UPDATE provider_mappings SET metadata_json=? WHERE id='dish'")
        .bind(JSON.stringify(document))
        .run();
      return (await sweepTenants(db)).SCHEDULED_ORDER_RELEASE;
    };
    const availabilityOverride = { version: "v1", available: true };
    const resend = (at?: string) => ({
      lastError: "Provider rate limit reached",
      metadata: { availabilityOverride, availabilityResend: { version: "v1", count: 1, at } },
    });
    expect(await wakes(resend(minutesFrom(-1)))).toEqual([busy]);
    expect(await wakes(resend(minutesFrom(10)))).toEqual([]);
    expect(await wakes(resend())).toEqual([]);
    // Failed before resends were kept.
    expect(
      await wakes({ lastError: "Provider rate limit reached", metadata: { availabilityOverride } }),
    ).toEqual([busy]);
    expect(
      await wakes({ lastError: "Provider returned HTTP 400", metadata: { availabilityOverride } }),
    ).toEqual([]);
  });

  it("checks the end-of-day summary only for restaurants with recipients", async () => {
    await record(db, "payments:closingPolicies", "empty", "", { recipientUserIds: [] });
    expect((await sweepTenants(db, { dailySummary: true })).DAILY_SUMMARY_DISPATCH).toEqual([]);
    await record(db, "payments:closingPolicies", "chosen", "", { recipientUserIds: ["manager"] });
    expect((await sweepTenants(db, { dailySummary: true })).DAILY_SUMMARY_DISPATCH).toEqual([busy]);
    // 08:02 is a summary minute.
    await scheduleDurableWork(env, new Date("2026-11-11T08:02:00.000Z"));
    expect(await jobs(busy)).toEqual(["DAILY_SUMMARY_DISPATCH"]);
    expect(await jobs(idle)).toEqual([]);
  });

  it("asks the database three times on an idle minute", async () => {
    let statements = 0;
    const counting: D1Database = {
      ...db,
      prepare: (sql: string) => {
        statements += 1;
        return db.prepare(sql);
      },
      batch: (list) => db.batch(list),
      exec: (sql) => db.exec(sql),
    } as D1Database;
    await scheduleDurableWork({ ...env, SERAMET_DB: counting }, at);
    // Active restaurants, every sweep check in one statement, and the due-job lookup. Each
    // statement is a Hyperdrive query and this runs 1,440 times a day; the checks used to be
    // six statements (TD-312).
    expect(statements).toBe(3);
  });

  it("rests the end-of-day summary check once a branch's summary is queued", async () => {
    const policyAt = minutesFrom(-120);
    await db
      .prepare(
        `INSERT INTO authoritative_records
          (tenant_id,entity_type,entity_id,branch_id,status,payload_json,version,created_at,updated_at)
         VALUES (?,'payments:closingPolicies',?,?,'',?,1,?,?)`,
      )
      .bind(
        busy,
        branch,
        branch,
        JSON.stringify({ recipientUserIds: ["manager"] }),
        policyAt,
        policyAt,
      )
      .run();
    const summaryJob = (id: string, key: string, createdAt: string) =>
      db
        .prepare(
          `INSERT INTO worker_jobs
            (tenant_id,id,branch_id,job_type,payload_json,idempotency_key,correlation_id,status,
             attempt_count,max_attempts,scheduled_at,created_at,updated_at)
           VALUES (?,?,?,'DAILY_SUMMARY_EMAIL','{}',?,?,'SUCCEEDED',1,8,?,?,?)`,
        )
        .bind(busy, id, branch, key, id, createdAt, createdAt, createdAt)
        .run();
    const summaryDue = async () =>
      (await sweepTenants(db, { dailySummary: true })).DAILY_SUMMARY_DISPATCH;
    expect(await summaryDue()).toEqual([busy]);
    // Someone pressing "send now" doesn't stand in for the automatic summary.
    await summaryJob(
      "manual",
      `daily-summary-now:${branch}:2026-11-10:manager:x`,
      minutesFrom(-10),
    );
    expect(await summaryDue()).toEqual([busy]);
    // The automatic one queued an hour ago: nothing to check until the next business day.
    await summaryJob("automatic", `daily-summary:${branch}:2026-11-10:manager`, minutesFrom(-60));
    expect(await summaryDue()).toEqual([]);
    // A change to the recipients or send time is picked up at once.
    const changed = minutesFrom(-5);
    await db
      .prepare(
        "UPDATE authoritative_records SET updated_at=? WHERE tenant_id=? AND entity_type='payments:closingPolicies'",
      )
      .bind(changed, busy)
      .run();
    expect(await summaryDue()).toEqual([busy]);
    // And the check comes back once the quiet time has passed.
    await db
      .prepare(
        "UPDATE authoritative_records SET updated_at=? WHERE tenant_id=? AND entity_type='payments:closingPolicies'",
      )
      .bind(policyAt, busy)
      .run();
    await db
      .prepare("UPDATE worker_jobs SET created_at=? WHERE tenant_id=? AND id='automatic'")
      .bind(new Date(at.getTime() - DAILY_SUMMARY_QUIET_MS - 60_000).toISOString(), busy)
      .run();
    expect(await summaryDue()).toEqual([busy]);
  });

  it("keeps hourly recalculations for a restaurant in use and slows them for a quiet one", async () => {
    const hour = (hours: number) =>
      new Date(Date.parse("2026-11-11T08:20:00.000Z") + hours * 3_600_000);
    const recalculations = async (tenantId: string) =>
      (await jobs(tenantId)).filter((type) => type === "MANAGEMENT_INTELLIGENCE_RECALCULATION")
        .length;
    const counts = async () => [await recalculations(idle), await recalculations(busy)];
    const finishAll = () => db.exec("UPDATE worker_jobs SET status='SUCCEEDED'");
    const changeAt = (tenantId: string, entityType: string, id: string, stamp: Date) =>
      db
        .prepare(
          `INSERT INTO authoritative_records
            (tenant_id,entity_type,entity_id,status,payload_json,version,created_at,updated_at)
           VALUES (?,?,?,'OPEN','{}',1,?,?)`,
        )
        .bind(tenantId, entityType, id, stamp.toISOString(), stamp.toISOString())
        .run();
    expect(QUIET_RESTAURANT_AFTER_MS).toBe(24 * 3_600_000);
    expect(QUIET_RECALCULATION_MAX_AGE_MS).toBe(6 * 3_600_000);
    // Never run before: both restaurants get one.
    await scheduleDurableWork(env, hour(0));
    expect(await counts()).toEqual([1, 1]);
    await finishAll();
    // An order at the busy one; the idle one only gets the system's own end-of-day figures.
    await changeAt(busy, "state:orders", "new-order", hour(0.5));
    await changeAt(idle, "system:eod-aggregate", "today", hour(0.5));
    await scheduleDurableWork(env, hour(1));
    expect(await counts()).toEqual([1, 2]);
    await finishAll();
    // A restaurant in use keeps its hourly run even when nothing new came in that hour.
    await scheduleDurableWork(env, hour(2));
    expect(await counts()).toEqual([1, 3]);
    await finishAll();
    // A settings change makes the idle one active too.
    await db
      .prepare("INSERT INTO configuration_revisions (scope,revision,updated_at) VALUES (?,1,?)")
      .bind(`tenant:${idle}`, hour(2.5).toISOString())
      .run();
    await scheduleDurableWork(env, hour(3));
    expect(await counts()).toEqual([2, 4]);
    await finishAll();
    // A day after the last change both are quiet: their last runs are over six hours old, so
    // they get one now, and then none until six hours later.
    await scheduleDurableWork(env, hour(27));
    expect(await counts()).toEqual([3, 5]);
    await finishAll();
    await scheduleDurableWork(env, hour(28));
    await scheduleDurableWork(env, hour(32));
    expect(await counts()).toEqual([3, 5]);
    await scheduleDurableWork(env, hour(33));
    expect(await counts()).toEqual([4, 6]);
  });

  it("falls back to every restaurant when a check fails", async () => {
    const failing: D1Database = {
      ...db,
      prepare: (sql: string) => {
        if (sql.includes("FROM integration_outbox")) throw new Error("check unavailable");
        return db.prepare(sql);
      },
      batch: (statements) => db.batch(statements),
      exec: (sql) => db.exec(sql),
    } as D1Database;
    const work = await sweepTenants(failing);
    expect(work.INTEGRATION_OUTBOX_RECOVERY).toEqual([idle, busy]);
    expect(work.SCHEDULED_ORDER_RELEASE).toEqual([]);
  });
});

it("runs the sweep checks on PostgreSQL", async () => {
  const postgres = new PGlite();
  try {
    await postgres.exec(postgresCompatibilityPrelude);
    for (const file of migrationFiles) {
      await postgres.exec(
        compileSqliteMigrationForPostgres(
          readFileSync(resolve(process.cwd(), "migrations", file), "utf8"),
        ).sql,
      );
    }
    // The rows reference catalogue and provider data these checks never read.
    await postgres.exec("SET session_replication_role = replica");
    const query = async (sql: string, values?: unknown[]) => {
      const result = await postgres.query(sql, values);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    };
    const db = new PostgresD1Database({
      query,
      connect: async () => ({ query, release() {} }),
    } as unknown as Pool);
    await seedTenants(db);
    expect(await sweepTenants(db, { dailySummary: true })).toEqual(
      Object.fromEntries(probedSweepJobTypes.map((type) => [type, []])),
    );
    await seedBusyWork(db);
    await record(db, "payments:closingPolicies", "chosen", "", { recipientUserIds: ["manager"] });
    expect(await sweepTenants(db, { dailySummary: true })).toEqual(
      Object.fromEntries(probedSweepJobTypes.map((type) => [type, [busy]])),
    );
    // Never recalculated: every restaurant needs each recalculation.
    const recalculation = await findTenantsNeedingRecalculation(
      db,
      at,
      changeDrivenRecalculationTypes,
    );
    for (const type of changeDrivenRecalculationTypes)
      expect([idle, busy].filter((id) => recalculation[type]?.has(id))).toEqual([idle, busy]);
  } finally {
    await postgres.close();
  }
}, 120_000);
