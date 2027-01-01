import { afterEach, expect, it, vi } from "vitest";
import type { SerametEnv } from "@/lib/seramet-auth";
import { createMigratedTestDatabase } from "@/server/database/sqlite-test-adapter";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { handleWorkerQueue, sendOutboxNow } from "@/server/workers";

const sent = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("@/integrations/runtime/create-runtime", () => ({
  createIntegrationRuntime: (env: SerametEnv) => ({
    processOutboxRecord: async (_tenantId: string, id: string) => {
      sent.ids.push(id);
      const later = id === "dish-1";
      const nextAttemptAt = new Date(Date.now() + 60_000).toISOString();
      await env
        .SERAMET_DB!.prepare(
          "UPDATE integration_outbox SET status=?,next_attempt_at=?,lease_expires_at=NULL WHERE id=?",
        )
        .bind(later ? "RETRY_PENDING" : "SUCCEEDED", nextAttemptAt, id)
        .run();
      return later ? { status: "RETRY_PENDING", nextAttemptAt } : { status: "PROCESSED" };
    },
  }),
}));

afterEach(() => {
  sent.ids = [];
  setConfigurationRepositoryForTests();
});

const tenant = "urgent-outbox";

async function database() {
  const db = await createMigratedTestDatabase();
  const stamp = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO tenants
          (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at)
         VALUES (?,?,'Test','Test','KES','Africa/Nairobi','en-KE',1,'{}',?,?)`,
    )
    .bind(tenant, tenant, stamp, stamp)
    .run();
  await db
    .prepare(
      `INSERT INTO provider_connections
          (tenant_id,id,provider_id,environment,status,payload_json,created_at,updated_at)
         VALUES (?,'connection','provider-delivery-uber-eats','SANDBOX','CONFIGURED','{}',?,?)`,
    )
    .bind(tenant, stamp, stamp)
    .run();
  const past = new Date(Date.now() - 60_000).toISOString();
  const add = (id: string, event: string) =>
    db
      .prepare(
        `INSERT INTO integration_outbox
             (tenant_id,id,connection_id,event_type,resource_type,resource_id,payload_json,
              idempotency_key,correlation_id,status,attempt_count,next_attempt_at,created_at,updated_at)
           VALUES (?,?,'connection',?,'X',?,'{}',?,'c','PENDING',0,?,?,?)`,
      )
      .bind(tenant, id, event, id, id, past, past, past)
      .run();
  return { db, add };
}

it("sends an order decision before the menu updates queued ahead of it", async () => {
  const { db, add } = await database();
  try {
    await add("dish-1", "ITEM_AVAILABILITY");
    await add("dish-2", "ITEM_AVAILABILITY");
    await add("refusal", "ORDER_REJECTED");
    const message = (recordId: string) => ({
      id: recordId,
      timestamp: new Date(),
      attempts: 1,
      body: { kind: "integration-outbox" as const, tenantId: tenant, recordId, correlationId: "c" },
      ack: vi.fn(),
      retry: vi.fn(),
    });
    const messages = [message("dish-1"), message("dish-2"), message("refusal")];
    await handleWorkerQueue({ queue: "test", messages }, {
      SERAMET_DB: db,
      SERAMET_ENVIRONMENT: "test",
    } as unknown as SerametEnv);
    expect(sent.ids).toEqual(["refusal", "dish-1", "dish-2"]);
    // The paused dish waits for the minute sweep; the decision is not sent a second time.
    for (const row of messages) {
      expect(row.ack).toHaveBeenCalledTimes(1);
      expect(row.retry).not.toHaveBeenCalled();
    }
  } finally {
    db.close();
  }
});

it("sends an answer from the till's own request, and leaves the queue nothing to repeat", async () => {
  const { db, add } = await database();
  try {
    await add("acceptance", "ORDER_ACCEPTED");
    const env = { SERAMET_DB: db, SERAMET_ENVIRONMENT: "test" } as unknown as SerametEnv;
    const record = { tenantId: tenant, id: "acceptance", correlationId: "c" };
    const [first, second] = await Promise.all([
      sendOutboxNow(env, record),
      sendOutboxNow(env, record),
    ]);
    expect([first, second].filter(Boolean)).toEqual([{ status: "PROCESSED" }]);
    const queued = {
      id: "acceptance",
      timestamp: new Date(),
      attempts: 1,
      body: {
        kind: "integration-outbox" as const,
        tenantId: tenant,
        recordId: "acceptance",
        correlationId: "c",
      },
      ack: vi.fn(),
      retry: vi.fn(),
    };
    await handleWorkerQueue({ queue: "test", messages: [queued] }, env);
    expect(queued.ack).toHaveBeenCalledTimes(1);
    expect(sent.ids).toEqual(["acceptance"]);
  } finally {
    db.close();
  }
});
