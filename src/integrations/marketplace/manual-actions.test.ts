import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTestDeliveryAdapter,
  testDeliveryDefinition,
  type TestDeliveryControls,
} from "@/integrations/delivery/test-delivery-provider";
import { ProviderRegistry } from "@/integrations/provider-registry";
import * as runtimeFactory from "@/integrations/runtime/create-runtime";
import { handleSerametApiRequest } from "@/lib/seramet-api";
import { StaticCredentialResolver } from "@/integrations/runtime/credential-resolver";
import {
  createIntegrationRepository,
  resetIntegrationMemoryForTests,
} from "@/integrations/runtime/integration-repository";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import {
  createDefaultDemoPlatformState,
  DEMO_CURRENT_USER_ID,
  DEMO_TENANT_ID as tenantId,
  DEMO_WESTLANDS_BRANCH_ID as branchId,
} from "@/platform/demo/default-demo-data";
import { describeAvailability, manualAttempt, validActionKey } from "./manual-actions";

const input = {
  tenantId,
  branchId,
  internalItemId: "product",
  available: false,
  actorId: "manager",
  connectionIds: ["first", "second"],
  idempotencyKey: "availability-1",
};
const targets = input.connectionIds.map((id) => ({ id, displayName: id.toUpperCase() }));

async function setup() {
  const state = createDefaultDemoPlatformState();
  state.providers.push(testDeliveryDefinition);
  const controls: TestDeliveryControls = { availabilitySyncs: [], storeStatuses: [] };
  const registry = new ProviderRegistry().register(createTestDeliveryAdapter(controls));
  const repository = createIntegrationRepository();
  const providerId = testDeliveryDefinition.id;
  const stamp = new Date().toISOString();
  for (const id of input.connectionIds) {
    state.connections.push({
      tenantId,
      branchId,
      id,
      providerId,
      displayName: id,
      environment: "SANDBOX",
      status: "CONFIGURED",
      configuration: { storeStatusSyncEnabled: true, availabilitySyncEnabled: true },
      secretReference: "secret://test/manual",
      metadata: {},
      consecutiveFailures: 0,
      createdAt: stamp,
      updatedAt: stamp,
    });
    for (const resourceType of ["STORE", "ITEM"] as const) {
      await repository.upsertMapping({
        tenantId,
        branchId,
        connectionId: id,
        providerId,
        resourceType,
        id: id + resourceType,
        internalId: resourceType === "ITEM" ? "product" : branchId,
        externalId: "external-" + id + resourceType,
        status: "MAPPED",
        metadata: {},
        createdAt: stamp,
        updatedAt: stamp,
      });
    }
  }
  const configuration = new ConfigurationRepository(state);
  const create = () =>
    runtimeFactory.createIntegrationRuntime(
      {},
      {
        configuration,
        repository,
        registry,
        catalog: async () => [],
        credentials: new StaticCredentialResolver({
          "secret://test/manual": { webhookSecret: "fixture" },
        }),
      },
    );
  return { create, runtime: create(), repository, registry, controls, configuration };
}

