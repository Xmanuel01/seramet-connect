import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import type { ServerActor, SerametEnv } from "@/lib/seramet-auth";
import { authenticateSerametRequest } from "@/lib/seramet-auth";
import { handleIdentityDeviceApi } from "@/server/identity-device-api";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { PosIdentityService } from "@/server/pos-auth-service";
import { RestaurantRegistrationService } from "@/server/registration-service";
import type { VerifiedExternalIdentity } from "@/server/identity/supabase-identity";

// Staff with a login can sign in on any phone or computer, not only on an enrolled till.
// Selling, payments and cash still need an enrolled till (staff device policy).
let db: SqliteD1TestDatabase;

describe.sequential("staff sign-in on any device", () => {
  beforeEach(() => {
    db = createMigratedTestDatabase();
  });

  afterEach(() => db.close());

  it("signs a staff member in without a till at their branch, with no till on the session", async () => {
    const { owner, roleId } = await business("one");
    const service = new PosIdentityService(db);
    const employee = await service.createEmployee(owner, employeeInput(roleId, owner.branchId));

    const login = await service.loginEmployee(undefined, "cash-01", "602947", "network-a");
    expect(login.anyDevice).toBe(true);
    expect(login.pinLength).toBe(6);
    expect(login.employee).toMatchObject({
      id: employee.id,
      branchId: owner.branchId,
      tenantId: owner.tenantId,
    });
    const row = db.sqlite
      .prepare("SELECT device_id,branch_id FROM pos_sessions WHERE tenant_id=? AND user_id=?")
      .get(owner.tenantId, employee.id) as { device_id: string | null; branch_id: string };
    expect(row).toEqual({ device_id: null, branch_id: owner.branchId });

    const actor = await service.authenticatePosSession(login.token);
    expect(actor.deviceId).toBeUndefined();
    expect(actor.branchId).toBe(owner.branchId);
    expect(actor.authLevel).toBe("POS_PIN");

    // Without a till, a cashier can sign in and sell from this device.
    const request = new Request("https://pos.seramet.test/api/seramet/auth/session", {
      headers: { cookie: `seramet_pos_session=${login.token}` },
    });
    const policed = await authenticateSerametRequest(request, env());
    expect(policed.salesTerminal).toBe(true);
    expect(policed.permissions).toContain(permissions.posAccess);
    expect(policed.permissions).toContain(permissions.attendanceUse);
  }, 30_000);

  it("answers the sign-in screen and sends a cashier without a till to the till screen", async () => {
    const { owner, roleId } = await business("one");
    await new PosIdentityService(db).createEmployee(owner, employeeInput(roleId, owner.branchId));
    const response = await signIn("CASH-01", "602947");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      anyDevice: true,
      pinLength: 6,
      mustChangePin: false,
      nextPath: "/pos",
    });
    expect(response.headers.get("set-cookie") ?? "").toContain("seramet_pos_session=");
  }, 30_000);

  it("keeps the lockout: five wrong PINs lock the account even with the right PIN", async () => {
    const { owner, roleId } = await business("one");
    const service = new PosIdentityService(db);
    await service.createEmployee(owner, employeeInput(roleId, owner.branchId));
    for (let attempt = 1; attempt <= 4; attempt++) {
      await expect(service.loginEmployee(undefined, "CASH-01", "111222")).rejects.toThrow(
        /incorrect/i,
      );
    }
    await expect(service.loginEmployee(undefined, "CASH-01", "111222")).rejects.toMatchObject({
      status: 429,
    });
    await expect(service.loginEmployee(undefined, "CASH-01", "602947")).rejects.toThrow(
      /temporarily locked/i,
    );
    const attempts = db.sqlite
      .prepare("SELECT COUNT(*) count FROM authentication_attempts WHERE device_id IS NULL")
      .get() as { count: number };
    expect(attempts.count).toBe(6);
  }, 30_000);

  it("caps sign-in tries per email or code from devices that aren't tills", async () => {
    const { owner, roleId } = await business("one");
    await new PosIdentityService(db).createEmployee(owner, employeeInput(roleId, owner.branchId));
    // Ten tries in fifteen minutes per identifier, whatever the network.
    for (let attempt = 1; attempt <= 10; attempt++) {
      const response = await signIn("NOBODY-01", "602947", `198.51.100.${attempt}`);
      expect(response.status).toBe(401);
    }
    const capped = await signIn("NOBODY-01", "602947", "198.51.100.77").catch(
      (error: unknown) => error as { status?: number },
    );
    expect(capped instanceof Response ? capped.status : capped.status).toBe(429);
    const other = await signIn("CASH-01", "602947", "198.51.100.78");
    expect(other.status).toBe(200);
  }, 60_000);

  it("uses the PIN to tell apart two businesses with the same code, and refuses a true tie", async () => {
    const first = await business("one");
    const second = await business("two");
    const service = new PosIdentityService(db);
    await service.createEmployee(first.owner, employeeInput(first.roleId, first.owner.branchId));
    await service.createEmployee(second.owner, {
      ...employeeInput(second.roleId, second.owner.branchId),
      pin: "830275",
      pinConfirmation: "830275",
    });
    // A wrong PIN gets the same answer as an unknown code, so nothing leaks.
    await expect(service.loginEmployee(undefined, "CASH-01", "111222")).rejects.toThrow(
      /incorrect/i,
    );
    const atSecond = await service.loginEmployee(undefined, "CASH-01", "830275");
    expect(atSecond.employee.tenantId).toBe(second.owner.tenantId);
    const atFirst = await service.loginEmployee(undefined, "CASH-01", "602947");
    expect(atFirst.employee.tenantId).toBe(first.owner.tenantId);

    await service.resetPin(second.owner, atSecond.employee.id, {
      pin: "602947",
      pinConfirmation: "602947",
      reason: "Same PIN at both businesses for this test",
    });
    await expect(service.loginEmployee(undefined, "CASH-01", "602947")).rejects.toThrow(
      /more than one business/i,
    );
    db.sqlite
      .prepare("UPDATE employee_pin_credentials SET locked_until=? WHERE tenant_id=?")
      .run(new Date(Date.now() + 60_000).toISOString(), second.owner.tenantId);
    await expect(service.loginEmployee(undefined, "CASH-01", "602947")).rejects.toThrow(
      /locked|more than one business/i,
    );
  }, 60_000);

  it("never selects a business from a truncated identifier lookup", async () => {
    const service = new PosIdentityService(db);
    const owners = [];
    for (let i = 0; i < 6; i++) {
      const { owner, roleId } = await business(`shared${i}`);
      await service.createEmployee(owner, employeeInput(roleId, owner.branchId));
      owners.push(owner);
    }
    // Only the first and sixth match: checking the first five would issue a session.
    const sorted = owners.sort((a, b) => a.tenantId.localeCompare(b.tenantId));
    for (const owner of sorted.slice(1, 5)) {
      const row = db.sqlite
        .prepare("SELECT id FROM users WHERE tenant_id=? AND employee_code='CASH-01'")
        .get(owner.tenantId) as { id: string };
      await service.resetPin(owner, row.id, {
        pin: "830275",
        pinConfirmation: "830275",
        reason: "Shared employee code test",
      });
    }
    await expect(service.loginEmployee(undefined, "CASH-01", "602947")).rejects.toThrow(
      /incorrect/i,
    );
  }, 60_000);

  it("only says a branch is missing once the PIN is right", async () => {
    const { owner, roleId } = await business("one");
    const service = new PosIdentityService(db);
    const employee = await service.createEmployee(owner, employeeInput(roleId, owner.branchId));
    await db
      .prepare("DELETE FROM user_branches WHERE tenant_id=? AND user_id=?")
      .bind(owner.tenantId, employee.id)
      .run();
    await expect(service.loginEmployee(undefined, "CASH-01", "111222")).rejects.toThrow(
      /incorrect/i,
    );
    await expect(service.loginEmployee(undefined, "CASH-01", "602947")).rejects.toThrow(
      /main one/i,
    );
    expect(db.sqlite.prepare("SELECT COUNT(*) count FROM pos_sessions").get()).toEqual({
      count: 0,
    });
  }, 30_000);

  it("still refuses a till that is locked or revoked", async () => {
    const { owner, roleId } = await business("one");
    const service = new PosIdentityService(db);
    await service.createEmployee(owner, employeeInput(roleId, owner.branchId));
    const deviceId = crypto.randomUUID();
    await db
      .prepare(
        "INSERT INTO hardware_devices(tenant_id,id,branch_id,device_type,name,trust_status,registered_by,registered_at,payload_json,lifecycle_state,credential_version) VALUES(?,?,?,'POS_TERMINAL','Front till','PENDING',?,?,'{}','ACTIVATION_PENDING',0)",
      )
      .bind(owner.tenantId, deviceId, owner.branchId, owner.id, new Date().toISOString())
      .run();
    const device = await service.issueDeviceCredential(owner, deviceId);
    const onTill = await service.loginEmployee(device.credential, "CASH-01", "602947");
    expect(onTill.anyDevice).toBe(false);
    expect((await service.authenticatePosSession(onTill.token)).deviceId).toBe(deviceId);
    await db
      .prepare("UPDATE hardware_devices SET lifecycle_state='LOCKED' WHERE tenant_id=? AND id=?")
      .bind(owner.tenantId, deviceId)
      .run();
    await expect(service.loginEmployee(device.credential, "CASH-01", "602947")).rejects.toThrow(
      /unavailable on this device/i,
    );
    await expect(service.authenticatePosSession(onTill.token)).rejects.toThrow();
  }, 30_000);

  it("lets a staff member replace a temporary PIN without a till", async () => {
    const { owner, roleId } = await business("one");
    const service = new PosIdentityService(db);
    await service.createEmployee(owner, {
      ...employeeInput(roleId, owner.branchId),
      temporaryPin: true,
    });
    const setup = await service.loginEmployee(undefined, "CASH-01", "602947");
    expect(setup.mustChangePin).toBe(true);
    await service.changeOwnPin(setup.token, undefined, {
      currentPin: "602947",
      pin: "830275",
      pinConfirmation: "830275",
    });
    await expect(service.authenticatePosSession(setup.token)).rejects.toThrow(/revoked/i);
    const fresh = await service.loginEmployee(undefined, "CASH-01", "830275");
    expect(fresh.mustChangePin).toBe(false);
  }, 30_000);

  it("lets a staff member change their own PIN at any time, with the current one", async () => {
    const { owner, roleId } = await business("one");
    const service = new PosIdentityService(db);
    await service.createEmployee(owner, employeeInput(roleId, owner.branchId));
    const session = await service.loginEmployee(undefined, "CASH-01", "602947");
    expect(session.mustChangePin).toBe(false);
    const change = (currentPin: string, pin: string) =>
      service.changeOwnPin(session.token, undefined, { currentPin, pin, pinConfirmation: pin });
    await expect(change("111222", "830275")).rejects.toThrow(/Current PIN/);
    await expect(change("602947", "602947")).rejects.toThrow(/must differ/);
    await change("602947", "830275");
    await expect(service.authenticatePosSession(session.token)).rejects.toThrow(/revoked/i);
    await expect(service.loginEmployee(undefined, "CASH-01", "602947")).rejects.toThrow();
    expect((await service.loginEmployee(undefined, "CASH-01", "830275")).mustChangePin).toBe(false);
  }, 30_000);
});

