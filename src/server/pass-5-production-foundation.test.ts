import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CURRENT_SCHEMA_VERSION } from "@/server/database/schema-version";
import { authenticateSerametRequest, type SerametEnv, type ServerActor } from "@/lib/seramet-auth";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import type { D1Database } from "@/server/database/d1";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import {
  createMigratedTestDatabase,
  SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { handleOfflineSyncApi } from "@/server/offline-sync-api";
import { DocumentNumberingService } from "@/server/database/document-numbering";
import {
  handleWorkerQueue,
  pruneOperationalHistory,
  type SerametWorkerMessage,
} from "@/server/workers";
import { SnapshotMigrationService } from "@/server/migrations/snapshot-import";
import { validateImportFile } from "@/server/file-import-security";
import { DatabaseRateLimiter } from "@/server/rate-limit";
import {
  getConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import { handleOperationsApi } from "@/server/operations-api";
import { handleSerametApiRequest } from "@/lib/seramet-api";
import { createIntegrationRuntime } from "@/integrations/runtime/create-runtime";
import { billingRecordToPrintOrder, receiptRecordToPrintOrder } from "@/lib/print-order-adapter";
import { unmatchedDirectPayments } from "@/payments/mpesa-matching";
import { permissions } from "@/platform/permissions";
import { pauseCommandCheck } from "@/test/pause-command-check";

const tenantA = "tenant-a";
const tenantB = "tenant-b";
const branchA = "branch-a";
const userA = "user-a";
const deviceA = "device-a";
const sessionA = "session-a";
const jwtSecret = "pass-five-test-signing-secret-that-is-at-least-32-bytes";
const issuer = "https://identity.test.seramet.local";
const audience = "seramet-test";

let database: SqliteD1TestDatabase;

describe.sequential("Pass 5 production foundation", () => {
  beforeEach(async () => {
    database = createMigratedTestDatabase();
    await seedTenant(database, tenantA, branchA, userA);
    await seedTenant(database, tenantB, "branch-b", "user-b");
    await hydrateSeededTenantsForTests(database, testEnv());
  });

  afterEach(() => {
    database?.close();
    setConfigurationRepositoryForTests();
  });

  it("applies all versioned migrations and exposes the current schema version", async () => {
    const version = await database
      .prepare("SELECT MAX(version) AS version FROM schema_migrations")
      .first<{ version: number }>();
    expect(version?.version).toBe(CURRENT_SCHEMA_VERSION);
    await expect(
      new D1AuthoritativeTransactionRepository(database).migrate(),
    ).resolves.toBeUndefined();
  });

  it("hydrates the authoritative branch business-day cutoff from its database column", async () => {
    await database
      .prepare(
        "UPDATE branches SET business_day_cutoff_minutes=315,payload_json=? WHERE tenant_id=? AND id=?",
      )
      .bind(
        JSON.stringify({
          id: branchA,
          tenantId: tenantA,
          code: branchA,
          name: branchA,
          timezone: "Africa/Nairobi",
          active: true,
          metadata: { businessDayCutoffMinutes: 0 },
        }),
        tenantA,
        branchA,
      )
      .run();

    await hydrateSeededTenantsForTests(database, testEnv());
    expect(getConfigurationRepository().getBranch(tenantA, branchA).metadata).toMatchObject({
      businessDayCutoffMinutes: 315,
    });
  });

  it("persists the entered physical cash count exactly and rejects invalid counts without closing", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const initial = await repository.loadState(tenantA);
    initial.cashDrawers.push({
      id: "count-drawer",
      tenantId: tenantA,
      branchId: branchA,
      branch: branchA,
      cashier: userA,
      openedAt: new Date().toISOString(),
      openingCash: 100,
      cashSales: 0,
      cashIn: 0,
      cashRefunds: 0,
      cashOut: 0,
      expectedDrawer: 100.1,
      status: "OPEN",
    });
    await repository.saveState(initial, actor(), "Test drawer opening");
    const before = await repository.loadState(tenantA);
    for (const physicalCount of [
      undefined,
      null,
      "",
      " ",
      "NaN",
      "1e2",
      "1,000",
      "-1",
      "1.001",
      true,
    ]) {
      await expect(
        mutation(repository, `bad-count-${String(physicalCount)}`, "bad-count", "closeCashDrawer", {
          drawerId: "count-drawer",
          physicalCount,
        }),
      ).rejects.toThrow();
      expect(await repository.loadState(tenantA)).toEqual(before);
    }
    const payload = {
      drawerId: "count-drawer",
      physicalCount: "100.09",
      confirmed: true,
      varianceReason: "Verified one-cent cash shortage",
    };
    await expect(
      repository.commitMutation({
        actor: actor(),
        action: "closeCashDrawer",
        payload,
        idempotencyKey: "stale-count",
        requestHash: "stale-count",
        correlationId: "stale-count",
        expectedRevision: 0,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await repository.loadState(tenantA)).toEqual(before);
    const closingCommand = {
      actor: {
        ...actor(),
        permissions: [...actor().permissions, "cash.close", "reconciliation.approve"],
      },
      action: "closeCashDrawer",
      payload,
      idempotencyKey: "valid-count",
      requestHash: "valid-count",
      correlationId: "valid-count",
    };
    await repository.commitMutation(closingCommand);
    const stored = await repository.loadState(tenantA);
    expect(stored.cashDrawers[0]).toMatchObject({
      physicalCount: 100.09,
      variance: -0.01,
      status: "APPROVED",
    });
    await repository.commitMutation(closingCommand);
    expect(await repository.loadState(tenantA)).toEqual(stored);
  });

  it("enforces tenant scope and cross-tenant foreign keys in the database", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    await expect(repository.loadState("tenant-missing")).rejects.toThrow(/Tenant is not active/);
    await expect(
      database
        .prepare("INSERT INTO user_branches (tenant_id,user_id,branch_id) VALUES (?,?,?)")
        .bind(tenantA, userA, "branch-b")
        .run(),
    ).rejects.toThrow();
  });

  it("allows exactly one concurrent mutation from the same authoritative revision", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const commits = await Promise.allSettled([
      repository.commitMutation({
        actor: actor(),
        action: "upsertOrderDraft",
        payload: { draft: orderDraft("Terminal A"), targetStatus: "OPEN" },
        idempotencyKey: "concurrent-order-a",
        requestHash: "concurrent-hash-a",
        correlationId: "concurrent-correlation-a",
        deviceId: "terminal-a",
        expectedRevision: 0,
      }),
      repository.commitMutation({
        actor: actor(),
        action: "upsertOrderDraft",
        payload: { draft: orderDraft("Terminal B"), targetStatus: "OPEN" },
        idempotencyKey: "concurrent-order-b",
        requestHash: "concurrent-hash-b",
        correlationId: "concurrent-correlation-b",
        deviceId: "terminal-b",
        expectedRevision: 0,
      }),
    ]);

    expect(commits.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(commits.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(commits.find((result) => result.status === "rejected")?.reason).toMatchObject({
      code: "CONFLICT",
      status: 409,
    });
    expect((await repository.loadState(tenantA)).orders).toHaveLength(1);
  });

  it("commits original KOT outbox atomically and survives a new repository instance", async () => {
    const firstRepository = new D1AuthoritativeTransactionRepository(database);
    const accepted = await mutation(
      firstRepository,
      "durable-kot-submit",
      "durable-kot-submit",
      "upsertAndSendKitchen",
      { draft: orderDraft("Durable KOT") },
    );
    const id = accepted.state.orders[0]!.id;
    expect(accepted.state.kitchenPrintObligations).toHaveLength(1);
    const obligation = accepted.state.kitchenPrintObligations![0]!;
    expect(obligation).toMatchObject({
      orderId: id,
      tenantId: tenantA,
      branchId: branchA,
      station: "MAIN KITCHEN",
      sourceId: "ORIGINAL",
      status: "PENDING",
    });
    const persisted = await database
      .prepare(
        "SELECT payload_json FROM authoritative_records WHERE tenant_id=? AND entity_type=? AND entity_id=?",
      )
      .bind(tenantA, "state:kitchenPrintObligations", obligation.id)
      .first<{ payload_json: string }>();
    expect(JSON.parse(persisted!.payload_json)).toMatchObject({
      id: obligation.id,
      status: "PENDING",
    });
    // A different Worker instance reconstructs the exact pending delivery
    // obligation even if the dispatching browser closed before queuing paper.
    const restarted = new D1AuthoritativeTransactionRepository(database);
    expect((await restarted.loadState(tenantA)).kitchenPrintObligations).toHaveLength(1);
    const duplicate = await mutation(
      restarted,
      "durable-kot-submit",
      "durable-kot-submit",
      "upsertAndSendKitchen",
      { draft: orderDraft("Durable KOT") },
    );
    expect(duplicate.duplicate).toBe(true);
    expect((await restarted.loadState(tenantA)).kitchenPrintObligations).toHaveLength(1);

    await mutation(restarted, "durable-kot-claim", "claim", "claimKitchenPrintObligation", {
      obligationId: obligation.id,
      claimToken: "first-device-attempt",
    });
    await expect(
      mutation(restarted, "durable-kot-claim-other", "other", "claimKitchenPrintObligation", {
        obligationId: obligation.id,
        claimToken: "other-terminal-attempt",
      }),
    ).rejects.toThrow(/review before retry/i);
    expect((await restarted.loadState(tenantA)).kitchenPrintObligations![0]?.status).toBe(
      "CLAIMED",
    );
    await mutation(
      restarted,
      "durable-kot-uncertain",
      "uncertain",
      "settleKitchenPrintObligation",
      {
        obligationId: obligation.id,
        claimToken: "first-device-attempt",
        outcome: "UNCERTAIN",
        failureReason: "Test printer response was lost",
      },
    );
    expect((await restarted.loadState(tenantA)).kitchenPrintObligations![0]?.status).toBe(
      "UNCERTAIN",
    );
    expect(await count("mutation_commits", tenantA)).toBe(3);
  });

  it("claims all multi-station KOT obligations in one persisted mutation", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const multiStationDraft = orderDraft("Atomic station claim");
    multiStationDraft.lines.push({
      id: "atomic-bar-line",
      productId: "product-bar",
      name: "Fresh Juice",
      category: "Drinks",
      quantity: 1,
      unitPrice: 350,
      productionStation: "BAR",
    });
    const dispatched = await mutation(
      repository,
      "atomic-station-submit",
      "atomic-station-submit",
      "upsertAndSendKitchen",
      { draft: multiStationDraft },
    );
    const obligations = dispatched.state.kitchenPrintObligations ?? [];
    expect(obligations).toHaveLength(2);
    const revisionBeforeClaim = dispatched.revision;

    const claimed = await repository.commitMutation({
      actor: actor(),
      action: "claimKitchenPrintObligations",
      payload: {
        obligationIds: obligations.map((item) => item.id),
        claimToken: "atomic-station-token",
      },
      idempotencyKey: "atomic-station-claim",
      requestHash: "atomic-station-claim",
      correlationId: "atomic-station-claim",
      expectedRevision: revisionBeforeClaim,
      deviceId: deviceA,
    });
    expect(claimed.revision).toBe(revisionBeforeClaim + 1);
    expect(
      claimed.state.kitchenPrintObligations?.map((item) => ({
        id: item.id,
        status: item.status,
        claimToken: item.claimToken,
      })),
    ).toEqual(
      expect.arrayContaining(
        obligations.map((item) => ({
          id: item.id,
          status: "CLAIMED",
          claimToken: "atomic-station-token",
        })),
      ),
    );

    const restarted = new D1AuthoritativeTransactionRepository(database);
    const persisted = await restarted.loadState(tenantA);
    expect(
      persisted.kitchenPrintObligations?.filter((item) =>
        obligations.some((expected) => expected.id === item.id),
      ),
    ).toHaveLength(2);
    expect(
      persisted.kitchenPrintObligations
        ?.filter((item) => obligations.some((expected) => expected.id === item.id))
        .every((item) => item.status === "CLAIMED" && item.claimToken === "atomic-station-token"),
    ).toBe(true);
  });

  it("paginates authoritative history with server tenant and branch scope", async () => {
    for (let index = 0; index < 3; index += 1) {
      const updatedAt = new Date(
        Date.parse("2026-08-30T10:00:00.000Z") + index * 1000,
      ).toISOString();
      await database
        .prepare(
          `INSERT INTO authoritative_records
          (tenant_id,entity_type,entity_id,branch_id,status,payload_json,version,created_at,updated_at)
         VALUES (?,'state:orders',?,?,'OPEN',?,1,?,?)`,
        )
        .bind(
          tenantA,
          `paged-order-${index}`,
          branchA,
          JSON.stringify({ id: `paged-order-${index}` }),
          updatedAt,
          updatedAt,
        )
        .run();
    }
    const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
    const first = await handleOperationsApi(
      new Request(`https://seramet.test/api/seramet/query/orders?branchId=${branchA}&limit=2`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      testEnv(),
    );
    const firstBody = (await first!.json()) as { items: unknown[]; nextCursor: string | null };
    expect(firstBody.items).toHaveLength(2);
    expect(firstBody.nextCursor).not.toBeNull();
    const second = await handleOperationsApi(
      new Request(
        `https://seramet.test/api/seramet/query/orders?branchId=${branchA}&limit=2&cursor=${encodeURIComponent(firstBody.nextCursor!)}`,
        { headers: { authorization: `Bearer ${token}` } },
      ),
      testEnv(),
    );
    const secondBody = (await second!.json()) as { items: unknown[]; nextCursor: string | null };
    expect(secondBody.items).toHaveLength(1);
    expect(secondBody.nextCursor).toBeNull();
  });

  it("deduplicates the same mutation and preserves one order effect", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const commit = mutation(repository, "same-key", "same-hash", "upsertOrderDraft", {
      draft: orderDraft(),
      targetStatus: "OPEN",
    });
    const first = await commit;
    const duplicate = await mutation(repository, "same-key", "same-hash", "upsertOrderDraft", {
      draft: orderDraft(),
      targetStatus: "OPEN",
    });
    expect(first.duplicate).toBe(false);
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.state.orders).toHaveLength(1);
    expect(duplicate.orderId).toBe(first.state.orders[0]?.id);
    expect(await count("mutation_commits", tenantA)).toBe(1);
  });

  it("persists order follow-up work atomically and does not duplicate it on replay", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const command = {
      actor: actor(),
      action: "upsertOrderDraft",
      payload: { draft: orderDraft("Followup"), targetStatus: "OPEN" },
      idempotencyKey: "atomic-followup",
      requestHash: "atomic-followup-hash",
      correlationId: "atomic-followup-correlation",
      deviceId: deviceA,
      prepareFollowup: () => ({
        domain: { orderEvents: [], availability: [{ branchId: branchA, productId: "product-a" }] },
        managementBranchIds: [branchA],
      }),
    };
    const before = await count("mutation_commits", tenantA);
    const saved = await repository.commitMutation(command);
    expect(saved.orderId).toBe(saved.state.orders[0]?.id);
    expect(saved.followupJobIds).toHaveLength(2);
    const jobs = await database
      .prepare(
        "SELECT job_type,status FROM worker_jobs WHERE tenant_id=? AND correlation_id=? ORDER BY job_type",
      )
      .bind(tenantA, command.correlationId)
      .all<{ job_type: string; status: string }>();
    expect(jobs.results).toEqual([
      { job_type: "MANAGEMENT_INTELLIGENCE_RECALCULATION", status: "PENDING" },
      { job_type: "TRANSACTION_DOMAIN_FOLLOWUP", status: "PENDING" },
    ]);
    const replay = await repository.commitMutation(command);
    expect(replay.duplicate).toBe(true);
    expect(replay.orderId).toBe(saved.orderId);
    expect(await count("mutation_commits", tenantA)).toBe(before + 1);
    const countJobs = await database
      .prepare("SELECT COUNT(*) AS total FROM worker_jobs WHERE tenant_id=? AND correlation_id=?")
      .bind(tenantA, command.correlationId)
      .first<{ total: number }>();
    expect(countJobs?.total).toBe(2);
  });

  it("rejects a forbidden transition before order, receipt or follow-up persistence", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const before = await repository.revision(tenantA);
    const commits = await count("mutation_commits", tenantA);
    const orders = (await repository.loadState(tenantA)).orders;
    const jobs = await count("worker_jobs", tenantA);
    await expect(
      repository.commitMutation({
        actor: actor(),
        action: "upsertOrderDraft",
        payload: { draft: orderDraft("Forbidden"), targetStatus: "OPEN" },
        idempotencyKey: "forbidden-transition",
        requestHash: "forbidden-hash",
        correlationId: "forbidden-correlation",
        validateTransition: () => {
          throw new Error("Forbidden transition");
        },
        prepareFollowup: () => ({
          domain: { orderEvents: [], availability: [] },
          managementBranchIds: [branchA],
        }),
      }),
    ).rejects.toThrow("Forbidden transition");
    expect(await repository.revision(tenantA)).toBe(before);
    expect((await repository.loadState(tenantA)).orders).toEqual(orders);
    expect(await count("mutation_commits", tenantA)).toBe(commits);
    expect(await count("worker_jobs", tenantA)).toBe(jobs);
  });

  it("commits store only a bounded order receipt, not another copy of the full state", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const committed = await mutation(
      repository,
      "compact-a",
      "compact-a-hash",
      "upsertOrderDraft",
      {
        draft: orderDraft("Compact"),
        targetStatus: "OPEN",
      },
    );
    const commitRow = await database
      .prepare(
        "SELECT response_json, new_revision FROM mutation_commits WHERE tenant_id=? AND idempotency_key=?",
      )
      .bind(tenantA, "compact-a")
      .first<{ response_json: string; new_revision: number }>();
    const readModel = await database
      .prepare("SELECT revision, payload_json FROM tenant_state_read_models WHERE tenant_id=?")
      .bind(tenantA)
      .first<{ revision: number; payload_json: string }>();

    expect(committed.orderId).toBe(committed.state.orders[0]?.id);
    expect(JSON.parse(commitRow!.response_json)).toEqual({
      revision: committed.revision,
      orderId: committed.orderId,
      branchId: branchA,
      // Only the names of what it changed, for screens that hold the revision before it.
      changed: {
        "state:orders": [committed.orderId],
        "state:auditEvents": [committed.state.auditEvents[0]!.id],
      },
    });
    expect(commitRow!.new_revision).toBe(committed.revision);
    // The read model still carries the revision that conflict detection relies on.
    expect(readModel!.revision).toBe(committed.revision);
    // Beside it only the last numbers used, for the next command to go on from.
    expect(JSON.parse(readModel!.payload_json)).toEqual({
      revision: committed.revision,
      lastNumbers: {
        "state:orders": [committed.orderId],
        "state:auditEvents": [committed.state.auditEvents[0]!.id],
      },
      unusualCodes: {},
    });
    expect(JSON.stringify(committed.state).length).toBeGreaterThan(100);
  });

  it("replays an idempotency key from the current state without a stored state copy", async () => {
    const original = await mutation(
      new D1AuthoritativeTransactionRepository(database),
      "replay-a",
      "replay-a-hash",
      "upsertOrderDraft",
      { draft: orderDraft("Replay A"), targetStatus: "OPEN" },
    );
    const later = await mutation(
      new D1AuthoritativeTransactionRepository(database),
      "replay-b",
      "replay-b-hash",
      "upsertOrderDraft",
      { draft: orderDraft("Replay B"), targetStatus: "OPEN" },
    );
    // A row written before this change still holds the full state; replay must not need it.
    await database
      .prepare(
        "UPDATE mutation_commits SET response_json=? WHERE tenant_id=? AND idempotency_key=?",
      )
      .bind(JSON.stringify({ state: { stale: true }, revision: 1 }), tenantA, "replay-a")
      .run();

    const reads = { history: 0 };
    const queries: string[] = [];
    const terminal = new D1AuthoritativeTransactionRepository(countingHistoryReads(reads, queries));
    await terminal.loadState(tenantA);
    const replay = await mutation(terminal, "replay-a", "replay-a-hash", "upsertOrderDraft", {
      draft: orderDraft("Replay A"),
      targetStatus: "OPEN",
    });

    expect(replay.duplicate).toBe(true);
    // The revision is the one that commit produced, so a command built on the state it
    // returned still conflicts; the state is current and includes the later commit.
    expect(replay.revision).toBe(original.revision);
    expect(later.revision).toBe(original.revision + 1);
    expect(replay.state.orders).toHaveLength(2);
    // The replay reuses the request's snapshot rather than reading the history again,
    // and never transfers a legacy full snapshot (only a bounded receipt may be read).
    expect(reads.history).toBe(1);
    expect(
      queries
        .filter((query) => /response_json/.test(query))
        .every((query) => /CASE WHEN length\(response_json\) <= 16384/.test(query)),
    ).toBe(true);
    expect(queries.some((query) => /FROM mutation_commits/.test(query))).toBe(true);
    expect(await count("mutation_commits", tenantA)).toBe(2);
    await expect(
      mutation(terminal, "replay-a", "different-hash", "upsertOrderDraft", {
        draft: orderDraft("Other"),
        targetStatus: "OPEN",
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE", status: 409 });
  });

  it("reads the tenant's state history once for a load followed by a mutation", async () => {
    await mutation(
      new D1AuthoritativeTransactionRepository(database),
      "history-seed",
      "history-seed-hash",
      "upsertOrderDraft",
      { draft: orderDraft("Seed"), targetStatus: "OPEN" },
    );
    const reads = { history: 0 };
    const repository = new D1AuthoritativeTransactionRepository(countingHistoryReads(reads));

    const loaded = await repository.loadState(tenantA);
    const revision = await repository.revision(tenantA);
    const committed = await pauseCommandCheck(() =>
      repository.commitMutation({
        actor: actor(),
        action: "upsertOrderDraft",
        payload: { draft: orderDraft("Second"), targetStatus: "OPEN" },
        idempotencyKey: "history-second",
        requestHash: "history-second-hash",
        correlationId: "history-second-correlation",
        expectedRevision: revision,
      }),
    );

    expect(loaded.orders).toHaveLength(1);
    expect(committed.state.orders).toHaveLength(2);
    expect(reads.history).toBe(1);
    // The commit moved the revision on, so the next load reads the rows again.
    expect((await repository.loadState(tenantA)).orders).toHaveLength(2);
    expect(reads.history).toBe(2);
  });

  it("rereads state history when another terminal committed after it was loaded", async () => {
    const reads = { history: 0 };
    const terminalA = new D1AuthoritativeTransactionRepository(countingHistoryReads(reads));
    const terminalB = new D1AuthoritativeTransactionRepository(database);
    await terminalA.loadState(tenantA);
    const fromB = await mutation(terminalB, "terminal-b", "terminal-b-hash", "upsertOrderDraft", {
      draft: orderDraft("Terminal B"),
      targetStatus: "OPEN",
    });

    const fromA = await pauseCommandCheck(() =>
      terminalA.commitMutation({
        actor: actor(),
        action: "upsertOrderDraft",
        payload: { draft: orderDraft("Terminal A"), targetStatus: "OPEN" },
        idempotencyKey: "terminal-a",
        requestHash: "terminal-a-hash",
        correlationId: "terminal-a-correlation",
        expectedRevision: fromB.revision,
      }),
    );

    expect(reads.history).toBe(2);
    expect(fromA.revision).toBe(fromB.revision + 1);
    expect(fromA.state.orders.map((order) => order.id).sort()).toEqual(
      (await new D1AuthoritativeTransactionRepository(database).loadState(tenantA)).orders
        .map((order) => order.id)
        .sort(),
    );
    expect(fromA.state.orders).toHaveLength(2);
  });

  it("rejects a mutation whose expected revision predates a commit made after the load", async () => {
    const terminalA = new D1AuthoritativeTransactionRepository(database);
    const loadedRevision = await terminalA.revision(tenantA);
    await terminalA.loadState(tenantA);
    await mutation(
      new D1AuthoritativeTransactionRepository(database),
      "other-terminal",
      "other-terminal-hash",
      "upsertOrderDraft",
      { draft: orderDraft("Other"), targetStatus: "OPEN" },
    );

    await expect(
      terminalA.commitMutation({
        actor: actor(),
        action: "upsertOrderDraft",
        payload: { draft: orderDraft("Stale"), targetStatus: "OPEN" },
        idempotencyKey: "stale-terminal",
        requestHash: "stale-terminal-hash",
        correlationId: "stale-terminal-correlation",
        expectedRevision: loadedRevision,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", status: 409 });
    expect((await terminalA.loadState(tenantA)).orders).toHaveLength(1);
  });

  it("loads only open, recent and unapplied records into the working set", async () => {
    const live = await seedLiveOrderWithBill();
    await seedClosedHistory(30, { documents: false });
    const old = daysAgo(60);
    await insertStateRow("state:bills", { ...live.bill, id: "INV-OLD-OPEN", orderIds: ["x"] }, old);
    await insertStateRow(
      "state:orders",
      { ...live.order, id: "ORD-NEW-STATUS", status: "SOME_LATER_STATUS" },
      old,
    );
    await insertStateRow(
      "state:orders",
      { ...live.order, id: "ORD-CLOSED-TODAY", status: "PAID" },
      { businessDate: old.businessDate, updatedAt: new Date().toISOString() },
    );
    await insertStateRow("payments:transactions", directPayment("PAY-UNAPPLIED", 100_000), old);
    await insertStateRow("payments:transactions", directPayment("PAY-APPLIED", 0), old);
    const reads = readMeter();
    const repository = new D1AuthoritativeTransactionRepository(reads.db);

    const working = await repository.loadWorkingSet(tenantA);

    expect(working.orders.map((order) => order.id).sort()).toEqual(
      [live.order.id, "ORD-CLOSED-TODAY", "ORD-NEW-STATUS"].sort(),
    );
    expect(working.bills.map((bill) => bill.id).sort()).toEqual(
      [live.bill.id, "INV-OLD-OPEN"].sort(),
    );
    expect(working.paymentOperations!.transactions.map((item) => item.id)).toEqual([
      "PAY-UNAPPLIED",
    ]);
    expect(reads.fullHistoryReads).toBe(0);
    // 30 closed orders and their 30 paid bills, plus the applied payment, stay unread.
    const full = await new D1AuthoritativeTransactionRepository(database).loadState(tenantA);
    expect(full.orders).toHaveLength(working.orders.length + 30);
    expect(full.bills).toHaveLength(working.bills.length + 30);
    expect(full.paymentOperations!.transactions).toHaveLength(2);
    expect(reads.rows).toBeLessThan(full.orders.length);

    // The partial read left the commit path alone: a mutation through the same repository
    // still reads everything, and the closed history is neither deleted nor rewritten.
    const committed = await pauseCommandCheck(() =>
      mutation(repository, "after-working-set", "h", "upsertOrderDraft", {
        draft: orderDraft("After working set"),
        targetStatus: "OPEN",
      }),
    );
    expect(committed.state.orders).toHaveLength(full.orders.length + 1);
    expect(reads.fullHistoryReads).toBe(1);
    const after = await new D1AuthoritativeTransactionRepository(database).loadState(tenantA);
    expect(after.orders).toHaveLength(full.orders.length + 1);
    expect(after.bills).toHaveLength(full.bills.length);
  });

  it("refuses to save a state built from a partial read", async () => {
    await seedLiveOrderWithBill();
    await seedClosedHistory(5, { documents: false });
    const repository = new D1AuthoritativeTransactionRepository(database);
    const rowsBefore = await count("authoritative_records", tenantA);
    const revision = await repository.revision(tenantA);

    for (const partial of [
      await repository.loadWorkingSet(tenantA),
      await repository.loadRecords(tenantA, [{ collection: "bills", id: "INV-HIST-1" }]),
    ]) {
      await expect(repository.saveState(partial, actor(), "must not delete")).rejects.toMatchObject(
        { code: "CONFLICT", status: 409 },
      );
    }
    expect(await count("authoritative_records", tenantA)).toBe(rowsBefore);
    expect(await repository.revision(tenantA)).toBe(revision);

    // A full load is still saved as before.
    const full = await repository.loadState(tenantA);
    await repository.saveState(full, actor(), "full state");
    expect(await count("authoritative_records", tenantA)).toBe(rowsBefore);
    expect(await repository.revision(tenantA)).toBe(revision + 1);
  });

  it("fails a write as a conflict when a record it treats as new already exists", async () => {
    const seeded = await seedLiveOrderWithBill();
    const revision = await new D1AuthoritativeTransactionRepository(database).revision(tenantA);
    const commits = await count("mutation_commits", tenantA);
    const stored = () =>
      database
        .prepare(
          `SELECT entity_type, entity_id, version, payload_json FROM authoritative_records
           WHERE tenant_id=? AND entity_type LIKE 'state:%' ORDER BY entity_type, entity_id`,
        )
        .bind(tenantA)
        .all();
    const before = await stored();

    // The commit's read misses the root record, as a read bounded to a working set could
    // miss an old one. The guarded upsert used to skip such a row and report success.
    const missingRoot = new D1AuthoritativeTransactionRepository(
      hidingStateRow("state:root", "root"),
    );
    await expect(
      pauseCommandCheck(() =>
        mutation(missingRoot, "strict-root", "strict-root", "upsertOrderDraft", {
          draft: orderDraft("Strict"),
          targetStatus: "OPEN",
        }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT", status: 409 });

    // The same for a whole-state save that would re-create an order it did not read.
    const full = await new D1AuthoritativeTransactionRepository(database).loadState(tenantA);
    const missingOrder = new D1AuthoritativeTransactionRepository(
      hidingStateRow("state:orders", seeded.order.id),
    );
    await expect(missingOrder.saveState(full, actor(), "re-create")).rejects.toThrow();

    expect(await stored()).toEqual(before);
    expect(await count("mutation_commits", tenantA)).toBe(commits);
    expect(await new D1AuthoritativeTransactionRepository(database).revision(tenantA)).toBe(
      revision,
    );
  });

  it("reads an old closed receipt or bill by id with only the records it links to", async () => {
    await seedLiveOrderWithBill();
    await seedClosedHistory(30);
    const full = await new D1AuthoritativeTransactionRepository(database).loadState(tenantA);
    const reads = readMeter();
    const repository = new D1AuthoritativeTransactionRepository(reads.db);

    // What the printing API reads to render a receipt.
    const forReceipt = await repository.loadRecords(tenantA, [
      { collection: "receipts", id: "RCP-HIST-7" },
    ]);
    expect(forReceipt.receipts.map((item) => item.id)).toEqual(["RCP-HIST-7"]);
    expect(forReceipt.bills.map((item) => item.id)).toEqual(["INV-HIST-7"]);
    expect(forReceipt.orders.map((item) => item.id)).toEqual(["ORD-HIST-7"]);
    expect(forReceipt.payments.map((item) => item.id)).toEqual(["PAYREC-HIST-7"]);
    expect(reads.fullHistoryReads).toBe(0);
    // Four records; the bill and the receipt come back once more through their links.
    expect(reads.rows).toBeLessThanOrEqual(6);
    expect(receiptRecordToPrintOrder(forReceipt.receipts[0]!, forReceipt)).toEqual(
      receiptRecordToPrintOrder(
        full.receipts.find((item) => item.id === "RCP-HIST-7")!,
        full,
      ),
    );

    // ... and a bill or invoice.
    const forBill = await repository.loadRecords(tenantA, [
      { collection: "bills", id: "INV-HIST-9" },
    ]);
    expect(billingRecordToPrintOrder(forBill.bills[0]!, forBill.payments, forBill.orders)).toEqual(
      billingRecordToPrintOrder(
        full.bills.find((item) => item.id === "INV-HIST-9")!,
        full.payments,
        full.orders,
      ),
    );
    expect(forBill.receipts.map((item) => item.id)).toEqual(["RCP-HIST-9"]);

    // What the guest service reads for order tracking and the digital receipt.
    const forOrder = await repository.loadRecords(tenantA, [
      { collection: "orders", id: "ORD-HIST-3" },
    ]);
    expect(forOrder.orders.map((item) => item.id)).toEqual(["ORD-HIST-3"]);
    expect(forOrder.bills.map((item) => item.id)).toEqual(["INV-HIST-3"]);
    expect(forOrder.receipts.map((item) => item.id)).toEqual(["RCP-HIST-3"]);

    const missing = await repository.loadRecords(tenantA, [
      { collection: "orders", id: "no-such-order" },
      { collection: "receipts", id: "ORD-HIST-3" },
    ]);
    expect([missing.orders, missing.bills, missing.receipts]).toEqual([[], [], []]);
    expect(reads.fullHistoryReads).toBe(0);
  });

  it("matches linked records on the exact id, not on text that resembles it", async () => {
    const live = await seedLiveOrderWithBill();
    const old = daysAgo(40);
    await insertStateRow("state:orders", { ...live.order, id: "ORD_1", status: "PAID" }, old);
    await insertStateRow(
      "state:bills",
      { ...live.bill, id: "INV-A", orderIds: ["ORD_1"], status: "PAID" },
      old,
    );
    // "_" and "%" are wildcards to LIKE; neither bill below belongs to ORD_1.
    await insertStateRow(
      "state:bills",
      { ...live.bill, id: "INV-B", orderIds: ["ORDX1"], status: "PAID" },
      old,
    );
    await insertStateRow(
      "state:bills",
      { ...live.bill, id: "INV-C", orderIds: ["other"], customer: "ORD_1", status: "PAID" },
      old,
    );
    const repository = new D1AuthoritativeTransactionRepository(database);

    const state = await repository.loadRecords(tenantA, [{ collection: "orders", id: "ORD_1" }]);

    expect(state.bills.map((bill) => bill.id)).toEqual(["INV-A"]);
    expect(
      (await repository.loadRecords(tenantA, [{ collection: "orders", id: "ORD%1" }])).orders,
    ).toEqual([]);
  });

  it("reads a kitchen ticket by id with its order", async () => {
    const accepted = await mutation(
      new D1AuthoritativeTransactionRepository(database),
      "ticket-by-id",
      "ticket-by-id",
      "upsertAndSendKitchen",
      { draft: orderDraft("Ticket") },
    );
    await seedClosedHistory(10);
    const obligation = accepted.state.kitchenPrintObligations![0]!;
    const reads = readMeter();

    const state = await new D1AuthoritativeTransactionRepository(reads.db).loadRecords(tenantA, [
      { collection: "kitchenPrintObligations", id: obligation.id },
    ]);

    expect(state.kitchenPrintObligations).toEqual([obligation]);
    expect(state.orders.map((order) => order.id)).toEqual([obligation.orderId]);
    expect(reads.fullHistoryReads).toBe(0);
  });

  it("lists unmatched M-Pesa payments from the working set, old ones included", async () => {
    const live = await seedLiveOrderWithBill();
    await seedClosedHistory(30);
    await insertStateRow(
      "payments:transactions",
      directPayment("PAY-WAITING", 100_000),
      daysAgo(12),
    );
    await insertStateRow("payments:transactions", directPayment("PAY-DONE", 0), daysAgo(12));
    for (const code of ["payments.match"]) {
      await database
        .prepare("INSERT INTO permissions (code,description) VALUES (?,?) ON CONFLICT DO NOTHING")
        .bind(code, code)
        .run();
      await database
        .prepare("INSERT INTO role_permissions VALUES (?,?,?)")
        .bind(tenantA, `role-${tenantA}`, code)
        .run();
    }
    const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
    const reads = readMeter();

    const response = await handleSerametApiRequest(
      new Request("http://localhost/api/seramet/payments/mpesa/unmatched", {
        headers: { authorization: `Bearer ${token}`, "x-seramet-branch-id": branchA },
      }),
      {
        ...testEnv(),
        SERAMET_DB: reads.db,
        SERAMET_ENVIRONMENT: "development",
        SERAMET_IDENTITY_PROVIDER: "internal",
      },
    );

    expect(response.status).toBe(200);
    const full = await new D1AuthoritativeTransactionRepository(database).loadState(tenantA);
    const expected = unmatchedDirectPayments(full, tenantA, branchA);
    expect(expected.map((payment) => payment.transactionId)).toEqual(["PAY-WAITING"]);
    expect(expected[0]!.suggestions).toEqual([]);
    expect(await response.json()).toEqual({ ok: true, payments: expected });
    expect(reads.fullHistoryReads).toBe(0);
    expect(full.bills.some((bill) => bill.id === live.bill.id)).toBe(true);
  });

  it("checks unanswered payment prompts without reading history when none is waiting", async () => {
    await seedLiveOrderWithBill();
    await seedClosedHistory(30);
    const reads = readMeter();
    const runtime = () => createIntegrationRuntime({ ...testEnv(), SERAMET_DB: reads.db });

    expect(await runtime().checkPendingPrompts(tenantA)).toEqual({ checked: 0, results: [] });
    expect(reads.fullHistoryReads).toBe(0);

    // A prompt that has waiting long enough is found in the working set; the check then
    // runs on the full state as before, because its outcome is saved as a whole state.
    const asked = new Date(Date.now() - 5 * 60_000).toISOString();
    await insertStateRow(
      "payments:intents",
      {
        id: "INTENT-WAITING",
        tenantId: tenantA,
        branchId: branchA,
        invoiceIds: [],
        paymentMethodId: `wallet-${tenantA}`,
        providerConnectionId: "connection-that-is-gone",
        providerReference: "ws_CO_1",
        currency: "KES",
        amountRequestedMinor: 100_000,
        amountAuthorizedMinor: 0,
        amountCollectedMinor: 0,
        status: "AWAITING_CUSTOMER",
        idempotencyKey: "intent-waiting",
        createdBy: userA,
        createdAt: asked,
        updatedAt: asked,
        metadata: {},
      },
      { businessDate: asked.slice(0, 10), updatedAt: asked },
    );
    expect(await runtime().checkPendingPrompts(tenantA)).toEqual({
      checked: 1,
      results: [{ intentId: "INTENT-WAITING", outcome: "UNSUPPORTED" }],
    });
    expect(reads.fullHistoryReads).toBe(1);
  });

  it("projects authoritative POS orders and invoices and records refresh events atomically", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const created = await mutation(
      repository,
      "projection-order",
      "projection-order",
      "upsertOrderDraft",
      {
        draft: orderDraft("Projection"),
        targetStatus: "OPEN",
      },
    );
    const orderId = created.state.orders[0]!.id;
    await mutation(repository, "projection-kitchen", "projection-kitchen", "sendToKitchen", {
      orderId,
    });
    await mutation(
      repository,
      "projection-invoice",
      "projection-invoice",
      "prepareInvoiceForPayment",
      {
        orderId,
      },
    );

    const order = await database
      .prepare("SELECT branch_id,business_date,total_minor FROM orders WHERE tenant_id=? AND id=?")
      .bind(tenantA, orderId)
      .first<{ branch_id: string; business_date: string; total_minor: number }>();
    const invoice = await database
      .prepare("SELECT branch_id,business_date,total_minor FROM invoices WHERE tenant_id=?")
      .bind(tenantA)
      .first<{ branch_id: string; business_date: string; total_minor: number }>();
    const events = await database
      // Events written in the same millisecond tie on created_at and their ids are
      // random UUIDs, so order by the transaction revision each event carries.
      .prepare(
        "SELECT event_type FROM realtime_events WHERE tenant_id=? ORDER BY CAST(json_extract(payload_json,'$.revision') AS INTEGER),created_at,id",
      )
      .bind(tenantA)
      .all<{ event_type: string }>();

    expect(order).toMatchObject({ branch_id: branchA, total_minor: 100_000 });
    expect(invoice).toMatchObject({ branch_id: branchA, total_minor: 100_000 });
    expect(order?.business_date).toBe(invoice?.business_date);
    expect(events.results?.map((event) => event.event_type)).toEqual([
      "upsertOrderDraft",
      "sendToKitchen",
      "prepareInvoiceForPayment",
    ]);
  });

  it("allows only one concurrent mutation from the same base revision", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const results = await Promise.allSettled([
      mutation(repository, "race-a", "hash-a", "upsertOrderDraft", {
        draft: orderDraft("A"),
        targetStatus: "OPEN",
      }),
      mutation(repository, "race-b", "hash-b", "upsertOrderDraft", {
        draft: orderDraft("B"),
        targetStatus: "OPEN",
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await repository.loadState(tenantA)).orders).toHaveLength(1);
  });

  it("protects concurrent refunds and two-terminal invoice allocation", async () => {
    await insertProviderPayment("refund-source", "refund-source-ref");
    const refunds = await Promise.allSettled([
      insertRefund("refund-a", 700, "refund-correlation-a"),
      insertRefund("refund-b", 700, "refund-correlation-b"),
    ]);
    expect(refunds.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(refunds.filter((result) => result.status === "rejected")).toHaveLength(1);

    const stamp = new Date().toISOString();
    await database
      .prepare(
        `INSERT INTO invoices
        (tenant_id,id,branch_id,invoice_number,status,business_date,currency,total_minor,
         paid_minor,payload_json,created_at,updated_at)
       VALUES (?,?,?,'INV-RACE','OPEN','2026-08-30','KES',1000,0,'{}',?,?)`,
      )
      .bind(tenantA, "invoice-race", branchA, stamp, stamp)
      .run();
    await insertProviderPayment("terminal-a", "terminal-ref-a");
    await insertProviderPayment("terminal-b", "terminal-ref-b");
    const allocations = await Promise.allSettled([
      insertAllocation("allocation-a", "terminal-a", "invoice-race"),
      insertAllocation("allocation-b", "terminal-b", "invoice-race"),
    ]);
    expect(allocations.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(allocations.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await count("payment_allocations", tenantA)).toBe(1);
  });

  it("allows only one concurrent settlement posting and cash close", async () => {
    const stamp = new Date().toISOString();
    await database
      .prepare(
        `INSERT INTO settlement_batches
        (tenant_id,id,branch_id,connection_id,external_settlement_id,period_start,period_end,
         gross_minor,net_expected_minor,net_settled_minor,currency,status,payload_json,created_at,updated_at)
       VALUES (?,?,?,?,?,'2026-08-29','2026-08-30',1000,750,750,'KES','MATCHED','{}',?,?)`,
      )
      .bind(
        tenantA,
        "settlement-race",
        branchA,
        `provider-${tenantA}`,
        "external-settlement-race",
        stamp,
        stamp,
      )
      .run();
    const postings = await Promise.all([
      postSettlement("settlement-race"),
      postSettlement("settlement-race"),
    ]);
    expect(postings.map((result) => result.meta?.changes ?? 0).sort()).toEqual([0, 1]);

    await database
      .prepare(
        `INSERT INTO cash_drawer_sessions
        (tenant_id,id,branch_id,employee_id,status,opening_float_minor,expected_cash_minor,
         version,payload_json,opened_at)
       VALUES (?,?,?,?,'OPEN',500,500,1,'{}',?)`,
      )
      .bind(tenantA, "drawer-race", branchA, userA, stamp)
      .run();
    const closes = await Promise.all([closeDrawer("drawer-race"), closeDrawer("drawer-race")]);
    expect(closes.map((result) => result.meta?.changes ?? 0).sort()).toEqual([0, 1]);
  });

  it("deduplicates concurrent inventory movements and goods receipts", async () => {
    const stamp = new Date().toISOString();
    await database
      .prepare(
        `INSERT INTO warehouses (tenant_id,id,branch_id,code,name,active,payload_json)
       VALUES (?,?,?,'MAIN','Main store',1,'{}')`,
      )
      .bind(tenantA, "warehouse-a", branchA)
      .run();
    await database
      .prepare(
        `INSERT INTO inventory_items (tenant_id,id,sku,name,unit,active,payload_json)
       VALUES (?,?,'ITEM-A','Item A','EA',1,'{}')`,
      )
      .bind(tenantA, "item-a")
      .run();
    const movements = await Promise.allSettled([
      insertInventoryMovement("movement-a", "stock-command-a", stamp),
      insertInventoryMovement("movement-b", "stock-command-a", stamp),
    ]);
    expect(movements.filter((result) => result.status === "fulfilled")).toHaveLength(1);

    await database
      .prepare(
        `INSERT INTO purchase_orders
        (tenant_id,id,branch_id,purchase_order_number,status,currency,total_minor,payload_json,created_at,updated_at)
       VALUES (?,?,?,'PO-RACE','APPROVED','KES',1000,'{}',?,?)`,
      )
      .bind(tenantA, "po-race", branchA, stamp, stamp)
      .run();
    const receipts = await Promise.allSettled([
      insertGoodsReceipt("goods-a", "goods-command-a", stamp),
      insertGoodsReceipt("goods-b", "goods-command-a", stamp),
    ]);
    expect(receipts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await count("goods_receipts", tenantA)).toBe(1);
  });

  it("rejects duplicate provider transaction references across branches", async () => {
    await insertProviderPayment("payment-1", "provider-reference-1");
    await expect(insertProviderPayment("payment-2", "provider-reference-1")).rejects.toThrow();
    expect(await count("payment_transactions", tenantA)).toBe(1);
  });

  it("validates tenant-bound bearer sessions and rejects revoked devices", async () => {
    const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
    const request = new Request("https://seramet.test/api", {
      headers: { authorization: `Bearer ${token}`, "x-seramet-branch-id": branchA },
    });
    const actor = await authenticateSerametRequest(request, testEnv());
    expect(actor.tenantId).toBe(tenantA);
    expect(actor.deviceId).toBe(deviceA);
    await database
      .prepare(
        "UPDATE hardware_devices SET trust_status='REVOKED', revoked_at=? WHERE tenant_id=? AND id=?",
      )
      .bind(new Date().toISOString(), tenantA, deviceA)
      .run();
    await expect(authenticateSerametRequest(request, testEnv())).rejects.toThrow(
      /Device is not active/,
    );
  });

  it("skips unchanged transaction snapshots only after authenticating and authorizing the branch", async () => {
    const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
    const env = {
      ...testEnv(),
      SERAMET_ENVIRONMENT: "development",
      SERAMET_IDENTITY_PROVIDER: "internal",
    };
    const read = (branch: string, bearer = token) =>
      handleSerametApiRequest(
        new Request(
          `http://localhost/api/seramet/transactions?branchId=${branch}&knownRevision=0`,
          { headers: { authorization: `Bearer ${bearer}`, "x-seramet-branch-id": branchA } },
        ),
        env,
      );
    const response = await read(branchA);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, unchanged: true, revision: 0 });
    expect((await read("branch-b")).status).toBe(403);
    await database
      .prepare("UPDATE auth_sessions SET revoked_at=? WHERE tenant_id=? AND id=?")
      .bind(new Date().toISOString(), tenantA, sessionA)
      .run();
    expect((await read(branchA)).status).toBe(401);
  });

  it("protects marketplace alerts and controls with permissions and branch scope", async () => {
    const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
    const env = {
      ...testEnv(),
      SERAMET_ENVIRONMENT: "development",
      SERAMET_IDENTITY_PROVIDER: "internal",
    };
    const request = (path: string, body?: object, bearer = token) =>
      handleSerametApiRequest(
        new Request(`http://localhost/api/seramet/integrations/marketplace/${path}`, {
          method: body ? "POST" : "GET",
          headers: {
            authorization: `Bearer ${bearer}`,
            "x-seramet-branch-id": branchA,
            "content-type": "application/json",
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        env,
      );
    expect((await request(`attention?branchId=${branchA}`)).status).toBe(403);
    expect(
      (
        await request("ready-time", {
          branchId: branchA,
          orderId: "missing",
          readyAt: new Date().toISOString(),
        })
      ).status,
    ).toBe(403);
    expect(
      (await request("store-status", { connectionId: "missing", status: "OPEN" })).status,
    ).toBe(403);
    await database
      .prepare("INSERT INTO role_permissions VALUES (?,?,?)")
      .bind(tenantA, `role-${tenantA}`, permissions.integrationsOrdersManage)
      .run();
    await hydrateSeededTenantsForTests(database, env);
    expect((await request(`attention?branchId=${branchA}`)).status).toBe(200);
    expect((await request("attention?branchId=branch-b")).status).toBe(403);
    expect(
      (
        await request("ready-time", {
          branchId: "branch-b",
          orderId: "missing",
          readyAt: new Date().toISOString(),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request("decision", {
          branchId: "branch-b",
          orderId: "missing",
          decision: "ACCEPT",
          prepMinutes: 10,
        })
      ).status,
    ).toBe(403);
    expect((await request(`attention?branchId=${branchA}`, undefined, "invalid")).status).toBe(401);
  });

  it("returns saved online prices to the POS without exposing import metadata or other branches", async () => {
    const stamp = new Date().toISOString();
    await database
      .prepare(
        `INSERT INTO menu_catalog_items
      (tenant_id,id,code,name,category_code,selling_price_minor,currency,payload_json,created_at,updated_at)
      VALUES (?,'pilau','00069','Beef Pilau','PILAU',90000,'KES',?,?,?)`,
      )
      .bind(
        tenantA,
        JSON.stringify({ onlinePriceMinor: 109000, privateImportNote: "not-for-pos" }),
        stamp,
        stamp,
      )
      .run();
    await database
      .prepare(
        `INSERT INTO menu_item_branch_settings
      (tenant_id,branch_id,menu_item_id,available,updated_at) VALUES (?,?,'pilau',1,?)`,
      )
      .bind(tenantA, branchA, stamp)
      .run();
    const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
    const env = {
      ...testEnv(),
      SERAMET_ENVIRONMENT: "development",
      SERAMET_IDENTITY_PROVIDER: "internal",
    };
    const read = (branch = branchA) =>
      handleSerametApiRequest(
        new Request(`http://localhost/api/seramet/menu/catalog?branchId=${branch}`, {
          headers: { authorization: `Bearer ${token}`, "x-seramet-branch-id": branchA },
        }),
        env,
      );
    const response = await read();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { items: Array<Record<string, unknown>> };
    expect(body.items[0]).toMatchObject({
      id: "pilau",
      effective_price_minor: 90000,
      online_price_minor: 109000,
    });
    expect(body.items[0]).not.toHaveProperty("payload_json");
    expect(JSON.stringify(body)).not.toContain("not-for-pos");
    expect((await read("branch-b")).status).toBe(403);
    await database
      .prepare("UPDATE menu_catalog_items SET payload_json=? WHERE tenant_id=? AND id='pilau'")
      .bind(JSON.stringify({ onlinePriceMinor: -1 }), tenantA)
      .run();
    const malformed = (await (await read()).json()) as { items: Array<Record<string, unknown>> };
    expect(malformed.items[0]?.online_price_minor).toBeNull();
  });

  it("rejects development headers in production", async () => {
    const request = new Request("https://seramet.test/api", {
      headers: { "x-seramet-dev-auth": "enabled" },
    });
    await expect(authenticateSerametRequest(request, testEnv())).rejects.toThrow(
      /Bearer authentication required/,
    );
  });

  it("invalidates every session after a credential version change", async () => {
    const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
    await database
      .prepare("UPDATE users SET password_version=2 WHERE tenant_id=? AND id=?")
      .bind(tenantA, userA)
      .run();
    await expect(
      authenticateSerametRequest(
        new Request("https://seramet.test/api", {
          headers: { authorization: `Bearer ${token}` },
        }),
        testEnv(),
      ),
    ).rejects.toThrow(/credential change/);
  });

  it("syncs the same offline cash-order command exactly once", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
    const command = {
      id: "offline-command-a",
      tenantId: tenantA,
      branchId: branchA,
      deviceId: deviceA,
      actorId: userA,
      commandType: "upsertOrderDraft" as const,
      payload: { draft: orderDraft("Offline"), targetStatus: "OPEN" },
      createdAt: new Date().toISOString(),
      clientSequence: 1,
      idempotencyKey: "offline-order-a",
      syncStatus: "PENDING" as const,
      correlationId: "offline-correlation-a",
      localEffects: { kotPrinted: true },
    };
    const response = await handleOfflineSyncApi(
      new Request("https://seramet.test/api/seramet/offline/sync", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ commands: [command, command] }),
      }),
      testEnv(),
      repository,
    );
    const body = (await response!.json()) as {
      commands: Array<{ status: string; printPolicy?: string }>;
    };
    expect(body.commands.map((item) => item.status)).toEqual(["accepted", "duplicate"]);
    expect(body.commands[0]?.printPolicy).toBe("ALREADY_PRINTED_LOCAL");
    expect((await repository.loadState(tenantA)).orders).toHaveLength(1);
  });

  it.each(["SYNCED", "SYNCING", "FAILED", "CONFLICT"])(
    "rejects an altered offline payload before replaying a %s command",
    async (syncStatus) => {
      const repository = new D1AuthoritativeTransactionRepository(database);
      const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
      const command = {
        id: "offline-bound-command",
        tenantId: tenantA,
        branchId: branchA,
        deviceId: deviceA,
        actorId: userA,
        commandType: "upsertOrderDraft",
        payload: { draft: orderDraft("Original offline sale"), targetStatus: "OPEN" },
        createdAt: new Date().toISOString(),
        clientSequence: 1,
        idempotencyKey: "offline-bound-key",
        syncStatus: "PENDING",
        correlationId: "offline-bound-correlation",
      };
      const sync = (input: typeof command) =>
        handleOfflineSyncApi(
          new Request("https://seramet.test/api/seramet/offline/sync", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ commands: [input] }),
          }),
          testEnv(),
          new D1AuthoritativeTransactionRepository(database),
        );
      await sync(command);
      await database
        .prepare("UPDATE offline_commands SET sync_status=? WHERE tenant_id=?")
        .bind(syncStatus, tenantA)
        .run();
      const before = await repository.loadState(tenantA);
      const stored = await database
        .prepare("SELECT * FROM offline_commands WHERE tenant_id=?")
        .bind(tenantA)
        .first();
      await expect(
        sync({
          ...command,
          payload: { ...command.payload, draft: orderDraft("Altered offline sale") },
        }),
      ).rejects.toMatchObject({ status: 409, code: "DUPLICATE" });
      expect(await repository.loadState(tenantA)).toEqual(before);
      expect(
        await database
          .prepare("SELECT * FROM offline_commands WHERE tenant_id=?")
          .bind(tenantA)
          .first(),
      ).toEqual(stored);
      expect(await count("mutation_commits", tenantA)).toBe(1);
    },
  );

  it.each(["id", "branchId", "deviceId", "actorId", "commandType", "clientSequence"])(
    "binds offline replay to the original %s without disclosing its stored result",
    async (field) => {
      const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
      const command = {
        id: "offline-owner-command",
        tenantId: tenantA,
        branchId: branchA,
        deviceId: deviceA,
        actorId: userA,
        commandType: "upsertOrderDraft",
        payload: { draft: orderDraft("Offline owner"), targetStatus: "OPEN" },
        createdAt: new Date().toISOString(),
        clientSequence: 1,
        idempotencyKey: "offline-owner-key",
        syncStatus: "PENDING",
        correlationId: "offline-owner-correlation",
      };
      const sync = () =>
        handleOfflineSyncApi(
          new Request("https://seramet.test/api/seramet/offline/sync", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ commands: [command] }),
          }),
          testEnv(),
          new D1AuthoritativeTransactionRepository(database),
        );
      await sync();
      // Model an existing key owned by a different immutable command identity.
      const original = { ...command, [field]: field === "clientSequence" ? 2 : "other" };
      await database
        .prepare("UPDATE offline_commands SET payload_json=? WHERE tenant_id=?")
        .bind(JSON.stringify(original), tenantA)
        .run();
      await expect(sync()).rejects.toMatchObject({ status: 409, code: "DUPLICATE" });
      expect(await count("mutation_commits", tenantA)).toBe(1);
    },
  );

  it.each(["missing invoice", "missing cash method"])(
    "never acknowledges an offline cash collection with %s as synchronized",
    async (missing) => {
      await database
        .prepare(
          "INSERT INTO permissions (code,description) VALUES ('payments.record','Cash recording') ON CONFLICT DO NOTHING",
        )
        .run();
      await database
        .prepare("INSERT INTO role_permissions VALUES (?,?,'payments.record')")
        .bind(tenantA, `role-${tenantA}`)
        .run();
      const invoiceId =
        missing === "missing invoice" ? "missing" : (await seedLiveOrderWithBill()).bill.id;
      const repository = new D1AuthoritativeTransactionRepository(database);
      const before = await repository.loadState(tenantA);
      const revision = await repository.revision(tenantA);
      const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
      await expect(
        handleOfflineSyncApi(
          new Request("https://seramet.test/api/seramet/offline/sync", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({
              commands: [
                {
                  id: "offline-cash-missing",
                  tenantId: tenantA,
                  branchId: branchA,
                  deviceId: deviceA,
                  actorId: userA,
                  commandType: "recordCashPayment",
                  payload: {
                    invoiceId,
                    input: { received: 1000, cashier: userA, terminal: deviceA },
                  },
                  createdAt: new Date().toISOString(),
                  clientSequence: 1,
                  idempotencyKey: "offline-cash-missing-key",
                  syncStatus: "PENDING",
                  correlationId: "offline-cash-missing-correlation",
                },
              ],
            }),
          }),
          testEnv(),
          repository,
        ),
      ).rejects.toThrow(/invoice|cash payment method/i);
      expect(await repository.loadState(tenantA)).toEqual(before);
      expect(await repository.revision(tenantA)).toBe(revision);
      expect(
        await database
          .prepare("SELECT sync_status FROM offline_commands WHERE tenant_id=?")
          .bind(tenantA)
          .first("sync_status"),
      ).toBe("FAILED");
    },
  );

  it("syncs sequential offline commands from one cached revision without losing either command", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
    const command = (sequence: number) => ({
      id: `offline-sequence-${sequence}`,
      tenantId: tenantA,
      branchId: branchA,
      deviceId: deviceA,
      actorId: userA,
      commandType: "upsertOrderDraft" as const,
      payload: { draft: orderDraft(`Offline ${sequence}`), targetStatus: "OPEN" },
      createdAt: new Date(Date.now() + sequence).toISOString(),
      clientSequence: sequence,
      idempotencyKey: `offline-sequence-key-${sequence}`,
      expectedRevision: 0,
      syncStatus: "PENDING" as const,
      correlationId: `offline-sequence-correlation-${sequence}`,
    });
    const response = await handleOfflineSyncApi(
      new Request("https://seramet.test/api/seramet/offline/sync", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ commands: [command(2), command(1)] }),
      }),
      testEnv(),
      repository,
    );
    const body = (await response!.json()) as {
      commands: Array<{ status: string; revision?: number }>;
    };

    expect(body.commands.map((item) => item.status)).toEqual(["accepted", "accepted"]);
    expect(body.commands.map((item) => item.revision)).toEqual([1, 2]);
    expect((await repository.loadState(tenantA)).orders).toHaveLength(2);
  });

  it("blocks digital payment commands from the offline synchronization path", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const token = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
    const command = {
      id: "offline-digital",
      tenantId: tenantA,
      branchId: branchA,
      deviceId: deviceA,
      actorId: userA,
      commandType: "applyConfiguredPayment",
      payload: { invoiceId: "invoice-a", paymentMethodId: "wallet-a", amountMinor: 1000 },
      createdAt: new Date().toISOString(),
      clientSequence: 2,
      idempotencyKey: "offline-digital-a",
      syncStatus: "PENDING",
      correlationId: "offline-digital-correlation",
    };
    await expect(
      handleOfflineSyncApi(
        new Request("https://seramet.test/api/seramet/offline/sync", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ commands: [command] }),
        }),
        testEnv(),
        repository,
      ),
    ).rejects.toThrow(/Only configured cash collection/);
  });

  it("allocates document numbers without collisions", async () => {
    const service = new DocumentNumberingService(database);
    const values = await Promise.all(
      Array.from({ length: 25 }, () =>
        service.next({
          tenantId: tenantA,
          branchId: branchA,
          documentType: "RECEIPT",
          businessDate: "2026-08-30",
          prefix: "RCP",
          padding: 6,
        }),
      ),
    );
    expect(new Set(values.map((value) => value.number)).size).toBe(25);
  });

  it("keeps authoritative audit and confirmed payment records immutable", async () => {
    await insertProviderPayment("immutable-payment", "immutable-ref");
    await expect(
      database
        .prepare("UPDATE payment_transactions SET amount_minor=1 WHERE tenant_id=? AND id=?")
        .bind(tenantA, "immutable-payment")
        .run(),
    ).rejects.toThrow(/CONFIRMED_PAYMENT_IMMUTABLE/);
    await database
      .prepare(
        `INSERT INTO audit_events (tenant_id,id,actor_id,action,entity_type,entity_id,correlation_id,metadata_json,created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        tenantA,
        "audit-a",
        userA,
        "TEST",
        "TEST",
        "record-a",
        "audit-correlation",
        "{}",
        new Date().toISOString(),
      )
      .run();
    await expect(
      database
        .prepare("DELETE FROM audit_events WHERE tenant_id=? AND id=?")
        .bind(tenantA, "audit-a")
        .run(),
    ).rejects.toThrow(/AUDIT_IMMUTABLE/);
  });

  it("persists worker failure and dead-letters at the configured attempt limit", async () => {
    const stamp = new Date().toISOString();
    await database
      .prepare(
        `INSERT INTO worker_jobs (tenant_id,id,job_type,payload_json,idempotency_key,correlation_id,
       status,attempt_count,max_attempts,scheduled_at,created_at,updated_at)
       VALUES (?,?,?,'{}',?,?,'PENDING',0,1,?,?,?)`,
      )
      .bind(
        tenantA,
        "worker-failure",
        "UNKNOWN_JOB",
        "worker-failure-key",
        "worker-correlation",
        stamp,
        stamp,
        stamp,
      )
      .run();
    let acknowledged = false;
    let retried = false;
    const body: SerametWorkerMessage = {
      kind: "worker-job",
      tenantId: tenantA,
      jobId: "worker-failure",
      correlationId: "worker-correlation",
    };
    await handleWorkerQueue(
      {
        queue: "test",
        messages: [
          {
            id: "message-a",
            timestamp: new Date(),
            body,
            attempts: 1,
            ack: () => {
              acknowledged = true;
            },
            retry: () => {
              retried = true;
            },
          },
        ],
      },
      testEnv(),
    );
    const row = await database
      .prepare("SELECT status,last_error FROM worker_jobs WHERE tenant_id=? AND id=?")
      .bind(tenantA, "worker-failure")
      .first<{ status: string; last_error: string }>();
    expect(row?.status).toBe("DEAD_LETTER");
    expect(row?.last_error).toMatch(/No live worker implementation/);
    expect(acknowledged).toBe(true);
    expect(retried).toBe(false);
  });

  it("acknowledges an audited no-replay hold without running or altering the original job", async () => {
    const stamp = new Date().toISOString();
    const hold = {
      seramet_recovery_hold: {
        version: 1,
        disposition: "NO_REPLAY",
        batch_id: "12345678-1234-4123-8123-123456789abc",
        snapshot_sha256: "a".repeat(64),
        original_status: "RUNNING",
      },
    };
    await database
      .prepare(
        `INSERT INTO worker_jobs
       (tenant_id,id,job_type,payload_json,idempotency_key,correlation_id,status,attempt_count,scheduled_at,created_at,updated_at,last_error,result_json)
       VALUES (?,'held-job','MUST_NOT_EXECUTE','{}','held-key','held-correlation','FAILED',3,?,?,?,'Original diagnostic',?)`,
      )
      .bind(tenantA, stamp, stamp, stamp, JSON.stringify(hold))
      .run();
    const before = await database
      .prepare("SELECT * FROM worker_jobs WHERE tenant_id=? AND id='held-job'")
      .bind(tenantA)
      .first();
    let acknowledged = false,
      retried = false;
    await handleWorkerQueue(
      {
        queue: "disposable",
        messages: [
          {
            id: "held-message",
            timestamp: new Date(),
            attempts: 1,
            body: {
              kind: "worker-job",
              tenantId: tenantA,
              jobId: "held-job",
              correlationId: "held-correlation",
            },
            ack: () => {
              acknowledged = true;
            },
            retry: () => {
              retried = true;
            },
          },
        ],
      },
      testEnv(),
    );
    expect(acknowledged).toBe(true);
    expect(retried).toBe(false);
    expect(
      await database
        .prepare("SELECT * FROM worker_jobs WHERE tenant_id=? AND id='held-job'")
        .bind(tenantA)
        .first(),
    ).toEqual(before);
    expect(
      await database
        .prepare(
          "SELECT COUNT(*) count FROM realtime_events WHERE tenant_id=? AND entity_id='held-job'",
        )
        .bind(tenantA)
        .first("count"),
    ).toBe(0);
  });

  it.each([
    "null",
    "[]",
    "not-json",
    '{"seramet_recovery_hold":{"version":1,"disposition":"NO_REPLAY"}}',
  ])(
    "does not treat unaudited FAILED result %s as an approved terminal hold",
    async (resultJson) => {
      const stamp = new Date().toISOString();
      await database
        .prepare(
          `INSERT INTO worker_jobs
       (tenant_id,id,job_type,payload_json,idempotency_key,correlation_id,status,scheduled_at,created_at,updated_at,result_json)
       VALUES (?,'invalid-hold','MUST_NOT_EXECUTE','{}','invalid-hold-key','invalid-correlation','FAILED',?,?,?,?)`,
        )
        .bind(tenantA, stamp, stamp, stamp, resultJson)
        .run();
      let acknowledged = false,
        retried = false;
      await handleWorkerQueue(
        {
          queue: "disposable",
          messages: [
            {
              id: "invalid-message",
              timestamp: new Date(),
              attempts: 1,
              body: {
                kind: "worker-job",
                tenantId: tenantA,
                jobId: "invalid-hold",
                correlationId: "invalid-correlation",
              },
              ack: () => {
                acknowledged = true;
              },
              retry: () => {
                retried = true;
              },
            },
          ],
        },
        testEnv(),
      );
      expect(acknowledged).toBe(false);
      expect(retried).toBe(true);
      expect(
        await database
          .prepare("SELECT attempt_count FROM worker_jobs WHERE tenant_id=? AND id='invalid-hold'")
          .bind(tenantA)
          .first("attempt_count"),
      ).toBe(0);
    },
  );

  it("completes a worker job without publishing a real-time notice", async () => {
    const stamp = new Date().toISOString();
    await database
      .prepare(
        `INSERT INTO worker_jobs (tenant_id,id,branch_id,job_type,payload_json,idempotency_key,
         correlation_id,status,attempt_count,max_attempts,scheduled_at,created_at,updated_at)
         VALUES (?,?,?,'EOD_AGGREGATION','{}',?,?,'PENDING',0,3,?,?,?)`,
      )
      .bind(
        tenantA,
        "worker-success",
        branchA,
        "worker-success-key",
        "worker-success-correlation",
        stamp,
        stamp,
        stamp,
      )
      .run();
    let acknowledged = false;
    await handleWorkerQueue(
      {
        queue: "test",
        messages: [
          {
            id: "message-success",
            timestamp: new Date(),
            body: {
              kind: "worker-job",
              tenantId: tenantA,
              jobId: "worker-success",
              correlationId: "worker-success-correlation",
            },
            attempts: 1,
            ack: () => {
              acknowledged = true;
            },
            retry: () => undefined,
          },
        ],
      },
      testEnv(),
    );
    const job = await database
      .prepare("SELECT status FROM worker_jobs WHERE tenant_id=? AND id=?")
      .bind(tenantA, "worker-success")
      .first<{ status: string }>();
    const event = await database
      .prepare("SELECT event_type FROM realtime_events WHERE tenant_id=? AND entity_id=?")
      .bind(tenantA, "worker-success")
      .first<{ event_type: string }>();
    expect(job?.status).toBe("SUCCEEDED");
    // No screen listens to worker notices; writing one per job only filled the database.
    expect(event).toBeNull();
    expect(acknowledged).toBe(true);
  });

  it("prunes succeeded maintenance jobs after a day and real-time notices once expired", async () => {
    const now = new Date("2026-11-10T12:07:00.000Z");
    const old = "2026-11-08T12:00:00.000Z";
    const recent = "2026-11-10T11:00:00.000Z";
    const job = (id: string, type: string, status: string, created: string) =>
      database
        .prepare(
          `INSERT INTO worker_jobs (tenant_id,id,job_type,payload_json,idempotency_key,
           correlation_id,status,attempt_count,max_attempts,scheduled_at,created_at,updated_at)
           VALUES (?,?,?,'{}',?,?,?,1,3,?,?,?)`,
        )
        .bind(
          tenantA,
          id,
          type,
          `${id}-key`,
          `${id}-correlation`,
          status,
          created,
          created,
          created,
        )
        .run();
    await job("old-maintenance", "CRM_CAMPAIGN_DISPATCH", "SUCCEEDED", old);
    await job("recent-maintenance", "CRM_CAMPAIGN_DISPATCH", "SUCCEEDED", recent);
    await job("old-failed", "CRM_CAMPAIGN_DISPATCH", "DEAD_LETTER", old);
    await job("old-email", "DAILY_SUMMARY_EMAIL", "SUCCEEDED", old);
    const event = (id: string, expiresAt: string | null) =>
      database
        .prepare(
          `INSERT INTO realtime_events (tenant_id,id,branch_id,topic,entity_type,entity_id,
           event_type,correlation_id,payload_json,created_at,expires_at)
           VALUES (?,?,NULL,'transactions','TRANSACTION_COMMAND',?,'X',?,'{}',?,?)`,
        )
        .bind(tenantA, id, id, id, old, expiresAt)
        .run();
    await event("expired-event", "2026-11-09T12:00:00.000Z");
    await event("live-event", "2026-11-11T12:00:00.000Z");
    await event("permanent-event", null);

    expect(await pruneOperationalHistory(database, now)).toEqual({ jobs: 1, events: 1, emails: 0 });
    const jobs = await database
      .prepare("SELECT id FROM worker_jobs WHERE tenant_id=? AND id IN (?,?,?,?) ORDER BY id")
      .bind(tenantA, "old-maintenance", "recent-maintenance", "old-failed", "old-email")
      .all<{ id: string }>();
    expect(jobs.results?.map((row) => row.id)).toEqual([
      "old-email",
      "old-failed",
      "recent-maintenance",
    ]);
    const events = await database
      .prepare("SELECT id FROM realtime_events WHERE tenant_id=? AND id IN (?,?,?) ORDER BY id")
      .bind(tenantA, "expired-event", "live-event", "permanent-event")
      .all<{ id: string }>();
    expect(events.results?.map((row) => row.id)).toEqual(["live-event", "permanent-event"]);
    // An event without an expiry stays protected by the database itself.
    await expect(
      database
        .prepare("DELETE FROM realtime_events WHERE tenant_id=? AND id=?")
        .bind(tenantA, "permanent-event")
        .run(),
    ).rejects.toThrow("append-only");
  });

  it("previews and idempotently imports a mapped legacy snapshot with reconciled totals", async () => {
    const repository = new D1AuthoritativeTransactionRepository(database);
    const created = await mutation(
      repository,
      "migration-source",
      "migration-source-hash",
      "upsertOrderDraft",
      {
        draft: orderDraft("Migrated"),
        targetStatus: "OPEN",
      },
    );
    const source = structuredClone(created.state);
    source.tenantId = "legacy-tenant";
    source.orders.forEach((order) => {
      order.tenantId = "legacy-tenant";
      order.branchId = "legacy-branch";
      order.branch = "Legacy Branch";
    });
    const service = new SnapshotMigrationService(database, repository);
    const preview = await service.preview({
      source,
      actor: actor(),
      branchMap: { "legacy-branch": branchA },
    });
    expect(preview.report.invalidReferences).toEqual([]);
    expect(preview.report.recordsRead["orders"]).toBe(1);
    expect(preview.report.financialTotalsAfter).toEqual(preview.report.financialTotalsBefore);
    const applied = await service.apply({
      source,
      actor: actor(),
      branchMap: { "legacy-branch": branchA },
    });
    const duplicate = await service.apply({
      source,
      actor: actor(),
      branchMap: { "legacy-branch": branchA },
    });
    expect(applied.status).toBe("SUCCEEDED");
    expect(duplicate.sourceChecksum).toBe(applied.sourceChecksum);
    expect(await count("data_migration_runs", tenantA)).toBe(1);
    expect((await repository.loadState(tenantA)).orders[0]?.branchId).toBe(branchA);
  });

  it("enforces shared database rate limits and secure file boundaries", async () => {
    const limiter = new DatabaseRateLimiter(database);
    await limiter.consume("tenant-a:user-a", {
      bucket: "test-sensitive",
      limit: 2,
      windowSeconds: 60,
    });
    await limiter.consume("tenant-a:user-a", {
      bucket: "test-sensitive",
      limit: 2,
      windowSeconds: 60,
    });
    await expect(
      limiter.consume("tenant-a:user-a", {
        bucket: "test-sensitive",
        limit: 2,
        windowSeconds: 60,
      }),
    ).rejects.toThrow(/Rate limit exceeded/);
    await expect(
      validateImportFile({
        kind: "SETTLEMENT",
        filename: "../statement.csv",
        contentType: "text/csv",
        bytes: new TextEncoder().encode("a,b"),
      }),
    ).rejects.toThrow(/filename is unsafe/);
    await expect(
      validateImportFile({
        kind: "BANK",
        filename: "statement.xlsx",
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        bytes: new TextEncoder().encode("not-a-workbook"),
      }),
    ).rejects.toThrow(/signature is invalid/);
  });

  it("isolates two restaurants with two branches each on every read path", async () => {
    // Audit 2026-12-13: one matrix proving a token, query string or header can never cross
    // a restaurant or a branch the user is not assigned to.
    const stamp = new Date().toISOString();
    const addBranch = async (tenantId: string, branchId: string) =>
      database
        .prepare(
          `INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json)
           VALUES (?,?,?,?,'Africa/Nairobi',240,1,?)`,
        )
        .bind(
          tenantId,
          branchId,
          branchId,
          branchId,
          JSON.stringify({ id: branchId, tenantId, code: branchId, name: branchId, active: true }),
        )
        .run();
    await addBranch(tenantA, "branch-a2");
    await addBranch(tenantB, "branch-b2");
    for (const [tenantId, branchId] of [
      [tenantA, branchA],
      [tenantA, "branch-a2"],
      [tenantB, "branch-b"],
      [tenantB, "branch-b2"],
    ]) {
      await database
        .prepare(
          `INSERT INTO authoritative_records
          (tenant_id,entity_type,entity_id,branch_id,status,payload_json,version,created_at,updated_at)
         VALUES (?,'state:orders',?,?,'OPEN',?,1,?,?)`,
        )
        .bind(
          tenantId,
          `order-${branchId}`,
          branchId,
          JSON.stringify({ id: `order-${branchId}` }),
          stamp,
          stamp,
        )
        .run();
    }
    // A second user in restaurant A assigned to both of its branches.
    await database
      .prepare(
        "INSERT INTO users (tenant_id,id,email,name,password_version,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,1,1,'{}',?,?)",
      )
      .bind(tenantA, "owner-a", "owner-a@test.local", "owner-a", stamp, stamp)
      .run();
    // The owner's role may also switch between assigned branches.
    await database
      .prepare(
        "INSERT INTO roles (tenant_id,id,code,name,active,payload_json) VALUES (?,?,?,?,1,'{}')",
      )
      .bind(tenantA, "role-owner-a", "OWNER", "Owner")
      .run();
    for (const code of [permissions.ordersView, permissions.branchSwitch]) {
      await database
        .prepare("INSERT INTO permissions (code,description) VALUES (?,?) ON CONFLICT DO NOTHING")
        .bind(code, code)
        .run();
      await database
        .prepare("INSERT INTO role_permissions VALUES (?,?,?)")
        .bind(tenantA, "role-owner-a", code)
        .run();
    }
    await database
      .prepare("INSERT INTO user_roles VALUES (?,?,?)")
      .bind(tenantA, "owner-a", "role-owner-a")
      .run();
    for (const branchId of [branchA, "branch-a2"]) {
      await database
        .prepare("INSERT INTO user_branches VALUES (?,?,?)")
        .bind(tenantA, "owner-a", branchId)
        .run();
    }
    await database
      .prepare(
        `INSERT INTO auth_sessions (tenant_id,id,user_id,device_id,issued_at,expires_at,last_seen_at,token_version,metadata_json)
         VALUES (?,?,?,?,?,?,?,1,'{}')`,
      )
      .bind(
        tenantA,
        "session-owner-a",
        "owner-a",
        deviceA,
        stamp,
        new Date(Date.now() + 3_600_000).toISOString(),
        stamp,
      )
      .run();

    const cashier = await signToken({ tid: tenantA, sub: userA, sid: sessionA, deviceId: deviceA });
    const owner = await signToken({
      tid: tenantA,
      sub: "owner-a",
      sid: "session-owner-a",
      deviceId: deviceA,
    });
    const read = async (token: string, branchId: string, headerBranch = branchId) => {
      let response: Response | null | undefined;
      try {
        response = await handleOperationsApi(
          new Request(`https://seramet.test/api/seramet/query/orders?branchId=${branchId}`, {
            headers: { authorization: `Bearer ${token}`, "x-seramet-branch-id": headerBranch },
          }),
          testEnv(),
        );
      } catch (error) {
        // Authentication refusals are thrown and turned into responses by the outer router.
        const status = (error as { status?: number }).status;
        if (typeof status !== "number") throw error;
        return { status, ids: [] as string[] };
      }
      const body =
        response!.status === 200
          ? ((await response!.json()) as { items: Array<{ id?: string; entityId?: string }> })
          : null;
      return {
        status: response!.status,
        ids: body?.items.map((item) => JSON.stringify(item)) ?? [],
      };
    };
    const onlyOrderOf = (result: { ids: string[] }, branchId: string) => {
      expect(result.ids.length).toBeGreaterThan(0);
      // Quoted, so order-branch-a does not also match order-branch-a2.
      expect(result.ids.every((item) => item.includes(`"order-${branchId}"`))).toBe(true);
    };

    // The cashier sees only the one branch assigned to them.
    const own = await read(cashier, branchA);
    expect(own.status).toBe(200);
    onlyOrderOf(own, branchA);
    for (const branchId of ["branch-a2", "branch-b", "branch-b2"]) {
      expect((await read(cashier, branchId)).status).toBe(403);
    }
    // A header naming an assigned branch does not unlock another branch in the query.
    expect((await read(cashier, "branch-a2", branchA)).status).toBe(403);
    expect((await read(cashier, "branch-b", branchA)).status).toBe(403);

    // The owner sees each of restaurant A's branches, each with only its own orders.
    for (const branchId of [branchA, "branch-a2"]) {
      const result = await read(owner, branchId);
      expect(result.status).toBe(200);
      onlyOrderOf(result, branchId);
    }
    for (const branchId of ["branch-b", "branch-b2"]) {
      expect((await read(owner, branchId)).status).toBe(403);
    }

    // A token that claims restaurant B for restaurant A's user and session is refused.
    const forged = await signToken({ tid: tenantB, sub: userA, sid: sessionA, deviceId: deviceA });
    expect([401, 403]).toContain((await read(forged, "branch-b")).status);

    // Removing a branch assignment takes effect on the next request.
    await database
      .prepare("DELETE FROM user_branches WHERE tenant_id=? AND user_id=? AND branch_id=?")
      .bind(tenantA, "owner-a", "branch-a2")
      .run();
    expect((await read(owner, "branch-a2")).status).toBe(403);
    expect((await read(owner, branchA)).status).toBe(200);

    // A deactivated user loses every branch.
    await database
      .prepare("UPDATE users SET active=0 WHERE tenant_id=? AND id=?")
      .bind(tenantA, "owner-a")
      .run();
    expect([401, 403]).toContain((await read(owner, branchA)).status);
  });
});

