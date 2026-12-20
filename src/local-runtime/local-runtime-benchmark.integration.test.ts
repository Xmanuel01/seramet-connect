import { bootstrapVerified } from "@/testing/verified-bootstrap";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { configureTransactionRecordIdNamespace } from "@/lib/transaction-engine";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { createLocalCore, CREDENTIAL_SECRET } from "@/local-runtime/core";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { createSecretStore } from "@/local-runtime/secret-store";
import { CLOUD_URL, createCloudFixture } from "@/testing/local-runtime-cloud-fixture";

/**
 * Resource measurement of the packaged runtime (docs/hybrid/phase-3/RESOURCE_BENCHMARKS.md).
 * Runs only with SERAMET_RUNTIME_BENCHMARK=<results.json> on Linux (it reads /proc), after
 * `node scripts/build-local-runtime.mjs`. It measures, it does not assert targets: the numbers
 * are recorded as measured on the machine that ran it.
 */

vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

const bundle = resolve(process.cwd(), ".seramet/local-runtime/seramet-runtime.mjs");
const resultsFile = process.env["SERAMET_RUNTIME_BENCHMARK"];
const enabled = Boolean(resultsFile) && existsSync(bundle) && existsSync("/proc/self/stat");
let directory = "";
let child: ChildProcess | undefined;

afterEach(() => {
  child?.kill("SIGKILL");
  if (directory) rmSync(directory, { recursive: true, force: true });
  configureTransactionRecordIdNamespace(undefined);
  setConfigurationRepositoryForTests();
});

const ticksPerSecond = 100;
function cpuSeconds(pid: number) {
  const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
  return (Number(fields[11]) + Number(fields[12])) / ticksPerSecond;
}
function rssBytes(pid: number) {
  const line = readFileSync(`/proc/${pid}/status`, "utf8")
    .split("\n")
    .find((row) => row.startsWith("VmRSS:"))!;
  return Number(line.replace(/\D+/g, "")) * 1024;
}
function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
}
const round = (value: number, digits = 1) => Number(value.toFixed(digits));
const sleep = (ms: number) => new Promise((wait) => setTimeout(wait, ms));

describe("resource measurement", () => {
  it.runIf(enabled)(
    "measures start-up, idle use, API and transaction latency of the packaged runtime",
    async () => {
      const cloud = await createCloudFixture();
      directory = mkdtempSync(join(tmpdir(), "seramet-runtime-bench-"));
      const paths = resolveRuntimePaths(directory);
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
      core.authority.grant({ actorId: "user-peter", reason: "Resource measurement" });
      core.close();
      cloud.close();
      const databaseBytes = () =>
        ["", "-wal"].reduce(
          (sum, suffix) =>
            sum +
            (existsSync(`${paths.database}${suffix}`)
              ? statSync(`${paths.database}${suffix}`).size
              : 0),
          0,
        );
      const bootstrappedBytes = databaseBytes();

      const port = 40_000 + Math.floor(Math.random() * 20_000);
      const configFile = join(directory, "runtime.config.json");
      writeFileSync(
        configFile,
        JSON.stringify({
          environment: "test",
          port,
          dataDirectory: directory,
          cloudBaseUrl: "https://cloud.seramet.invalid",
        }),
      );
      const started = performance.now();
      child = spawn(process.execPath, [bundle, "run", "--config", configFile], {
        stdio: "ignore",
      });
      const pid = child.pid!;
      for (;;) {
        try {
          if ((await fetch(`http://127.0.0.1:${port}/local/v1/health`)).ok) break;
        } catch {
          // Not listening yet.
        }
        await sleep(20);
      }
      const startupMs = performance.now() - started;
      const rssAfterStart = rssBytes(pid);

      // Idle: 60 seconds with no requests (the cloud is unreachable, so sync backs off).
      await sleep(5_000);
      const idleCpuStart = cpuSeconds(pid);
      const idleWindow = 60;
      await sleep(idleWindow * 1_000);
      const idleCpuPercent = ((cpuSeconds(pid) - idleCpuStart) / idleWindow) * 100;
      const idleRss = rssBytes(pid);

      const call = async (path: string, body?: unknown, token?: string) => {
        const response = await fetch(`http://127.0.0.1:${port}/local/v1/${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return {
          status: response.status,
          body: (await response.json()) as Record<string, unknown>,
        };
      };
      const signIn = await call("auth/pin", { userId: "user-amina", pin: "4826" });
      const token = signIn.body["token"] as string;

      const health: number[] = [];
      for (let index = 0; index < 500; index += 1) {
        const at = performance.now();
        expect((await call("health")).status).toBe(200);
        health.push(performance.now() - at);
      }

      const ORDERS = 300;
      const orders: number[] = [];
      for (let index = 0; index < ORDERS; index += 1) {
        const at = performance.now();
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
                channel: index % 2 ? "TAKEAWAY" : "DINE_IN",
                cashier: "user-amina",
                lines: [
                  {
                    id: `line-bench-${index}-1`,
                    productId: "menu-pilau",
                    name: "PILAU",
                    category: "Food",
                    quantity: 2,
                    unitPrice: 800,
                    productionStation: "KITCHEN",
                  },
                  {
                    id: `line-bench-${index}-2`,
                    productId: "menu-juice",
                    name: "JUICE",
                    category: "Drinks",
                    quantity: 1,
                    unitPrice: 250,
                    productionStation: "BAR",
                  },
                ],
              },
            },
          },
          token,
        );
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        orders.push(performance.now() - at);
      }
      const reads: number[] = [];
      for (let index = 0; index < 50; index += 1) {
        const at = performance.now();
        expect((await call("transactions", undefined, token)).status).toBe(200);
        reads.push(performance.now() - at);
      }
      const rssAfterLoad = rssBytes(pid);
      child.kill("SIGTERM");
      await new Promise((exit) => child!.once("exit", exit));
      child = undefined;

      const results = {
        measuredAt: new Date().toISOString(),
        platform: `${process.platform} ${process.arch}`,
        node: process.version,
        bundleBytes: statSync(bundle).size,
        startupMs: round(startupMs),
        rssAfterStartMiB: round(rssAfterStart / 1_048_576),
        idleWindowSeconds: idleWindow,
        idleCpuPercent: round(idleCpuPercent, 2),
        idleRssMiB: round(idleRss / 1_048_576),
        healthRequests: health.length,
        healthMsP50: round(percentile(health, 0.5), 2),
        healthMsP95: round(percentile(health, 0.95), 2),
        orderCommits: orders.length,
        orderMsP50: round(percentile(orders, 0.5)),
        orderMsP95: round(percentile(orders, 0.95)),
        orderMsP95FirstHundred: round(percentile(orders.slice(0, 100), 0.95)),
        orderMsP95LastHundred: round(percentile(orders.slice(-100), 0.95)),
        stateReadMsP50: round(percentile(reads, 0.5)),
        stateReadMsP95: round(percentile(reads, 0.95)),
        rssAfterLoadMiB: round(rssAfterLoad / 1_048_576),
        databaseBytesBootstrapped: bootstrappedBytes,
        databaseBytesAfterOrders: databaseBytes(),
      };
      writeFileSync(resultsFile!, JSON.stringify(results, null, 2));
    },
    300_000,
  );
});