function env() {
  return { SERAMET_DB: db, SERAMET_ENVIRONMENT: "development" } as SerametEnv;
}

async function signIn(identifier: string, pin: string, address = "198.51.100.10") {
  try {
    const response = await handleIdentityDeviceApi(
      new Request("https://pos.seramet.test/api/seramet/public/employee/login", {
        method: "POST",
        headers: {
          origin: "https://pos.seramet.test",
          "content-type": "application/json",
          "cf-connecting-ip": address,
        },
        body: JSON.stringify({ identifier, pin }),
      }),
      env(),
    );
    if (!response) throw new Error("Employee login route was not handled");
    return response;
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status) return new Response(null, { status });
    throw error;
  }
}

async function business(name: string) {
  const provisioned = await new RestaurantRegistrationService(db).register(
    identity(name),
    registration(name),
  );
  await db
    .prepare(
      "UPDATE branches SET lifecycle_state='ACTIVE',is_bootstrap=0 WHERE tenant_id=? AND id=?",
    )
    .bind(provisioned.tenantId, provisioned.branchId)
    .run();
  const owner = await ownerActor(provisioned, name);
  const roleId = `cashier-${name}`;
  await db
    .prepare(
      "INSERT INTO roles(tenant_id,id,code,name,active,payload_json) VALUES(?,?,'ANY_DEVICE_CASHIER','Cashier',1,'{}')",
    )
    .bind(owner.tenantId, roleId)
    .run();
  for (const code of [permissions.posAccess, permissions.attendanceUse]) {
    await db
      .prepare("INSERT INTO role_permissions(tenant_id,role_id,permission_code) VALUES(?,?,?)")
      .bind(owner.tenantId, roleId, code)
      .run();
  }
  return { owner, roleId };
}