function testEnv(): SerametEnv {
  return {
    SERAMET_DB: database,
    SERAMET_ENVIRONMENT: "production",
    SERAMET_JWT_SECRET: jwtSecret,
    SERAMET_JWT_ISSUER: issuer,
    SERAMET_JWT_AUDIENCE: audience,
  };
}

async function seedTenant(
  db: SqliteD1TestDatabase,
  tenantId: string,
  branchId: string,
  userId: string,
) {
  const stamp = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,1,?,?,?)`,
    )
    .bind(
      tenantId,
      tenantId,
      tenantId,
      tenantId,
      "KES",
      "Africa/Nairobi",
      "en-KE",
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
  await db
    .prepare(
      `INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json)
     VALUES (?,?,?,?,?,240,1,?)`,
    )
    .bind(
      tenantId,
      branchId,
      branchId,
      branchId,
      "Africa/Nairobi",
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
  for (const code of [
    "orders.view",
    "orders.create",
    "orders.update",
    "payments.collect",
    "settings.hardware.manage",
    "inventory.adjust",
  ]) {
    await db
      .prepare("INSERT INTO permissions (code,description) VALUES (?,?) ON CONFLICT DO NOTHING")
      .bind(code, code)
      .run();
  }
  await db
    .prepare(
      "INSERT INTO roles (tenant_id,id,code,name,active,payload_json) VALUES (?,?,?,?,1,'{}')",
    )
    .bind(tenantId, `role-${tenantId}`, "MANAGER", "Manager")
    .run();
  for (const code of [
    "orders.view",
    "orders.create",
    "orders.update",
    "payments.collect",
    "settings.hardware.manage",
    "inventory.adjust",
  ]) {
    await db
      .prepare("INSERT INTO role_permissions VALUES (?,?,?)")
      .bind(tenantId, `role-${tenantId}`, code)
      .run();
  }
  await db
    .prepare(
      "INSERT INTO users (tenant_id,id,email,name,password_version,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,1,1,'{}',?,?)",
    )
    .bind(tenantId, userId, `${userId}@test.local`, userId, stamp, stamp)
    .run();
  await db
    .prepare("INSERT INTO user_roles VALUES (?,?,?)")
    .bind(tenantId, userId, `role-${tenantId}`)
    .run();
  await db
    .prepare("INSERT INTO user_branches VALUES (?,?,?)")
    .bind(tenantId, userId, branchId)
    .run();
  await db
    .prepare(
      `INSERT INTO hardware_devices (tenant_id,id,branch_id,device_type,name,trust_status,lifecycle_state,registered_at,payload_json)
     VALUES (?,?,?,'POS_TERMINAL',?,'ACTIVE','ACTIVE',?,'{}')`,
    )
    .bind(tenantId, tenantId === tenantA ? deviceA : `device-${tenantId}`, branchId, "POS", stamp)
    .run();
  await db
    .prepare(
      `INSERT INTO auth_sessions (tenant_id,id,user_id,device_id,issued_at,expires_at,last_seen_at,token_version,metadata_json)
     VALUES (?,?,?,?,?,?,?,?, '{}')`,
    )
    .bind(
      tenantId,
      tenantId === tenantA ? sessionA : `session-${tenantId}`,
      userId,
      tenantId === tenantA ? deviceA : `device-${tenantId}`,
      stamp,
      new Date(Date.now() + 3_600_000).toISOString(),
      stamp,
      1,
    )
    .run();
  await db
    .prepare(
      `INSERT INTO provider_connections (tenant_id,id,branch_id,provider_id,environment,status,payload_json,created_at,updated_at)
     VALUES (?,?,?,'test-provider','SANDBOX','DISABLED','{}',?,?)`,
    )
    .bind(tenantId, `provider-${tenantId}`, branchId, stamp, stamp)
    .run();
  await db
    .prepare(
      `INSERT INTO payment_methods (tenant_id,id,code,category,provider_connection_id,active,payload_json)
     VALUES (?,?,?,?,?,1,?)`,
    )
    .bind(
      tenantId,
      `wallet-${tenantId}`,
      "WALLET",
      "DIGITAL_WALLET",
      `provider-${tenantId}`,
      JSON.stringify({
        id: `wallet-${tenantId}`,
        tenantId,
        code: "WALLET",
        displayName: "Configured wallet",
        category: "DIGITAL_WALLET",
        enabled: true,
        sortOrder: 1,
        requiresReference: true,
        requiresCustomer: false,
        supportsRefund: true,
        supportsSplit: true,
        providerConnectionId: `provider-${tenantId}`,
        metadata: {},
      }),
    )
    .run();
}

function actor(): ServerActor {
  return {
    id: userA,
    name: userA,
    tenantId: tenantA,
    sessionId: sessionA,
    deviceId: deviceA,
    roleIds: [`role-${tenantA}`],
    permissions: ["orders.create", "orders.update", "payments.collect", "inventory.adjust"],
    assignedBranchIds: [branchA],
    assignedBranches: [{ id: branchA, name: branchA }],
    branchScope: { type: "BRANCH", branchId: branchA },
    branchId: branchA,
    role: "Manager",
    branch: branchA,
  };
}

function mutation(
  repository: D1AuthoritativeTransactionRepository,
  idempotencyKey: string,
  requestHash: string,
  action: string,
  payload: unknown,
) {
  return repository.commitMutation({
    actor: actor(),
    action,
    payload,
    idempotencyKey,
    requestHash,
    correlationId: `correlation-${idempotencyKey}`,
    deviceId: deviceA,
  });
}

// The test database, counting reads of a tenant's whole state history.
function countingHistoryReads(reads: { history: number }, queries: string[] = []): D1Database {
  return {
    provider: database.provider,
    prepare(query) {
      queries.push(query);
      if (isFullHistoryRead(query)) reads.history += 1;
      return database.prepare(query);
    },
    batch: (statements) => database.batch(statements),
  };
}

function isFullHistoryRead(query: string) {
  return (
    /FROM authoritative_records[\s\S]*LIKE 'state:%'/.test(query) &&
    !/business_date >= \?/.test(query) &&
    /^\s*SELECT entity_type, entity_id, branch_id/.test(query)
  );
}

/** The test database, metering what reads of transaction-state rows bring back. */
function readMeter() {
  const meter = {
    fullHistoryReads: 0,
    rows: 0,
    bytes: 0,
    db: undefined as unknown as D1Database,
  };
  const wrap = (statement: ReturnType<D1Database["prepare"]>, query: string): typeof statement => ({
    bind: (...values: unknown[]) => wrap(statement.bind(...values), query),
    first: (column?: string) => statement.first(column),
    run: () => statement.run(),
    all: async <T>() => {
      const result = await statement.all<T>();
      if (/^\s*SELECT entity_type, entity_id, branch_id/.test(query)) {
        if (isFullHistoryRead(query)) meter.fullHistoryReads += 1;
        for (const row of (result.results ?? []) as Array<{ payload_json: string }>) {
          meter.rows += 1;
          meter.bytes += row.payload_json.length;
        }
      }
      return result;
    },
  });
  meter.db = {
    provider: database.provider,
    prepare: (query) => wrap(database.prepare(query), query),
    batch: (statements) => database.batch(statements),
  };
  return meter;
}

/** The test database with one state row missing from every full-history read. */
function hidingStateRow(entityType: string, entityId: string): D1Database {
  const wrap = (statement: ReturnType<D1Database["prepare"]>, query: string): typeof statement => ({
    bind: (...values: unknown[]) => wrap(statement.bind(...values), query),
    first: (column?: string) => statement.first(column),
    run: () => statement.run(),
    all: async <T>() => {
      const result = await statement.all<T>();
      if (!isFullHistoryRead(query)) return result;
      return {
        ...result,
        results: (result.results as Array<{ entity_type: string; entity_id: string }>).filter(
          (row) => !(row.entity_type === entityType && row.entity_id === entityId),
        ) as T[],
      };
    },
  });
  return {
    provider: database.provider,
    prepare: (query) => wrap(database.prepare(query), query),
    batch: (statements) => database.batch(statements),
  };
}

function daysAgo(days: number) {
  const updatedAt = new Date(Date.now() - days * 24 * 60 * 60 * 1_000).toISOString();
  return { businessDate: updatedAt.slice(0, 10), updatedAt };
}

/** A state row written directly, dated as given, as history left by earlier commits. */
async function insertStateRow(
  entityType: string,
  payload: Record<string, unknown>,
  dated: { businessDate: string; updatedAt: string },
) {
  await database
    .prepare(
      `INSERT INTO authoritative_records
        (tenant_id, entity_type, entity_id, branch_id, business_date, status, payload_json,
         version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .bind(
      tenantA,
      entityType,
      String(payload["id"]),
      branchA,
      dated.businessDate,
      typeof payload["status"] === "string" ? payload["status"] : null,
      JSON.stringify(payload),
      dated.updatedAt,
      dated.updatedAt,
    )
    .run();
}

