import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { createDemoFixtureDatabase } from "@/server/database/local-development-database";
import type { SqliteD1TestDatabase } from "@/server/database/sqlite-test-adapter";
import { applyStaffDevicePolicy } from "@/server/staff-device-policy";
import { staffStationAccess } from "@/server/staff-station-access";
import { staffRolePresets } from "@/platform/staff-role-presets";
import { permissions, allPermissionCodes } from "@/platform/permissions";
import { authorizeSerametMutation, type ServerActor, type SerametEnv } from "@/lib/seramet-auth";
import { roleCanAccessPath } from "@/components/app/nav";
describe("staff device and station policy", () => {
  let db: SqliteD1TestDatabase, actor: ServerActor;
  const tenant = "tenant-demo-mona",
    branch = "branch-demo-westlands";
  beforeEach(() => {
    db = createDemoFixtureDatabase();
    const user = db.sqlite
      .prepare("SELECT id FROM users WHERE tenant_id=? LIMIT 1")
      .get(tenant) as { id: string };
    db.sqlite
      .prepare("INSERT INTO user_branches VALUES(?,?,?) ON CONFLICT DO NOTHING")
      .run(tenant, user.id, branch);
    actor = {
      id: user.id,
      name: "Disposable",
      tenantId: tenant,
      branchId: branch,
      branch: "Westlands",
      authLevel: "FULL",
      role: "Configured role",
      roleIds: [],
      permissions: allPermissionCodes,
      assignedBranches: [{ id: branch, name: "Westlands" }],
      assignedBranchIds: [branch],
      branchScope: { type: "BRANCH", branchId: branch },
    };
  });
  afterEach(() => db.close());
  it("lets any signed-in staff member sell from the device they signed in on", async () => {
    const canSeePos = (granted: ServerActor) =>
      roleCanAccessPath(granted.role, "/pos", granted.branch, granted.permissions, tenant);
    // A phone or browser that isn't a registered till, signed in with email or PIN alike.
    for (const authLevel of ["FULL", "POS_PIN"] as const) {
      const phone = await applyStaffDevicePolicy({ ...actor, authLevel }, db);
      expect(phone.salesTerminal).toBe(true);
      expect(phone.permissions).toEqual(actor.permissions);
      expect(canSeePos(phone)).toBe(true);
      expect(() => authorizeSerametMutation(phone, "createOrder", tenant, branch)).not.toThrow();
    }
    // A revoked or wrong-type device no longer takes selling away either.
    const id = crypto.randomUUID();
    db.sqlite
      .prepare(
        "INSERT INTO hardware_devices(tenant_id,id,branch_id,device_type,name,trust_status,lifecycle_state,registered_at,payload_json) VALUES(?,?,?,'KDS','Disposable','REVOKED','ACTIVE',?,'{}')",
      )
      .run(tenant, id, branch, new Date().toISOString());
    expect((await applyStaffDevicePolicy({ ...actor, deviceId: id }, db)).salesTerminal).toBe(true);
  });
  it("still limits staff to their role and keeps sales in the active branch", async () => {
    const waiter = await applyStaffDevicePolicy(
      { ...actor, permissions: [permissions.attendanceUse, permissions.ordersView] },
      db,
    );
    expect(() => authorizeSerametMutation(waiter, "createOrder", tenant, branch)).toThrow(
      /Permission .* is required/,
    );
    const seller = await applyStaffDevicePolicy(actor, db);
    const otherBranch = db.sqlite
      .prepare("SELECT id FROM branches WHERE tenant_id=? AND id<>? LIMIT 1")
      .get(tenant, branch) as { id: string };
    expect(() =>
      authorizeSerametMutation(
        { ...seller, assignedBranchIds: [branch, otherBranch.id] },
        "createOrder",
        tenant,
        otherBranch.id,
      ),
    ).toThrow(/active branch/);
  });
  it("assigns real branch stations with revision conflict and durable audit", async () => {
    const station = db.sqlite
      .prepare("SELECT id FROM stations WHERE tenant_id=? AND branch_id=? LIMIT 1")
      .get(tenant, branch) as { id: string };
    const payload = { branchId: branch, stationIds: [station.id], expectedVersion: 0 };
    const req = () =>
      new Request("http://localhost/api", { method: "PUT", body: JSON.stringify(payload) });
    await staffStationAccess(req(), { SERAMET_DB: db } as SerametEnv, actor, actor.id);
    await expect(
      staffStationAccess(req(), { SERAMET_DB: db } as SerametEnv, actor, actor.id),
    ).rejects.toThrow(/changed/);
    const chef = await applyStaffDevicePolicy(
      { ...actor, permissions: staffRolePresets.chef!.permissions },
      db,
    );
    expect(chef.kitchenStationIds).toEqual([station.id]);
    expect(
      db.sqlite
        .prepare(
          "SELECT COUNT(*) total FROM staff_access_events WHERE entity_type='STATION_ACCESS'",
        )
        .get(),
    ).toMatchObject({ total: 1 });
    await expect(
      staffStationAccess(
        new Request("http://localhost/api", {
          method: "PUT",
          body: JSON.stringify({ ...payload, stationIds: ["wrong-station"], expectedVersion: 1 }),
        }),
        { SERAMET_DB: db } as SerametEnv,
        actor,
        actor.id,
      ),
    ).rejects.toThrow(/not active/);
  });
  it("makes attendance universal without granting ordinary roles approval or financial administration", () => {
    for (const preset of Object.values(staffRolePresets))
      expect(preset.permissions).toContain(permissions.attendanceUse);
    for (const key of ["chef", "headChef", "bartender"]) {
      const role = staffRolePresets[key]!;
      expect(role.permissions).not.toContain(permissions.paymentsRecord);
      expect(role.permissions).not.toContain(permissions.usersManage);
      expect(role.permissions).not.toContain(permissions.procurementRequisitionApprove);
    }
    expect(staffRolePresets.headChef!.permissions).toContain(permissions.cookbookPublish);
  });
});
