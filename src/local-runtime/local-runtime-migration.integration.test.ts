import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerActor } from "@/lib/seramet-auth";
import { configureTransactionRecordIdNamespace } from "@/lib/transaction-engine";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { runBootstrap } from "@/local-runtime/bootstrap";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { createLocalCore, CREDENTIAL_SECRET, type LocalCore } from "@/local-runtime/core";
import { silentLogger } from "@/local-runtime/logger";
import { CloudRequestError } from "@/local-runtime/cloud-client";
import {
  MigrationGuardError,
  patientCloud,
  readOnlyCloud,
  verifyMigration,
} from "@/local-runtime/migration";
import { onboardingState } from "@/local-runtime/onboarding";
import { createOnboardingRunner } from "@/local-runtime/onboarding-runner";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { LocalPrintService } from "@/local-runtime/print-service";
import { assessReadiness } from "@/local-runtime/readiness";
import { createSecretStore } from "@/local-runtime/secret-store";
import { SyncClient } from "@/local-runtime/sync-client";
import {
  CLOUD_URL,
  createCloudFixture,
  type CloudFixture,
} from "@/testing/local-runtime-cloud-fixture";

/**
 * Hybrid Phase 6 certification: an existing cloud restaurant with trading history moves onto a
 * branch hub without losing, duplicating or changing anything (docs/hybrid/phase-6/MIGRATION.md).
 */
vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

let cloud: CloudFixture;
let core: LocalCore;
let directory: string;
let methods: string[];

const menu = [
  { name: "NYAMA", price: 1200, station: "KITCHEN" },
  { name: "PILAU", price: 800, station: "KITCHEN" },
  { name: "JUICE", price: 250, station: "BAR" },
] as const;