/** One open order with its unpaid bill, committed through the repository. */
async function seedLiveOrderWithBill() {
  const repository = new D1AuthoritativeTransactionRepository(database);
  const created = await mutation(repository, "live-order", "live-order", "upsertOrderDraft", {
    draft: orderDraft("Live"),
    targetStatus: "OPEN",
  });
  const orderId = created.state.orders[0]!.id;
  await mutation(repository, "live-kitchen", "live-kitchen", "sendToKitchen", { orderId });
  const billed = await mutation(repository, "live-bill", "live-bill", "prepareInvoiceForPayment", {
    orderId,
  });
  return { order: billed.state.orders[0]!, bill: billed.state.bills[0]! };
}

/** `count` paid orders from a month ago, each with its bill and, unless left out, its payment and receipt. */
async function seedClosedHistory(count: number, options: { documents?: boolean } = {}) {
  const state = await new D1AuthoritativeTransactionRepository(database).loadState(tenantA);
  const order = state.orders[0]!;
  const bill = state.bills[0] ?? {
    id: "",
    tenantId: tenantA,
    branchId: branchA,
    branch: branchA,
    customer: "History",
    issuedAt: order.createdAt,
    dueAt: order.createdAt,
    subtotal: order.subtotal,
    tax: order.tax,
    total: order.total,
    lines: order.lines,
  };
  const old = daysAgo(30);
  for (let index = 1; index <= count; index += 1) {
    const orderId = `ORD-HIST-${index}`;
    const invoiceId = `INV-HIST-${index}`;
    await insertStateRow("state:orders", { ...order, id: orderId, status: "PAID" }, old);
    await insertStateRow(
      "state:bills",
      {
        ...bill,
        id: invoiceId,
        orderIds: [orderId],
        status: "PAID",
        paymentStatus: "PAID",
        paid: bill.total,
      },
      old,
    );
    // Hand-written payments and receipts are for reading only; a commit would project them.
    if (options.documents === false) continue;
    await insertStateRow(
      "state:payments",
      {
        id: `PAYREC-HIST-${index}`,
        tenantId: tenantA,
        branchId: branchA,
        invoiceId,
        orderId,
        branch: branchA,
        method: "CASH",
        provider: "CASH",
        amount: bill.total,
        currency: "KES",
        reference: `CASH-${index}`,
        cashier: userA,
        terminal: "POS-01",
        timestamp: old.updatedAt,
      },
      old,
    );
    await insertStateRow(
      "state:receipts",
      {
        id: `RCP-HIST-${index}`,
        tenantId: tenantA,
        branchId: branchA,
        orderId,
        invoiceId,
        branch: branchA,
        cashier: userA,
        customer: "History",
        issuedAt: old.updatedAt,
        total: bill.total,
        paidAmount: bill.total,
        change: 0,
        paymentBreakdown: [{ method: "CASH", amount: bill.total, reference: `CASH-${index}` }],
      },
      old,
    );
  }
}

