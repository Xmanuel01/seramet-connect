/** The "connect this PC" screen's own code against a real branch app and the real cloud handlers. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBranchPcSetup } from "@/lib/branch-pc-setup";
import { configureTransactionRecordIdNamespace } from "@/lib/transaction-engine";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { startRuntime, type RunningRuntime } from "@/local-runtime/runtime";
import { createSecretStore } from "@/local-runtime/secret-store";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { handleHybridRolloutApi } from "@/server/hybrid-rollout-api";
import { handleOperationsApi } from "@/server/operations-api";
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
let runtime: RunningRuntime;
let directory: string;
let admins: string;
let store: Map<string, string>;

const setup = (localFetch?: typeof fetch, branchId = cloud.branchId) =>
  createBranchPcSetup({
    scope: { tenantId: cloud.tenantId, branchId },
    endpoint: `http://127.0.0.1:${runtime.http.port}`,
    storage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => void store.set(key, value),
      removeItem: (key) => void store.delete(key),
    },
    localFetch:
      localFetch ??
      ((input, init) =>
        fetch(input, {
          ...init,
          headers: { ...(init?.headers as object), origin: "https://pos.seramet.co.ke" },
        })),
    cloudFetch: async (path, init) => {
      const env = { ...cloud.env, SERAMET_PLATFORM_ADMINS: admins };
      const request = () => new Request(`${CLOUD_URL}${path}`, init);
      try {
        return (
          (await handleHybridRolloutApi(request(), env)) ??
          (await handleOperationsApi(request(), env)) ??
          (await cloud.fetch(`${CLOUD_URL}${path}`, init))
        );
      } catch (error) {
        const { status, message } = error as { status?: number; message: string };
        return Response.json({ ok: false, message }, { status: status ?? 500 });
      }
    },
  });
const active = async () =>
  (
    await cloud.db
      .prepare("SELECT id, hardware_device_id FROM sync_devices WHERE status='ACTIVE'")
      .all<{ id: string; hardware_device_id: string }>()
  ).results!;

const start = async (background: boolean) => {
  const paths = resolveRuntimePaths(directory);
  runtime = await startRuntime({
    config: parseRuntimeConfig({
      environment: "test",
      port: 0,
      cloudBaseUrl: CLOUD_URL,
      dataDirectory: directory,
    }),
    paths,
    logger: silentLogger,
    migrationsDirectory: resolve(process.cwd(), "migrations"),
    fetch: cloud.fetch,
    secrets: createSecretStore(paths.secrets, { protection: "file-permissions" }),
    background,
  });
};

beforeEach(async () => {
  store = new Map();
  admins = "";
  cloud = await createCloudFixture();
  directory = mkdtempSync(join(tmpdir(), "seramet-branch-pc-"));
  await start(false);
});
afterEach(async () => {
  await runtime?.stop("test");
  cloud?.close();
  rmSync(directory, { recursive: true, force: true });
  configureTransactionRecordIdNamespace(undefined);
  setConfigurationRepositoryForTests();
});

it("connects a new PC, copies the branch and never takes its sales", async () => {
  const pc = setup();
  expect((await pc.localApp()).state).toBe("NOT_CONNECTED");
  const connected = await pc.connect("Front desk");
  expect(connected).toMatchObject({ state: "READY", complete: true });
  const status = await pc.status();
  expect(status.allowed).toBe(true);
  expect(status.pcs).toHaveLength(2); // the fixture's own installation and this one
  expect(runtime.core.authority.current().mode).toBe("SHADOW");
  expect(JSON.stringify([...store])).not.toContain("ssd1.");
  // Running it again registers nothing; repeating the checks needs a manager's PIN.
  expect(await pc.connect("Front desk")).toMatchObject({ state: "READY" });
  await expect(pc.recheck("user-peter", "0000")).rejects.toThrow(/PIN/);
  await expect(pc.recheck("user-amina", "4826")).rejects.toThrow(/device.activate/);
  expect(await pc.recheck("user-peter", "7391")).toMatchObject({ complete: true });
  expect(await active()).toHaveLength(2);
  // Once disconnected, the screen must stop calling this PC connected.
  expect(status.thisPcId).toEqual(expect.any(String));
  await pc.disconnect(status.thisPcId!);
  expect((await pc.status()).thisPcId).toBeNull();
});

it("keeps following the cloud after the first set-up, without a restart", async () => {
  await runtime.stop("test");
  await start(true); // as the Windows service runs: started before the PC is connected
  const polling = () =>
    runtime.core.database.get<{ at: string | null }>(
      "SELECT next_poll_at AS at FROM local_sync_state WHERE id=1",
    )?.at ?? null;
  expect(polling()).toBeNull();
  expect(await setup().connect("Front desk")).toMatchObject({ state: "READY" });
  await vi.waitFor(() => expect(polling()).not.toBeNull(), 5_000);
});

it("never reports or continues a PC that belongs to another branch", async () => {
  await setup().connect("Front desk");
  const other = setup(undefined, cloud.otherBranchId);
  expect(await other.localApp()).toEqual({ state: "OTHER_BRANCH" });
  expect(await other.connect("Front desk")).toEqual({ state: "OTHER_BRANCH" });
  expect(await active()).toHaveLength(2);
});

it("retries after the app missed the credential without registering a second PC", async () => {
  let lost = true;
  const flaky: typeof fetch = async (input, init) => {
    if (lost && String(input).endsWith("installation/enroll")) throw new TypeError("lost");
    return fetch(input, init);
  };
  const pc = setup(flaky);
  await expect(pc.connect("Front desk")).rejects.toThrow(/stopped answering/);
  lost = false;
  expect(await pc.connect("Front desk")).toMatchObject({ state: "READY" });
  expect(await active()).toHaveLength(2);
});

it("connects again after the PC was disconnected", async () => {
  const pc = setup((input, init) =>
    String(input).endsWith("installation/onboard")
      ? Promise.reject(new TypeError("stop before the copy"))
      : fetch(input, init),
  );
  await expect(pc.connect("Front desk")).rejects.toThrow();
  const mine = JSON.parse([...store.values()][0]!).hardwareDeviceId as string;
  await pc.disconnect((await active()).find((row) => row.hardware_device_id === mine)!.id);
  expect(await active()).toHaveLength(1);
  expect(await setup().connect("Front desk")).toMatchObject({ state: "READY" });
  expect(await active()).toHaveLength(2);
});

it("says when the app is missing", async () => {
  const pc = setup(() => Promise.reject(new TypeError("refused")));
  expect(await pc.localApp()).toEqual({ state: "MISSING" });
});

it("lets only a platform administrator switch the branch on, and keeps the other rules", async () => {
  const policy = async (enabled: number, rules: unknown[]) =>
    cloud.db
      .prepare(
        "UPDATE feature_flags SET enabled=?, configuration_json=? WHERE tenant_id=? AND key='hybrid.rollout.v1'",
      )
      .bind(enabled, JSON.stringify({ protocolVersion: 1, revision: 1, rules }), cloud.tenantId)
      .run();
  const other = { capability: "companion", enabled: true };
  await policy(1, [other]);
  expect(await setup().status()).toMatchObject({ allowed: false, canAllow: false });
  await expect(setup().allow()).rejects.toThrow(/administrator/);
  await expect(setup().connect("Front desk")).rejects.toThrow(/not enabled/);

  admins = `${cloud.tenantId}:${cloud.manager.id}`;
  expect(await setup().status()).toMatchObject({ allowed: false, canAllow: true });
  await setup().allow();
  expect(await setup().status()).toMatchObject({ allowed: true });
  const saved = await cloud.db
    .prepare("SELECT configuration_json AS json FROM feature_flags WHERE key='hybrid.rollout.v1'")
    .first<{ json: string }>();
  expect(JSON.parse(saved!.json).rules).toEqual([
    other,
    { capability: "cloud-sync", branchId: cloud.branchId, enabled: true },
  ]);

  // Turning the master switch on would also turn on what is saved under it.
  await policy(0, [other]);
  await expect(setup().allow()).rejects.toThrow(/nothing was changed/);
});