describe("manual marketplace mutations", () => {
  beforeEach(() => resetIntegrationMemoryForTests());
  afterEach(() => {
    vi.restoreAllMocks();
    setConfigurationRepositoryForTests();
    resetIntegrationMemoryForTests();
  });

  it("requires action keys over HTTP, returns 207 for mixed results and replays the original pause", async () => {
    const { runtime, repository, configuration } = await setup();
    setConfigurationRepositoryForTests(configuration);
    vi.spyOn(runtimeFactory, "createIntegrationRuntime").mockReturnValue(runtime);
    const post = (path: string, body: unknown, key?: string) =>
      handleSerametApiRequest(
        new Request("http://127.0.0.1/api/seramet/integrations/marketplace/" + path, {
          method: "POST",
          body: JSON.stringify(body),
          headers: {
            "content-type": "application/json",
            "x-seramet-dev-auth": "enabled",
            "x-seramet-user-id": DEMO_CURRENT_USER_ID,
            "x-seramet-tenant-id": tenantId,
            "x-seramet-branch-id": branchId,
            ...(key ? { "idempotency-key": key } : {}),
          },
        }),
        { SERAMET_ENVIRONMENT: "development", SERAMET_ENABLE_DEV_AUTH: "true" },
      );
    const pause = { connectionId: "first", status: "PAUSED" };
    expect((await post("store-status", pause)).status).toBe(400);
    expect((await post("availability", { ...input, idempotencyKey: "" })).status).toBe(400);
    expect(await repository.listOutbox(tenantId)).toHaveLength(0);
    expect((await post("store-status", pause, "pause-http")).status).toBe(202);
    expect(await (await post("store-status", pause, "pause-http")).json()).toMatchObject({
      ok: true,
      queued: { created: false },
    });
    await repository.deleteMapping(tenantId, "secondITEM");
    const partial = await post("availability", input);
    expect(partial.status).toBe(207);
    expect(await partial.json()).toMatchObject({
      ok: false,
      outcomes: [
        { connectionId: "first", status: "PENDING" },
        { connectionId: "second", status: "REJECTED" },
      ],
    });
    expect((await post("availability", input)).status).toBe(207);
    expect(await repository.listOutbox(tenantId)).toHaveLength(2);
  });

  it("does not claim a rollback when acknowledgement is lost after a durable enqueue", async () => {
    const { runtime, repository } = await setup();
    const enqueue = repository.enqueueOutbox.bind(repository);
    vi.spyOn(repository, "enqueueOutbox").mockImplementationOnce(async (record) => {
      await enqueue(record);
      throw new Error("delivery notification interrupted");
    });
    const partial = await runtime.queueManualAvailability(input);
    expect(partial.outcomes.map((row) => row.status)).toEqual(["UNKNOWN", "PENDING"]);
    const retry = await runtime.queueManualAvailability(input);
    expect(retry.queued.map((row) => row.created)).toEqual([false, false]);
    expect(await repository.listOutbox(tenantId)).toHaveLength(2);
  });

  it("keeps per-item keys and timestamps until acknowledgement, not across changed intents", () => {
    const attempt = manualAttempt(undefined, input, 2);
    expect(manualAttempt(attempt, { ...input }, 2)).toBe(attempt);
    expect(new Set(attempt.keys).size).toBe(2);
    expect(manualAttempt(attempt, { ...input, available: true }, 2).keys).not.toEqual(attempt.keys);
    expect(manualAttempt(undefined, input, 2).keys).not.toEqual(attempt.keys);
    expect(attempt.keys.every(validActionKey)).toBe(true);
    for (const key of [null, "", " ", "a".repeat(129), 12]) expect(validActionKey(key)).toBe(false);
  });

  it("replays a processed pause without changing the mapping or delivering twice", async () => {
    const { runtime, create, repository, controls } = await setup();
    const options = {
      actorId: "manager",
      idempotencyKey: "pause-1",
      resumeAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const first = await runtime.queueStoreStatus(tenantId, "first", "PAUSED", options);
    await runtime.processOutboxRecord(tenantId, first.record.id);
    const before = await repository.listMappings(tenantId, "first");
    const replay = await create().queueStoreStatus(tenantId, "first", "PAUSED", options);
    expect(replay).toMatchObject({
      created: false,
      record: { id: first.record.id, status: "PROCESSED" },
    });
    expect(await repository.listMappings(tenantId, "first")).toEqual(before);
    await runtime.processDueOutbox(tenantId);
    expect(controls.storeStatuses).toEqual(["PAUSED"]);
    await expect(
      runtime.queueStoreStatus(tenantId, "first", "CLOSED_TEMPORARILY", options),
    ).rejects.toThrow("different update");
    await runtime.queueStoreStatus(tenantId, "first", "OPEN", { idempotencyKey: "open-1" });
    await expect(runtime.queueStoreStatus(tenantId, "first", "PAUSED", options)).rejects.toThrow(
      "superseded",
    );
    expect(await repository.listOutbox(tenantId)).toHaveLength(2);
  });

  it("repairs a lost pause enqueue using the already persisted override", async () => {
    const { runtime, repository } = await setup();
    const options = {
      idempotencyKey: "pause-2",
      startsAt: new Date(Date.now() + 300_000).toISOString(),
    };
    vi.spyOn(repository, "enqueueOutbox").mockRejectedValueOnce(new Error("interrupted"));
    await expect(runtime.queueStoreStatus(tenantId, "first", "PAUSED", options)).rejects.toThrow(
      "interrupted",
    );
    const before = await repository.listMappings(tenantId, "first");
    const repaired = await runtime.queueStoreStatus(tenantId, "first", "PAUSED", options);
    expect(repaired.record.nextAttemptAt).toBe(options.startsAt);
    expect(await repository.listMappings(tenantId, "first")).toEqual(before);
    expect(await repository.listOutbox(tenantId)).toHaveLength(1);
  });

  it("names the committed store and unknown store, then repairs only the missing outbox row", async () => {
    const { runtime, repository, create, controls } = await setup();
    const enqueue = repository.enqueueOutbox.bind(repository);
    vi.spyOn(repository, "enqueueOutbox")
      .mockImplementationOnce(enqueue)
      .mockRejectedValueOnce(new Error("private infrastructure detail"));
    const partial = await runtime.queueManualAvailability(input);
    expect(partial.queued).toHaveLength(1);
    expect(partial.outcomes).toEqual([
      { connectionId: "first", status: "PENDING" },
      { connectionId: "second", status: "UNKNOWN" },
    ]);
    const summary = describeAvailability(targets, partial.outcomes);
    expect(summary.retry).toBe(true);
    expect(summary.acknowledged).toBe(1);
    expect(summary.details).toContain("FIRST: queued");
    expect(summary.details).toContain("SECOND: queue status unknown");
    expect(summary.details).not.toContain("private infrastructure");
    await runtime.processDueOutbox(tenantId);
    const before = await repository.listMappings(tenantId);
    const retry = await create().queueManualAvailability(input);
    expect(retry.outcomes.map((row) => row.status)).toEqual(["PROCESSED", "PENDING"]);
    expect(await repository.listMappings(tenantId)).toEqual(before);
    await runtime.processDueOutbox(tenantId);
    const replay = await runtime.queueManualAvailability(input);
    expect(replay.outcomes.map((row) => row.status)).toEqual(["PROCESSED", "PROCESSED"]);
    expect(describeAvailability(targets, replay.outcomes).retry).toBe(false);
    expect(describeAvailability(targets, replay.outcomes).acknowledged).toBe(2);
    expect(await repository.listOutbox(tenantId)).toHaveLength(2);
    expect(controls.availabilitySyncs).toHaveLength(2);
  });

  it("does not replay a different payload or revive a superseded item override", async () => {
    const { runtime, repository } = await setup();
    await runtime.queueManualAvailability(input);
    const changed = await runtime.queueManualAvailability({ ...input, available: true });
    expect(changed.outcomes.every((row) => row.status === "REJECTED")).toBe(true);
    await runtime.queueManualAvailability({
      ...input,
      available: true,
      idempotencyKey: "restore-1",
    });
    const replay = await runtime.queueManualAvailability(input);
    expect(replay.outcomes.every((row) => row.message?.includes("superseded"))).toBe(true);
    expect(await repository.listOutbox(tenantId)).toHaveLength(4);
  });

  it("reports missing mappings, deduplicates target IDs and treats missing responses as unknown", async () => {
    const { runtime, repository } = await setup();
    await repository.deleteMapping(tenantId, "secondITEM");
    const result = await runtime.queueManualAvailability({
      ...input,
      connectionIds: ["second", "first", "first"],
    });
    expect(result.outcomes.map((row) => row.status)).toEqual(["REJECTED", "PENDING"]);
    expect(result.queued).toHaveLength(1);
    expect(describeAvailability(targets, undefined).retry).toBe(true);
    expect(describeAvailability(targets, result.outcomes).details).toContain(
      "SECOND: No enabled marketplace",
    );
  });

  it("rejects disabled adapter definitions for active connections on submit and dispatch", async () => {
    const { runtime, registry, repository, controls } = await setup();
    const result = await runtime.queueManualAvailability({ ...input, connectionIds: ["first"] });
    registry.replace({
      ...createTestDeliveryAdapter(controls),
      definition: { ...testDeliveryDefinition, enabled: false },
    });
    await expect(runtime.queueAvailabilitySync({ ...input, manual: true })).rejects.toThrow(
      "not enabled",
    );
    await expect(
      runtime.queueStoreStatus(tenantId, "first", "PAUSED", { idempotencyKey: "pause" }),
    ).rejects.toThrow("disabled");
    await expect(
      runtime.processOutboxRecord(tenantId, result.queued[0]!.record.id),
    ).rejects.toThrow("disabled");
    expect(await repository.listOutbox(tenantId)).toHaveLength(1);
    expect(controls.availabilitySyncs).toHaveLength(0);
  });
});