function identity(name: string): VerifiedExternalIdentity {
  return {
    provider: "supabase",
    subject: `owner-subject-${name}`,
    sessionId: `owner-session-${name}`,
    email: `owner-${name}@example.test`,
    emailVerified: true,
    issuedAt: Math.floor(Date.now() / 1000),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
}

function registration(name: string) {
  return {
    idempotencyKey: `registration-any-device-${name}-0001`,
    administratorName: "Restaurant Owner",
    legalName: `Restaurant ${name} Limited`,
    tradingName: `Restaurant ${name}`,
    countryCode: "KE",
    currency: "KES",
    timezone: "Africa/Nairobi",
    locale: "en-KE",
    brandCode: "PRIMARY",
    branchCode: "MAIN",
    branchName: "Main Branch",
  };
}

async function ownerActor(
  provisioned: { tenantId: string; userId: string; branchId: string },
  name: string,
) {
  const role = await db
    .prepare("SELECT id FROM roles WHERE tenant_id=? AND code='ACCOUNT_OWNER'")
    .bind(provisioned.tenantId)
    .first<{ id: string }>();
  const stamp = new Date().toISOString();
  const sessionId = `owner-full-session-${name}`;
  await db
    .prepare(
      `INSERT INTO auth_sessions
      (tenant_id,id,user_id,device_id,issued_at,expires_at,last_seen_at,token_version,metadata_json)
     VALUES (?,?,?,NULL,?,?,?,?, '{}')`,
    )
    .bind(
      provisioned.tenantId,
      sessionId,
      provisioned.userId,
      stamp,
      new Date(Date.now() + 3_600_000).toISOString(),
      stamp,
      1,
    )
    .run();
  return {
    id: provisioned.userId,
    name: "Restaurant Owner",
    tenantId: provisioned.tenantId,
    roleIds: [role!.id],
    permissions: allPermissionCodes.filter((code) => code !== permissions.platformTenantsProvision),
    assignedBranchIds: [provisioned.branchId],
    assignedBranches: [{ id: provisioned.branchId, name: "Main Branch", isPrimary: true }],
    primaryBranchId: provisioned.branchId,
    branchScope: { type: "ALL" as const },
    branchId: provisioned.branchId,
    branch: "Main Branch",
    role: "Account Owner",
    sessionId,
    authLevel: "FULL" as const,
  } satisfies ServerActor;
}

function employeeInput(roleId: string, branchId: string) {
  return {
    idempotencyKey: `employee-create-any-device-${roleId}`,
    fullName: "Cashier One",
    employeeCode: "CASH-01",
    jobTitle: "Cashier",
    roleId,
    assignedBranchIds: [branchId],
    primaryBranchId: branchId,
    pin: "602947",
    pinConfirmation: "602947",
    effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
    temporaryPin: false,
  };
}