function openCore() {
  const paths = resolveRuntimePaths(directory);
  return createLocalCore({
    config: parseRuntimeConfig({ environment: "test", cloudBaseUrl: CLOUD_URL }),
    paths,
    logger: silentLogger,
    migrationsDirectory: resolve(process.cwd(), "migrations"),
    fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      methods.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname.split("/v1/")[1]}`);
      return cloud.fetch(input, init);
    }) as typeof fetch,
    secrets: createSecretStore(paths.secrets, { protection: "file-permissions" }),
  });
}

/** Trading in the cloud, as the restaurant does today (no hub involved). */
async function cloudTrade(orders: number, prefix: string) {
  const actor: ServerActor = { ...cloud.manager };
  const commit = async (action: string, payload: unknown) => {
    configureTransactionRecordIdNamespace(undefined);
    const key = randomUUID();
    return cloud.cloudRepository.commitMutation({
      actor,
      action,
      payload,
      idempotencyKey: `cloud-${key}`,
      requestHash: `cloud-${key}`,
      correlationId: `cloud-${key}`,
    });
  };
  await commit("openPaymentDrawer", {
    input: {
      tenantId: cloud.tenantId,
      branchId: cloud.branchId,
      employeeId: "user-peter",
      openingFloatMinor: 300_000,
      currency: "KES",
      deviceId: `cloud-till-${prefix}`,
      actor: "Peter Supervisor",
    },
  }).catch(() => undefined);
  for (let index = 0; index < orders; index += 1) {
    const item = menu[index % menu.length]!;
    const draft = {
      tenantId: cloud.tenantId,
      branchId: cloud.branchId,
      branch: cloud.branchId,
      customer: "Walk-in",
      channel: ["DINE_IN", "TAKEAWAY", "DELIVERY"][index % 3],
      cashier: "user-peter",
      lines: [
        {
          id: `line-${prefix}-${index}`,
          productId: `menu-${item.name.toLowerCase()}`,
          name: item.name,
          category: item.station === "BAR" ? "Drinks" : "Food",
          quantity: 1 + (index % 2),
          unitPrice: item.price,
          productionStation: item.station,
        },
      ],
    };
    const placed = await commit("upsertAndSendKitchen", { draft });
    const orderId = placed.orderId!;
    const billed = await commit("requestBillWithDraft", { orderId, draft });
    const bill = billed.state.bills.find((row) => row.orderIds.includes(orderId))!;
    await commit("settleInvoice", {
      input: {
        tenantId: cloud.tenantId,
        invoiceId: bill.id,
        paymentMethodId: "cash",
        amount: bill.total,
      },
    });
  }
}

/** Every stored transaction record in the cloud, hashed: the restaurant's financial history. */
async function cloudHistoryDigest() {
  const rows = await cloud.db
    .prepare(
      `SELECT entity_type, entity_id, version, payload_json, updated_at FROM authoritative_records
       WHERE tenant_id = ? ORDER BY entity_type, entity_id`,
    )
    .bind(cloud.tenantId)
    .all<Record<string, unknown>>();
  return createHash("sha256")
    .update(JSON.stringify(rows.results ?? []))
    .digest("hex");
}

async function cloudCount(sql: string) {
  const row = await cloud.db.prepare(sql).bind(cloud.tenantId).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

function download() {
  return runBootstrap({
    database: core.database,
    client: readOnlyCloud(core.cloudClient(CLOUD_URL)!),
    cloudBaseUrl: CLOUD_URL,
    logger: silentLogger,
    pinVault: core.pinVault,
    pageSize: 40,
  });
}

function verify() {
  const client = core.cloudClient(CLOUD_URL)!;
  const sync = new SyncClient(core, client);
  return verifyMigration({
    database: core.database,
    cloud: client,
    catchUp: () => sync.syncOnce(),
    logger: silentLogger,
  });
}

beforeEach(async () => {
  cloud = await createCloudFixture();
  directory = mkdtempSync(join(tmpdir(), "seramet-runtime-p6-"));
  methods = [];
  core = openCore();
  core.secrets.set(CREDENTIAL_SECRET, cloud.credential);
});

afterEach(() => {
  core?.close();
  cloud?.close();
  rmSync(directory, { recursive: true, force: true });
  configureTransactionRecordIdNamespace(undefined);
  setConfigurationRepositoryForTests();
});

describe("migrating an existing restaurant", () => {
  it("moves a trading restaurant onto the hub and proves counts, records and money match", async () => {
    await cloudTrade(9, "history");
    const historyBefore = await cloudHistoryDigest();
    const commitsBefore = await cloudCount(
      "SELECT COUNT(*) AS n FROM mutation_commits WHERE tenant_id = ?",
    );
    const movementsBefore = await cloudCount(
      "SELECT COUNT(*) AS n FROM inventory_movements WHERE tenant_id = ?",
    );

    const started = performance.now();
    await download();
    const downloaded = performance.now();
    const requestsForDownload = methods.length;
    const result = await verify();
    const verified = performance.now();
    if (process.env["SERAMET_MIGRATION_BENCHMARK"])
      writeFileSync(
        process.env["SERAMET_MIGRATION_BENCHMARK"],
        JSON.stringify(
          {
            measuredAt: new Date().toISOString(),
            pageSize: 40,
            downloadMs: Math.round(downloaded - started),
            verifyMs: Math.round(verified - downloaded),
            requestsForDownload,
            requestsForVerification: methods.length - requestsForDownload,
            tables: result.cloud.tables.length,
            tableRows: result.cloud.tables.reduce((sum, table) => sum + table.rowCount, 0),
            workingSetRecords: result.cloud.workingSet.count,
          },
          null,
          2,
        ),
      );

    expect(result.ok, JSON.stringify(result.mismatches)).toBe(true);
    expect(result.mismatches).toEqual([]);
    expect(result.cloud.workingSet.count).toBeGreaterThan(9);
    // Money moved with the data: the settled payments' totals are part of the evidence.
    expect(
      Object.keys(result.cloud.workingSet.totals).some((key) => key.startsWith("state:payments.")),
    ).toBe(true);
    expect(result.ingestedCommands).toBe(0);
    expect(result.localCommands).toBe(0);
    // The migration read only: history, commits and stock movements in the cloud are untouched.
    expect(methods.every((call) => call.startsWith("GET "))).toBe(true);
    expect(await cloudHistoryDigest()).toBe(historyBefore);
    expect(await cloudCount("SELECT COUNT(*) AS n FROM mutation_commits WHERE tenant_id = ?")).toBe(
      commitsBefore,
    );
    expect(
      await cloudCount("SELECT COUNT(*) AS n FROM inventory_movements WHERE tenant_id = ?"),
    ).toBe(movementsBefore);
    const readiness = assessReadiness(core.database);
    expect(readiness.checks.find((check) => check.id === "MIGRATION_VERIFIED")?.ok).toBe(true);
    expect(readiness.ready).toBe(true);
  });

  it("keeps up with a restaurant that keeps trading in the cloud while it migrates", async () => {
    await cloudTrade(3, "before");
    await download();
    await cloudTrade(4, "during");
    const result = await verify();
    expect(result.ok, JSON.stringify(result.mismatches)).toBe(true);
    expect(result.rounds).toBeGreaterThanOrEqual(2);
    expect(result.localCheckpoint).toBe(result.cloudHead);
  });

  it("resumes an interrupted download without duplicating rows, then verifies", async () => {
    await cloudTrade(4, "history");
    let tablePages = 0;
    const original = cloud.network.offline;
    const interrupting = cloud.fetch;
    cloud.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).includes("snapshot/table")) tablePages += 1;
      if (tablePages === 6) cloud.network.offline = true;
      return interrupting(input, init);
    }) as typeof fetch;
    await expect(download()).rejects.toThrow();
    cloud.network.offline = original;
    cloud.fetch = interrupting;
    const partial = core.database.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM local_bootstrap_progress WHERE completed = 1",
    );
    expect(Number(partial?.n)).toBeGreaterThan(0);
    await download();
    const result = await verify();
    expect(result.ok, JSON.stringify(result.mismatches)).toBe(true);
  });

  it("refuses any write to the cloud during migration", async () => {
    const guarded = readOnlyCloud(core.cloudClient(CLOUD_URL)!);
    await expect(guarded.request("POST", "commands", { commands: [] })).rejects.toBeInstanceOf(
      MigrationGuardError,
    );
    expect(methods).toEqual([]);
  });
});

describe("rate limits during a large download", () => {
  it("waits out the cloud's rate limit and carries on", async () => {
    const waits: number[] = [];
    let calls = 0;
    const flaky = {
      request: async () => {
        calls += 1;
        if (calls < 3)
          throw new CloudRequestError("UNAVAILABLE", 429, "RATE_LIMITED", {
            ok: false,
            details: { retryAfterMs: 1_500 },
          });
        return { ok: true as const, calls };
      },
    };
    const patient = patientCloud(flaky, { sleep: async (ms) => void waits.push(ms) });
    await expect(patient.request("GET", "snapshot/manifest")).resolves.toMatchObject({ calls: 3 });
    expect(waits).toEqual([1_500, 1_500]);
    const refusing = patientCloud(
      {
        request: async () => {
          throw new CloudRequestError("REJECTED", 400, "INVALID_REQUEST");
        },
      },
      { sleep: async (ms) => void waits.push(ms) },
    );
    await expect(refusing.request("GET", "x")).rejects.toThrow(/INVALID_REQUEST/);
    expect(waits).toHaveLength(2);
  });
});

describe("financial and integrity failures block activation", () => {
  it("finds a payment whose amount differs on the hub and refuses transaction authority", async () => {
    await cloudTrade(5, "history");
    await download();
    expect((await verify()).ok).toBe(true);
    core.database.run(
      `UPDATE authoritative_records SET payload_json = json_set(payload_json, '$.amount',
         json_extract(payload_json, '$.amount') + 100)
       WHERE rowid = (SELECT MIN(rowid) FROM authoritative_records WHERE entity_type = 'state:payments')`,
    );
    const result = await verify();
    expect(result.ok).toBe(false);
    expect(result.mismatches.map((mismatch) => mismatch.area)).toEqual(
      expect.arrayContaining(["WORKING_SET", "FINANCIAL_TOTAL"]),
    );
    const money = result.mismatches.find((mismatch) => mismatch.area === "FINANCIAL_TOTAL")!;
    expect(BigInt(money.local) - BigInt(money.cloud)).toBe(10_000n);
    const readiness = assessReadiness(core.database);
    expect(readiness.ready).toBe(false);
    expect(readiness.checks.find((check) => check.id === "MIGRATION_VERIFIED")?.ok).toBe(false);
    expect(() =>
      core.authority.grant({ actorId: "user-peter", reason: "Phase 6 activation drill" }),
    ).toThrow(/not verified/);
  });

  it("finds a swapped row that a count alone would accept", async () => {
    await download();
    core.database.sqlite.exec("PRAGMA foreign_keys = OFF");
    core.database.run(
      `UPDATE payment_methods SET id = 'swapped-' || id
       WHERE rowid = (SELECT MIN(rowid) FROM payment_methods WHERE tenant_id = ?)`,
      cloud.tenantId,
    );
    const result = await verify();
    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual([
      expect.objectContaining({ area: "TABLE_KEYS", name: "payment_methods" }),
    ]);
  });

  it("refuses a migration on a hub that has already recorded a sale of its own", async () => {
    await download();
    core.database.run(
      `INSERT INTO local_outbound_commands (local_sequence, command_id, idempotency_key, tenant_id,
         branch_id, device_id, authority_epoch, fencing_token, action, actor_id, base_revision,
         new_revision, payload_json, payload_hash, committed_at)
       VALUES (1, 'c1', 'k1', ?, ?, 'hub', 0, 'f', 'upsertAndSendKitchen', 'user-peter', 0, 1,
         '{}', 'h', ?)`,
      cloud.tenantId,
      cloud.branchId,
      new Date().toISOString(),
    );
    const result = await verify();
    expect(result.mismatches).toEqual([]);
    expect(result.localCommands).toBe(1);
    expect(result.ok).toBe(false);
  });
});

describe("guided onboarding", () => {
  function runner(probe: (name: string) => { ok: boolean; detail: string }) {
    const print = new LocalPrintService(core);
    const client = core.cloudClient(CLOUD_URL)!;
    const sync = new SyncClient(core, client);
    return createOnboardingRunner({
      core,
      print,
      syncOnce: () => sync.syncOnce(),
      download,
      printerProbe: async (printer) => probe(printer.name),
    });
  }

  it("stops at the first failed step, resumes where it stopped and never activates", async () => {
    const credential = cloud.credential;
    core.secrets.set(CREDENTIAL_SECRET, "");
    const first = await runner(() => ({ ok: true, detail: "ok" })).onboard();
    expect(first.results.at(-1)).toMatchObject({ step: "ENROLLED", status: "FAILED" });
    expect(first.eligibleForActivation).toBe(false);

    core.secrets.set(CREDENTIAL_SECRET, credential);
    const offline = runner(() => ({ ok: false, detail: "paper out" }));
    const second = await offline.onboard();
    const printers = second.results.find((step) => step.step === "PRINTERS")!;
    // Branches with printers must reach them; a branch with none is warned, not blocked.
    expect(["FAILED", "WARNING"]).toContain(printers.status);
    expect(second.steps.find((step) => step.step === "DATA_DOWNLOADED")?.status).toBe("PASSED");
    expect(second.steps.find((step) => step.step === "MIGRATION_VERIFIED")?.status).toBe("PASSED");

    const third = await runner(() => ({ ok: true, detail: "reachable" })).onboard();
    expect(third.eligibleForActivation, JSON.stringify(third.results)).toBe(true);
    // The download ran once: the third pass reused it.
    expect(
      onboardingState(core.database).steps.find((step) => step.step === "DATA_DOWNLOADED")
        ?.attempts,
    ).toBe(1);
    // Onboarding never takes authority itself.
    expect(core.authority.current().mode).toBe("SHADOW");
  });
});
