import { bootstrapVerified } from "@/testing/verified-bootstrap";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { configureTransactionRecordIdNamespace } from "@/lib/transaction-engine";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { createLocalCore, CREDENTIAL_SECRET, type LocalCore } from "@/local-runtime/core";
import { silentLogger } from "@/local-runtime/logger";
import { resolveRuntimePaths } from "@/local-runtime/paths";
import { createSecretStore } from "@/local-runtime/secret-store";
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
let core: LocalCore;
let directory: string;

function openCore() {
  const paths = resolveRuntimePaths(directory);
  return createLocalCore({
    config: parseRuntimeConfig({ environment: "test", cloudBaseUrl: CLOUD_URL }),
    paths,
    logger: silentLogger,
    migrationsDirectory: resolve(process.cwd(), "migrations"),
    fetch: cloud.fetch,
    secrets: createSecretStore(paths.secrets, { protection: "file-permissions" }),
  });
}

beforeEach(async () => {
  cloud = await createCloudFixture();
  directory = mkdtempSync(join(tmpdir(), "seramet-runtime-"));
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

describe("local runtime core", () => {
  it("bootstraps a branch, signs in offline and sells for cash under local authority", async () => {
    const result = await bootstrapVerified(core, {
      database: core.database,
      client: core.cloudClient(CLOUD_URL)!,
      cloudBaseUrl: CLOUD_URL,
      logger: silentLogger,
    });
    expect(result.tenantId).toBe(cloud.tenantId);
    expect(result.branchId).toBe(cloud.branchId);
    // Only the enrolled branch's staff were downloaded, without contact details.
    const users = core.database.all<{ id: string; email: string | null }>(
      "SELECT id, email FROM users",
    );
    expect(users.map((user) => user.id).sort()).toEqual(["user-amina", "user-peter"]);
    expect(users.every((user) => user.email === null)).toBe(true);

    cloud.network.offline = true;
    const session = await core.auth.signInWithPin({ userId: "user-amina", pin: "4826" });
    const actor = core.auth.authenticate(session.token);
    await expect(
      core.transactions.execute({
        actor,
        action: "upsertAndSendKitchen",
        payload: {
          draft: {
            tenantId: cloud.tenantId,
            branchId: cloud.branchId,
            branch: cloud.branchId,
            customer: "Walk-in",
            channel: "TAKEAWAY",
            cashier: actor.id,
            lines: [],
          },
        },
        idempotencyKey: "command:00000000-0000-4000-8000-000000000001",
      }),
    ).rejects.toMatchObject({ code: "LOCAL_WRITE_AUTHORITY_REQUIRED" });

    core.authority.grant({ actorId: "user-peter", reason: "Certification run" });
    const placed = await core.transactions.execute({
      actor,
      action: "upsertAndSendKitchen",
      payload: {
        draft: {
          tenantId: cloud.tenantId,
          branchId: cloud.branchId,
          branch: cloud.branchId,
          customer: "Walk-in",
          channel: "TAKEAWAY",
          cashier: actor.id,
          lines: [
            {
              id: "line-1",
              productId: "menu-nyama",
              name: "NYAMA",
              category: "Food",
              quantity: 1,
              unitPrice: 1200,
              productionStation: "KITCHEN",
            },
          ],
        },
      },
      idempotencyKey: "command:00000000-0000-4000-8000-000000000002",
    });
    const order = placed.state.orders[0]!;
    expect(order.id).toMatch(/^ORD-L[0-9A-Z]{7}-00001$/);
    expect(placed.localSequence).toBe(1);
    const events = core.database.all<{ sequence: number }>("SELECT sequence FROM domain_events");
    expect(events.length).toBeGreaterThan(0);
  });
});
