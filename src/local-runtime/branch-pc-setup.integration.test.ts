/** The "connect this PC" screen's own code against a real branch app and the real cloud handlers. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBranchPcSetup } from "@/lib/branch-pc-setup";
import { configureTransactionRecordIdNamespace } from "@/lib/transaction-engine";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { startRuntime, type RunningRuntime } from "@/local-runtime/runtime";
import { createSecretStore } from "@/local-runtime/secret-store";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { authenticateSerametRequest } from "@/lib/seramet-auth";
import { handleBranchActivationApi } from "@/server/branch-activation-api";
import { handleHybridRolloutApi } from "@/server/hybrid-rollout-api";
import { handleOfflineSalesApi } from "@/server/offline-sales-api";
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
      const env = activationEnv();
      const request = () => new Request(`${CLOUD_URL}${path}`, init);
      try {
        return (
          (await handleBranchActivationApi(request(), env)) ??
          (await handleHybridRolloutApi(request(), env)) ??
          (await handleOfflineSalesApi(request(), env)) ??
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

const activation = (suffix = "", body?: unknown, extra: Partial<typeof cloud.manager> = {}) => {
  vi.mocked(authenticateSerametRequest).mockResolvedValue({ ...cloud.manager, ...extra });
  return handleBranchActivationApi(
    new Request(`${CLOUD_URL}/api/seramet/branches/activation${suffix}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    activationEnv(),
  );
};
const activationEnv = () => ({
  ...cloud.env,
  SERAMET_TRANSACTIONAL_EMAIL_CONFIG: JSON.stringify({
    apiKey: "test-key-0123456789",
    from: "Seramet <hello@example.test>",
  }),
});

describe("activating a branch with the emailed code", () => {
  let mails: { to: { email: string }[]; subject: string; textContent: string }[];
  const lastCode = () => /[A-Z0-9]{4}-[A-Z0-9]{4}/.exec(mails.at(-1)!.textContent)![0];
  const lifecycle = async () =>
    (await cloud.db
      .prepare("SELECT lifecycle_state AS state FROM branches WHERE id=?")
      .bind(cloud.branchId)
      .first<{ state: string }>())!.state;
  /** Lets the resend pause pass without waiting for it. */
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  beforeEach(async () => {
    mails = [];
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== "https://api.brevo.com/v3/smtp/email") return real(input, init);
      mails.push(JSON.parse(String(init!.body)));
      return Response.json({ messageId: "<1@example.test>" }, { status: 201 });
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    // As every restaurant in production is today: still being set up, with no rollout record.
    await cloud.db.prepare("DELETE FROM feature_flags WHERE key='hybrid.rollout.v1'").run();
    await cloud.db
      .prepare("UPDATE branches SET lifecycle_state='CONFIGURING' WHERE id=?")
      .bind(cloud.branchId)
      .run();
    await cloud.db
      .prepare(
        `INSERT INTO tenant_onboarding_profiles
          (tenant_id,country_code,accounting_mode,contact_json,created_by,created_at,updated_by,updated_at)
         VALUES (?,'KE','PERPETUAL',?,?,?,?,?)`,
      )
      .bind(
        cloud.tenantId,
        JSON.stringify({ email: "owner@example.test" }),
        cloud.manager.id,
        "2026-01-01",
        cloud.manager.id,
        "2026-01-01",
      )
      .run();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("activates the branch, after which its PC connects and still takes no sales", async () => {
    expect(await setup().status()).toMatchObject({ allowed: false });
    await expect(setup().connect("Front desk")).rejects.toThrow();

    const sent = (await (await activation("/send", {}))!.json()) as { sentTo: string };
    expect(mails.at(-1)!.to).toEqual([{ email: "owner@example.test" }]);
    expect(sent.sentTo).toBe("o****@example.test");
    const code = lastCode();
    expect(mails.at(-1)!.subject).not.toContain(code);
    const everything = JSON.stringify([
      (await cloud.db.prepare("SELECT * FROM feature_flags").all()).results,
      (await cloud.db.prepare("SELECT * FROM audit_events").all()).results,
      (await cloud.db.prepare("SELECT * FROM email_delivery_log").all()).results,
    ]);
    expect(everything).not.toContain(code);
    expect(everything).not.toContain(code.replace("-", ""));

    await activation("/confirm", { code: code.toLowerCase() });
    expect(await lifecycle()).toBe("ACTIVE");
    expect(await setup().status()).toMatchObject({ allowed: true });
    expect(await setup().connect("Front desk")).toMatchObject({ state: "READY", complete: true });
    expect(runtime.core.authority.current().mode).toBe("SHADOW");
    // A used code can't be used again.
    await expect(activation("/confirm", { code })).rejects.toThrow();
  });

  it("refuses wrong, old and too many codes", async () => {
    await activation("/send", {});
    const first = lastCode();
    await expect(activation("/send", {})).rejects.toThrow(/Wait a minute/);
    for (let attempt = 0; attempt < 5; attempt += 1)
      await expect(activation("/confirm", { code: "AAAA-AAAA" })).rejects.toThrow(/isn't right/);
    await expect(activation("/confirm", { code: first })).rejects.toThrow(/Too many wrong/);

    later(61_000);
    await activation("/send", {});
    await expect(activation("/confirm", { code: first })).rejects.toThrow(/isn't right/);
    later(31 * 60_000);
    await expect(activation("/confirm", { code: lastCode() })).rejects.toThrow(/expired/);
    for (let send = 0; send < 3; send += 1) {
      later(61_000);
      await activation("/send", {});
    }
    later(61_000);
    await expect(activation("/send", {})).rejects.toThrow(/tomorrow/);
    expect(await lifecycle()).toBe("CONFIGURING");
  });

  it("needs the device permission and an assigned branch", async () => {
    await expect(activation("/send", {}, { permissions: [] })).rejects.toThrow(/permission/);
    await expect(activation("/send", {}, { assignedBranchIds: [] })).rejects.toThrow(/branch/);
    expect(mails).toHaveLength(0);
  });

  it("never overrides Seramet's own switch-off, and leaves the branch as it was", async () => {
    await cloud.db
      .prepare(
        `INSERT INTO feature_flags (tenant_id,key,enabled,configuration_json,updated_by,updated_at)
         VALUES (?,'hybrid.rollout.v1',0,?,'platform','2026-01-01')`,
      )
      .bind(cloud.tenantId, JSON.stringify({ protocolVersion: 1, revision: 3, rules: [] }))
      .run();
    await activation("/send", {});
    await expect(activation("/confirm", { code: lastCode() })).rejects.toThrow(/paused/);
    expect(await lifecycle()).toBe("CONFIGURING");
  });
});
