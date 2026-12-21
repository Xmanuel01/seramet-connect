import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authenticateSerametRequest,
  SerametHttpError,
  type SerametEnv,
  type ServerActor,
} from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import { HYBRID_POLICY_KEY } from "@/hybrid/rollout-contract";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { handleHybridRolloutApi } from "./hybrid-rollout-api";

vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

const tenantId = "tenant-a";
const branchId = "branch-a";
const deviceId = "device-a";
const admin: ServerActor = {
  id: "platform-admin",
  name: "Platform admin",
  tenantId,
  branchId,
  deviceId,
  sessionId: "test-session",
  roleIds: [],
  permissions: [permissions.platformTenantsProvision],
  assignedBranchIds: [branchId],
  assignedBranches: [{ id: branchId, name: "Test branch" }],
  branchScope: { type: "BRANCH", branchId },
  role: "Admin",
  branch: "Test branch",
  authLevel: "FULL",
};
const target = "/api/seramet/platform/hybrid/rollout?tenantId=tenant-a";
const status = "/api/seramet/hybrid/status";
const input = {
  expectedRevision: 0,
  enabled: true,
  reason: "Controlled pilot rollout",
  rules: [{ capability: "companion", branchId, deviceId, enabled: true }],
};
const makeRequest = (path: string, method = "GET", body?: unknown) =>
  new Request("https://seramet.test" + path, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe("hybrid platform rollout API on migrated schema", () => {
  let db: SqliteD1TestDatabase;
  let env: SerametEnv;
  const call = (path: string, method = "GET", body?: unknown) =>
    handleHybridRolloutApi(makeRequest(path, method, body), env);
  const audits = () =>
    db
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='HYBRID_ROLLOUT_CHANGED'")
      .first("n");
  beforeEach(async () => {
    db = createMigratedTestDatabase();
    for (const [tenant, branch, device] of [
      [tenantId, branchId, deviceId],
      ["tenant-b", "branch-b", "device-b"],
    ]) {
      await db
        .prepare(
          "INSERT INTO tenants(id,slug,legal_name,trading_name,default_currency,timezone,locale,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        )
        .bind(
          tenant,
          tenant,
          tenant,
          tenant,
          "KES",
          "Africa/Nairobi",
          "en-KE",
          "2026-01-01",
          "2026-01-01",
        )
        .run();
      await db
        .prepare("INSERT INTO branches(tenant_id,id,code,name,timezone) VALUES (?,?,?,?,?)")
        .bind(tenant, branch, branch, branch, "Africa/Nairobi")
        .run();
      await db
        .prepare(
          "INSERT INTO hardware_devices(tenant_id,id,branch_id,device_type,name,trust_status,registered_at,lifecycle_state) VALUES (?,?,?,?,?,?,?,?)",
        )
        .bind(tenant, device, branch, "POS_TERMINAL", device, "ACTIVE", "2026-01-01", "ACTIVE")
        .run();
    }
    env = { SERAMET_DB: db, SERAMET_PLATFORM_ADMINS: tenantId + ":" + admin.id };
    vi.mocked(authenticateSerametRequest).mockResolvedValue(admin);
  });
  afterEach(() => {
    db.close();
    vi.resetAllMocks();
  });

  it("leaves unrelated routes untouched and defaults to cloud with no writes", async () => {
    expect(await call("/api/seramet/orders")).toBeNull();
    expect(authenticateSerametRequest).not.toHaveBeenCalled();
    const response = (await call(status))!;
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({ mode: "cloud", revision: 0 });
    expect(await db.prepare("SELECT COUNT(*) n FROM feature_flags").first("n")).toBe(0);
    expect(await audits()).toBe(0);
  });
  it("enforces authentication, full platform authorization and credential-change policy", async () => {
    vi.mocked(authenticateSerametRequest).mockRejectedValueOnce(
      new SerametHttpError(401, "Authentication required"),
    );
    await expect(call(status)).rejects.toMatchObject({ status: 401 });
    for (const actor of [
      { ...admin, authLevel: "POS_PIN" as const },
      { ...admin, permissions: [] },
      { ...admin, credentialChangeRequired: true },
      { ...admin, id: "other-admin" },
    ]) {
      vi.mocked(authenticateSerametRequest).mockResolvedValue(actor);
      await expect(call(target, "PUT", input)).rejects.toMatchObject({ status: 403 });
    }
    expect(await audits()).toBe(0);
  });
  it("persists audited policy, scopes status, rejects stale updates and permits emergency disable", async () => {
    const result = await (await call(target, "PUT", input))!.json();
    expect(result).toMatchObject({ enabled: true, policy: { revision: 1 } });
    const response = await (await call(status))!.json();
    expect(
      response.capabilities.find((c: { capability: string }) => c.capability === "companion"),
    ).toMatchObject({ requested: true, effective: false });
    expect(await audits()).toBe(1);
    await expect(call(target, "PUT", input)).rejects.toMatchObject({ status: 409 });
    expect(await audits()).toBe(1);
    // Disable remains possible after the originally scoped device has been revoked.
    await db
      .prepare(
        "UPDATE hardware_devices SET trust_status='REVOKED', lifecycle_state='REVOKED' WHERE tenant_id=? AND id=?",
      )
      .bind(tenantId, deviceId)
      .run();
    await expect(call(status)).rejects.toMatchObject({ status: 403 });
    const disabled = await (await call(target, "PUT", {
      ...input,
      expectedRevision: 1,
      enabled: false,
      rules: [],
    }))!.json();
    expect(disabled).toMatchObject({ enabled: false, policy: { revision: 2 } });
    expect(await audits()).toBe(2);
  });
  it("rejects cross-tenant scopes, inactive branch and unassigned context", async () => {
    await expect(
      call(target, "PUT", {
        ...input,
        rules: [{ capability: "companion", branchId: "branch-b", enabled: true }],
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      call(target, "PUT", {
        ...input,
        rules: [{ capability: "companion", branchId, deviceId: "device-b", enabled: true }],
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(call(status + "?tenantId=tenant-b")).rejects.toMatchObject({ status: 400 });
    vi.mocked(authenticateSerametRequest).mockResolvedValue({ ...admin, assignedBranchIds: [] });
    await expect(call(status)).rejects.toMatchObject({ status: 403 });
    vi.mocked(authenticateSerametRequest).mockResolvedValue(admin);
    await db
      .prepare("UPDATE branches SET lifecycle_state='SUSPENDED' WHERE tenant_id=? AND id=?")
      .bind(tenantId, branchId)
      .run();
    await expect(call(status)).rejects.toMatchObject({ status: 403 });
    expect(await audits()).toBe(0);
  });
  it("validates method, target, schema and byte limit", async () => {
    await expect(call(status, "POST", {})).rejects.toMatchObject({ status: 405 });
    await expect(call(target + "&tenantId=tenant-b")).rejects.toMatchObject({ status: 400 });
    await expect(call(target, "PUT", { ...input, enabled: "true" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(call(target, "PUT", { oversized: "x".repeat(140000) })).rejects.toMatchObject({
      status: 413,
    });
    expect(await audits()).toBe(0);
  });
  it("rolls back policy and audit atomically on audit failure", async () => {
    await db.exec(
      "CREATE TRIGGER reject_hybrid_audit BEFORE INSERT ON audit_events WHEN NEW.action='HYBRID_ROLLOUT_CHANGED' BEGIN SELECT RAISE(ABORT,'test audit failure'); END",
    );
    await expect(call(target, "PUT", input)).rejects.toThrow("test audit failure");
    expect(await db.prepare("SELECT COUNT(*) n FROM feature_flags").first("n")).toBe(0);
    expect(await audits()).toBe(0);
  });
  it("fails closed on corrupt policy and correctly updates a valid noncanonical stored record", async () => {
    const stored = '{ "rules": [], "revision": 1, "protocolVersion": 1 }';
    await db
      .prepare(
        "INSERT INTO feature_flags(tenant_id,key,enabled,configuration_json,updated_by,updated_at) VALUES (?,?,?,?,?,?)",
      )
      .bind(tenantId, HYBRID_POLICY_KEY, 0, stored, admin.id, "2026-01-01")
      .run();
    expect(
      await (await call(target, "PUT", { ...input, expectedRevision: 1 }))!.json(),
    ).toMatchObject({ policy: { revision: 2 } });
    await db
      .prepare("UPDATE feature_flags SET configuration_json='{}' WHERE tenant_id=? AND key=?")
      .bind(tenantId, HYBRID_POLICY_KEY)
      .run();
    await expect(call(status)).rejects.toMatchObject({ status: 503 });
  });
  it("lets only the disabled reset replace a corrupt record, audited and without moving the revision backwards", async () => {
    await db
      .prepare(
        "INSERT INTO feature_flags(tenant_id,key,enabled,configuration_json,updated_by,updated_at) VALUES (?,?,?,?,?,?)",
      )
      .bind(
        tenantId,
        HYBRID_POLICY_KEY,
        1,
        '{"protocolVersion":99,"revision":7,"rules":"bad"}',
        admin.id,
        "2026-01-01",
      )
      .run();
    await expect(call(target)).rejects.toMatchObject({ status: 503 });
    await expect(call(target, "PUT", { ...input, expectedRevision: 7 })).rejects.toMatchObject({
      status: 503,
    });
    await expect(
      call(target, "PUT", { ...input, expectedRevision: 7, enabled: false }),
    ).rejects.toMatchObject({ status: 503 });
    expect(await audits()).toBe(0);
    const reset = {
      expectedRevision: 0,
      enabled: false,
      rules: [],
      reason: "Reset corrupt record",
    };
    expect(await (await call(target, "PUT", reset))!.json()).toMatchObject({
      enabled: false,
      policy: { revision: 8, rules: [] },
    });
    expect(
      await db
        .prepare("SELECT COUNT(*) n FROM audit_events WHERE action='HYBRID_ROLLOUT_RESET'")
        .first("n"),
    ).toBe(1);
    expect(await (await call(target))!.json()).toMatchObject({
      enabled: false,
      policy: { revision: 8 },
    });
    expect(await (await call(status))!.json()).toMatchObject({ mode: "cloud", revision: 8 });
    await expect(call(target, "PUT", reset)).rejects.toMatchObject({ status: 409 });
  });
  it("rejects a corrupt-record reset when the stored record changed underneath it", async () => {
    await db
      .prepare(
        "INSERT INTO feature_flags(tenant_id,key,enabled,configuration_json,updated_by,updated_at) VALUES (?,?,?,?,?,?)",
      )
      .bind(tenantId, HYBRID_POLICY_KEY, 0, "not json", admin.id, "2026-01-01")
      .run();
    await db
      .prepare(
        "CREATE TRIGGER race_hybrid_policy BEFORE UPDATE ON feature_flags WHEN OLD.configuration_json='not json' BEGIN SELECT RAISE(IGNORE); END",
      )
      .run();
    await expect(
      call(target, "PUT", {
        expectedRevision: 0,
        enabled: false,
        rules: [],
        reason: "Reset corrupt record",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      await db
        .prepare("SELECT configuration_json c FROM feature_flags WHERE tenant_id=? AND key=?")
        .bind(tenantId, HYBRID_POLICY_KEY)
        .first("c"),
    ).toBe("not json");
    expect(
      await db
        .prepare("SELECT COUNT(*) n FROM audit_events WHERE action LIKE 'HYBRID_%'")
        .first("n"),
    ).toBe(0);
  });
});
