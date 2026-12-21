import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerActor } from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import {
  createDefaultDemoPlatformState,
  DEMO_TENANT_ID,
  DEMO_WESTLANDS_BRANCH_ID,
  DEMO_NGONG_BRANCH_ID,
} from "@/platform/demo/default-demo-data";
import {
  ConfigurationRepository,
  setConfigurationRepositoryForTests,
} from "@/platform/repositories/configuration-repository";
import { createDemoFixtureDatabase } from "@/server/database/local-development-database";
import type { SqliteD1TestDatabase } from "@/server/database/sqlite-test-adapter";
import { testDeliveryDefinition } from "@/integrations/delivery/test-delivery-provider";
import { readMarketplacePolicy, saveMarketplacePolicy } from "./policy-service";

const actor: ServerActor = {
  id: "policy-manager",
  name: "Policy manager",
  tenantId: DEMO_TENANT_ID,
  permissions: [permissions.settingsIntegrationManage],
  roleIds: [],
  role: "Manager",
  branchId: DEMO_WESTLANDS_BRANCH_ID,
  branch: "Westlands",
  branchScope: { type: "BRANCH", branchId: DEMO_WESTLANDS_BRANCH_ID },
  assignedBranchIds: [DEMO_WESTLANDS_BRANCH_ID],
  assignedBranches: [{ id: DEMO_WESTLANDS_BRANCH_ID, name: "Westlands" }],
};
describe.sequential("marketplace persisted policy HC-001/002/003/005/007", () => {
  let db: SqliteD1TestDatabase;
  beforeEach(() => {
    db = createDemoFixtureDatabase();
    const state = createDefaultDemoPlatformState();
    state.providers.push(testDeliveryDefinition);
    setConfigurationRepositoryForTests(new ConfigurationRepository(state));
    for (const [id, branch, minutes] of [
      ["store-a", DEMO_WESTLANDS_BRANCH_ID, 17],
      ["store-b", DEMO_WESTLANDS_BRANCH_ID, 43],
      ["other-branch", DEMO_NGONG_BRANCH_ID, 28],
    ] as const) {
      db.sqlite
        .prepare(
          `INSERT INTO provider_connections (tenant_id,id,branch_id,provider_id,environment,status,secret_reference,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          DEMO_TENANT_ID,
          id,
          branch,
          testDeliveryDefinition.id,
          "SANDBOX",
          "CONFIGURED",
          "secret://test/unchanged",
          JSON.stringify({
            displayName: id,
            configuration: {
              defaultPrepMinutes: minutes,
              menuItemIds: ["item-a"],
              orderChannelId: "channel-a",
            },
            callbackUrl: "https://example.test/callback",
          }),
          "2026-12-13",
          "2026-12-13",
        );
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  async function input(id = "store-a") {
    const current = await readMarketplacePolicy(db, actor, id);
    return {
      connectionId: id,
      revision: current.revision,
      policy: {
        ...current.policy,
        defaultPrepMinutes: 31,
        defaultPauseDuration: "47",
        defaultPauseDelayMinutes: 13,
        defaultUnavailableDuration: "92",
        slaWarningMinutes: 16,
      },
      reason: "Adjust store operations defaults",
    };
  }
  function stored(id = "store-a") {
    return db.sqlite
      .prepare(
        "SELECT payload_json,secret_reference,status FROM provider_connections WHERE tenant_id=? AND id=?",
      )
      .get(DEMO_TENANT_ID, id) as {
      payload_json: string;
      secret_reference: string;
      status: string;
    };
  }
  function audits() {
    return db.sqlite
      .prepare(
        "SELECT branch_id,actor_id,metadata_json FROM audit_events WHERE action='MARKETPLACE_POLICY_UPDATED'",
      )
      .all();
  }
  it("persists scoped defaults, preserves credentials/menu/status and audits an identical retry once", async () => {
    const beforeB = stored("store-b");
    const change = await input();
    const saved = await saveMarketplacePolicy(db, actor, change);
    expect(await readMarketplacePolicy(db, actor, "store-a")).toEqual(saved);
    expect(await saveMarketplacePolicy(db, actor, change)).toEqual(saved);
    expect(stored("store-b")).toEqual(beforeB);
    expect((await readMarketplacePolicy(db, actor, "store-b")).policy.defaultPrepMinutes).toBe(43);
    expect(stored()).toMatchObject({
      status: "CONFIGURED",
      secret_reference: "secret://test/unchanged",
    });
    expect(JSON.parse(stored().payload_json)).toMatchObject({
      callbackUrl: "https://example.test/callback",
      configuration: { menuItemIds: ["item-a"], orderChannelId: "channel-a", ...change.policy },
    });
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ branch_id: DEMO_WESTLANDS_BRANCH_ID, actor_id: actor.id });
  });
  it("rejects missing permission, cross-tenant and cross-branch writes without mutation", async () => {
    const change = await input();
    const before = stored();
    await expect(
      saveMarketplacePolicy(db, { ...actor, permissions: [] }, change),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      saveMarketplacePolicy(db, { ...actor, tenantId: "other-tenant" }, change),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      saveMarketplacePolicy(db, actor, { ...change, connectionId: "other-branch" }),
    ).rejects.toMatchObject({ status: 403 });
    expect(stored()).toEqual(before);
    expect(audits()).toHaveLength(0);
  });
  it("rejects malformed policy and prevents stale saves from overwriting other configuration edits", async () => {
    const change = await input();
    await expect(
      saveMarketplacePolicy(db, actor, {
        ...change,
        policy: { ...change.policy, uberOrderApi: "EATS_POS" },
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      saveMarketplacePolicy(db, actor, {
        ...change,
        policy: { ...change.policy, unmappedItemPolicy: "USE_EXTERNAL_DESCRIPTION" },
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      saveMarketplacePolicy(db, actor, {
        ...change,
        policy: { ...change.policy, maximumPrepMinutes: 10 },
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      saveMarketplacePolicy(db, actor, {
        ...change,
        policy: { ...change.policy, credentials: "not-accepted" },
      }),
    ).rejects.toMatchObject({ status: 400 });
    const payload = JSON.parse(stored().payload_json);
    payload.configuration.menuItemIds = ["item-b"];
    db.sqlite
      .prepare("UPDATE provider_connections SET payload_json=? WHERE tenant_id=? AND id=?")
      .run(JSON.stringify(payload), DEMO_TENANT_ID, "store-a");
    await expect(saveMarketplacePolicy(db, actor, change)).rejects.toMatchObject({ status: 409 });
    expect(JSON.parse(stored().payload_json)).toEqual(payload);
    expect(audits()).toHaveLength(0);
  });
  it("detects a race after reading, without a false audit record", async () => {
    const change = await input();
    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
      const payload = JSON.parse(stored().payload_json);
      payload.configuration.menuItemIds = ["concurrent-item"];
      db.sqlite
        .prepare("UPDATE provider_connections SET payload_json=? WHERE tenant_id=? AND id=?")
        .run(JSON.stringify(payload), DEMO_TENANT_ID, "store-a");
      return batch(statements);
    });
    await expect(saveMarketplacePolicy(db, actor, change)).rejects.toMatchObject({ status: 409 });
    expect(JSON.parse(stored().payload_json).configuration.menuItemIds).toEqual([
      "concurrent-item",
    ]);
    expect(audits()).toHaveLength(0);
  });
  it("rolls policy back if audit persistence fails", async () => {
    const change = await input(),
      before = stored();
    db.sqlite.exec(
      "CREATE TRIGGER reject_policy_audit BEFORE INSERT ON audit_events WHEN NEW.action='MARKETPLACE_POLICY_UPDATED' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
    );
    await expect(saveMarketplacePolicy(db, actor, change)).rejects.toThrow("audit unavailable");
    expect(stored()).toEqual(before);
  });
});
