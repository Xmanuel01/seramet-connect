import { bootstrapVerified } from "@/testing/verified-bootstrap";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { configureTransactionRecordIdNamespace } from "@/lib/transaction-engine";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { createLocalCore, CREDENTIAL_SECRET } from "@/local-runtime/core";
import { LocalSqliteDatabase } from "@/local-runtime/database";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { createSecretStore } from "@/local-runtime/secret-store";
import { CLOUD_URL, createCloudFixture } from "@/testing/local-runtime-cloud-fixture";

/**
 * Phase 3 certification: the packaged runtime (`npm run local-runtime:build`) is killed with
 * SIGKILL while a till is sending orders. After a restart every acknowledged order is there,
 * every order that is there is complete (order, outbound upload and events together), the
 * upload numbering has no gaps and SQLite's integrity check passes.
 *
 * Skipped, and reported as skipped, when the bundle has not been built.
 */

vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

const bundle = resolve(process.cwd(), ".seramet/local-runtime/seramet-runtime.mjs");
let directory = "";
let child: ChildProcess | undefined;

afterEach(() => {
  child?.kill("SIGKILL");
  if (directory) rmSync(directory, { recursive: true, force: true });
  configureTransactionRecordIdNamespace(undefined);
  setConfigurationRepositoryForTests();
});

async function waitForHealth(port: number) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/local/v1/health`);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error("The runtime did not start");
}

describe("process crash", () => {
  it.skipIf(!existsSync(bundle))(
    "keeps every acknowledged order and no partial one after SIGKILL",
    async () => {
      const cloud = await createCloudFixture();
      directory = mkdtempSync(join(tmpdir(), "seramet-runtime-crash-"));
      const paths = resolveRuntimePaths(directory);
      // Prepare the installation in-process: enrolled, bootstrapped, local authority granted.
      const core = createLocalCore({
        config: parseRuntimeConfig({ environment: "test", cloudBaseUrl: CLOUD_URL }),
        paths,
        logger: silentLogger,
        migrationsDirectory: resolve(process.cwd(), "migrations"),
        fetch: cloud.fetch,
        secrets: createSecretStore(paths.secrets, { protection: "file-permissions" }),
      });
      core.secrets.set(CREDENTIAL_SECRET, cloud.credential);
      await bootstrapVerified(core, {
        database: core.database,
        client: core.cloudClient(CLOUD_URL)!,
        cloudBaseUrl: CLOUD_URL,
        logger: silentLogger,
      });
      core.authority.grant({ actorId: "user-peter", reason: "Crash certification" });
      core.close();
      cloud.close();

      const port = 40_000 + Math.floor(Math.random() * 20_000);
      const configFile = join(directory, "runtime.config.json");
      writeFileSync(
        configFile,
        JSON.stringify({
          environment: "test",
          port,
          dataDirectory: directory,
          // Unreachable on purpose: the till is offline for the whole test.
          cloudBaseUrl: "https://cloud.seramet.invalid",
        }),
      );
      const startChild = () =>
        spawn(process.execPath, [bundle, "run", "--config", configFile], { stdio: "ignore" });

      child = startChild();
      await waitForHealth(port);
      const call = async (path: string, body: unknown, token?: string) => {
        const response = await fetch(`http://127.0.0.1:${port}/local/v1/${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        });
        return {
          status: response.status,
          body: (await response.json()) as Record<string, unknown>,
        };
      };
      const signIn = await call("auth/pin", { userId: "user-amina", pin: "4826" });
      expect(signIn.status).toBe(200);
      const token = signIn.body["token"] as string;

      const acknowledged = new Set<string>();
      let failedInFlight = 0;
      const order = async (index: number) => {
        try {
          const result = await call(
            "transactions/mutate",
            {
              action: "upsertAndSendKitchen",
              idempotencyKey: `command:${randomUUID()}`,
              payload: {
                draft: {
                  tenantId: cloud.tenantId,
                  branchId: cloud.branchId,
                  branch: cloud.branchId,
                  customer: `Guest ${index}`,
                  channel: "TAKEAWAY",
                  cashier: "user-amina",
                  lines: [
                    {
                      id: `line-crash-${index}`,
                      productId: "menu-pilau",
                      name: "PILAU",
                      category: "Food",
                      quantity: 1,
                      unitPrice: 800,
                      productionStation: "KITCHEN",
                    },
                  ],
                },
              },
            },
            token,
          );
          if (result.status === 200) acknowledged.add(result.body["orderId"] as string);
          else failedInFlight += 1;
        } catch {
          failedInFlight += 1;
        }
      };
      // Sixty orders from several tills at once; the process is killed part-way through.
      const inFlight = Array.from({ length: 60 }, (_, index) => order(index));
      while (acknowledged.size < 15) await new Promise((wait) => setTimeout(wait, 5));
      child.kill("SIGKILL");
      await Promise.all(inFlight);
      expect(acknowledged.size).toBeGreaterThanOrEqual(15);
      expect(failedInFlight).toBeGreaterThan(0);

      // Restart: the runtime must open the database, recover and serve again.
      child = startChild();
      await waitForHealth(port);
      child.kill("SIGTERM");
      await new Promise((resolveExit) => child!.once("exit", resolveExit));
      child = undefined;

      const integrity = spawnSync(
        process.execPath,
        [bundle, "integrity-check", "--config", configFile],
        { encoding: "utf8" },
      );
      expect(integrity.status, integrity.stderr).toBe(0);
      expect(JSON.parse(integrity.stdout).ok).toBe(true);

      const database = new LocalSqliteDatabase(paths.database, {
        busyTimeoutMs: 5_000,
        statementCacheSize: 16,
      });
      try {
        const orders = database
          .all<{ entity_id: string }>(
            "SELECT entity_id FROM authoritative_records WHERE tenant_id=? AND entity_type='state:orders'",
            cloud.tenantId,
          )
          .map((row) => row.entity_id);
        for (const id of acknowledged) expect(orders).toContain(id);
        const owned = database
          .all<{ entity_id: string }>(
            "SELECT entity_id FROM local_owned_records WHERE entity_type='state:orders'",
          )
          .map((row) => row.entity_id);
        expect([...owned].sort()).toEqual([...orders].sort());
        const outbound = database.all<{ local_sequence: number }>(
          "SELECT local_sequence FROM local_outbound_commands WHERE action='upsertAndSendKitchen' ORDER BY local_sequence",
        );
        expect(outbound).toHaveLength(orders.length);
        const sequences = database
          .all<{ local_sequence: number }>(
            "SELECT local_sequence FROM local_outbound_commands ORDER BY local_sequence",
          )
          .map((row) => row.local_sequence);
        expect(sequences).toEqual(sequences.map((_, index) => index + 1));
        const orderEvents = database.get<{ n: number }>(
          "SELECT COUNT(DISTINCT aggregate_id) AS n FROM domain_events WHERE tenant_id=? AND aggregate_type='pos.order'",
          cloud.tenantId,
        );
        expect(orderEvents?.n).toBe(orders.length);
      } finally {
        database.close();
      }
    },
    120_000,
  );
});