/** A confirmed M-Pesa payment that arrived without a prompt. */
function directPayment(id: string, unallocatedAmountMinor: number) {
  const occurredAt = daysAgo(12).updatedAt;
  return {
    id,
    tenantId: tenantA,
    branchId: branchA,
    paymentMethodId: `wallet-${tenantA}`,
    providerConnectionId: `provider-${tenantA}`,
    direction: "COLLECTION",
    amountMinor: 100_000,
    unallocatedAmountMinor,
    currency: "KES",
    status: "CONFIRMED",
    providerTransactionId: `RCPT${id.replace(/[^A-Z0-9]/g, "")}`,
    merchantReference: `RCPT${id.replace(/[^A-Z0-9]/g, "")}`,
    occurredAt,
    confirmedAt: occurredAt,
    createdAt: occurredAt,
    createdBy: "mpesa",
    metadata: { directPayment: true },
  };
}

function orderDraft(label = "Order") {
  return {
    tenantId: tenantA,
    branchId: branchA,
    branch: branchA,
    customer: label,
    channel: "DINE_IN" as const,
    cashier: userA,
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

async function insertProviderPayment(id: string, reference: string) {
  const stamp = new Date().toISOString();
  return database
    .prepare(
      `INSERT INTO payment_transactions (tenant_id,id,branch_id,payment_method_id,provider_connection_id,direction,
     amount_minor,unallocated_amount_minor,currency,status,provider_transaction_id,merchant_reference,
     correlation_id,payload_json,occurred_at,confirmed_at,created_at)
     VALUES (?,?,?,?,?,'COLLECTION',1000,1000,'KES','CONFIRMED',?,?,?,'{}',?,?,?)`,
    )
    .bind(
      tenantA,
      id,
      branchA,
      `wallet-${tenantA}`,
      `provider-${tenantA}`,
      reference,
      `merchant-${id}`,
      `correlation-${id}`,
      stamp,
      stamp,
      stamp,
    )
    .run();
}

async function insertRefund(id: string, amountMinor: number, correlationId: string) {
  const stamp = new Date().toISOString();
  return database
    .prepare(
      `INSERT INTO payment_refunds
      (tenant_id,id,branch_id,original_transaction_id,provider_connection_id,amount_minor,
       currency,status,correlation_id,payload_json,created_at,updated_at)
     VALUES (?,?,?,?,?,?,'KES','REQUESTED',?,'{}',?,?)`,
    )
    .bind(
      tenantA,
      id,
      branchA,
      "refund-source",
      `provider-${tenantA}`,
      amountMinor,
      correlationId,
      stamp,
      stamp,
    )
    .run();
}

async function insertAllocation(id: string, transactionId: string, invoiceId: string) {
  return database
    .prepare(
      `INSERT INTO payment_allocations
      (tenant_id,id,branch_id,payment_transaction_id,invoice_id,amount_minor,currency,payload_json,created_at)
     VALUES (?,?,?,?,?,1000,'KES','{}',?)`,
    )
    .bind(tenantA, id, branchA, transactionId, invoiceId, new Date().toISOString())
    .run();
}

async function postSettlement(id: string) {
  return database
    .prepare(
      `UPDATE settlement_batches SET status='POSTED',version=version+1,updated_at=?
     WHERE tenant_id=? AND id=? AND status='MATCHED'`,
    )
    .bind(new Date().toISOString(), tenantA, id)
    .run();
}

async function closeDrawer(id: string) {
  const stamp = new Date().toISOString();
  return database
    .prepare(
      `UPDATE cash_drawer_sessions
     SET status='CLOSED',counted_cash_minor=500,variance_minor=0,closed_at=?,version=version+1
     WHERE tenant_id=? AND id=? AND status='OPEN'`,
    )
    .bind(stamp, tenantA, id)
    .run();
}

async function insertInventoryMovement(id: string, idempotencyKey: string, stamp: string) {
  return database
    .prepare(
      `INSERT INTO inventory_movements
      (tenant_id,id,branch_id,warehouse_id,item_id,movement_type,quantity_minor,source_type,
       source_id,idempotency_key,correlation_id,payload_json,created_at)
     VALUES (?,?,?,?,?,'RECEIPT',100,'GOODS_RECEIPT',?,?,?,'{}',?)`,
    )
    .bind(
      tenantA,
      id,
      branchA,
      "warehouse-a",
      "item-a",
      id,
      idempotencyKey,
      `correlation-${id}`,
      stamp,
    )
    .run();
}

async function insertGoodsReceipt(id: string, idempotencyKey: string, stamp: string) {
  return database
    .prepare(
      `INSERT INTO goods_receipts
      (tenant_id,id,branch_id,purchase_order_id,receipt_number,idempotency_key,status,payload_json,received_at)
     VALUES (?,?,?,?,?,?,'POSTED','{}',?)`,
    )
    .bind(tenantA, id, branchA, "po-race", `GRN-${id}`, idempotencyKey, stamp)
    .run();
}

async function count(table: string, tenantId: string) {
  const row = await database
    .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE tenant_id=?`)
    .bind(tenantId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function signToken(input: { tid: string; sub: string; sid: string; deviceId: string }) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({ ...input, iss: issuer, aud: audience, iat: now, exp: now + 3600 });
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(jwtSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${Buffer.from(signature).toString("base64url")}`;
}
