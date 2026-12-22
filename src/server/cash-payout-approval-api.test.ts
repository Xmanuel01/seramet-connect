import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import type { ServerActor, SerametEnv } from "@/lib/seramet-auth";
import type { TransactionState } from "@/lib/transaction-engine";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import { PosIdentityService } from "@/server/pos-auth-service";
import { RestaurantRegistrationService } from "@/server/registration-service";
import { standardRoleId } from "@/server/standard-roles-service";

// A supervisor approves a cashier's pay-out at the cashier's till with their own code and PIN.
// The till's session stays the cashier's; the approval is recorded as the supervisor's.

let signedIn: ServerActor;
vi.mock("@/lib/seramet-auth", async (original) => ({
  ...(await original<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(async () => signedIn),
}));
import { handleSerametApiRequest } from "@/lib/seramet-api";

let db: SqliteD1TestDatabase;
let tenantId = "";
let branchId = "";
let cashier: ServerActor;
let requestId = "";
const env = () => ({ SERAMET_DB: db, SERAMET_ENVIRONMENT: "development" }) as SerametEnv;
const repo = () => new D1AuthoritativeTransactionRepository(db);

async function decide(approver: unknown, action = "decideDrawerPayout", extra = {}) {
  const response = await handleSerametApiRequest(
    new Request("http://localhost/api/seramet/transactions/mutate", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.7" },
      body: JSON.stringify({
        action,
        payload: { requestId, decision: "APPROVE", ...extra },
        idempotencyKey: crypto.randomUUID(),
        expectedRevision: await repo().revision(tenantId),
        approver,
      }),
    }),
    env(),
  );
  return {
    status: response!.status,
    body: (await response!.json()) as { state?: TransactionState; message?: string },
  };
}

const requestNow = async () =>
  (await repo().loadState(tenantId)).paymentOperations!.cashRequests!.find(
    (row) => row.id === requestId,
  )!;

describe.sequential("supervisor PIN approval at the till", () => {
  beforeEach(async () => {
    db = createMigratedTestDatabase();
    const provisioned = await new RestaurantRegistrationService(db).register(
      {
        provider: "supabase",
        subject: "owner-subject-payout",
        sessionId: "owner-session-payout",
        email: "owner-payout@example.test",
        emailVerified: true,
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      },
      {
        idempotencyKey: "registration-payout-0001",
        administratorName: "Restaurant Owner",
        legalName: "Payout Grill Limited",
        tradingName: "Payout Grill",
        countryCode: "KE",
        currency: "KES",
        timezone: "Africa/Nairobi",
        locale: "en-KE",
        brandCode: "PRIMARY",
        branchCode: "MAIN",
        branchName: "Main Branch",
      },
    );
    ({ tenantId, branchId } = provisioned);
    await db
      .prepare("UPDATE branches SET lifecycle_state='ACTIVE',is_bootstrap=0 WHERE tenant_id=?")
      .bind(tenantId)
      .run();
    const stamp = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO auth_sessions (tenant_id,id,user_id,device_id,issued_at,expires_at,last_seen_at,token_version,metadata_json)
         VALUES (?,?,?,NULL,?,?,?,1,'{}')`,
      )
      .bind(tenantId, "owner-full", provisioned.userId, stamp, "2999-01-01T00:00:00Z", stamp)
      .run();
    const owner: ServerActor = {
      id: provisioned.userId,
      name: "Restaurant Owner",
      tenantId,
      roleIds: [],
      permissions: allPermissionCodes.filter(
        (code) => code !== permissions.platformTenantsProvision,
      ),
      assignedBranchIds: [branchId],
      assignedBranches: [{ id: branchId, name: "Main Branch", isPrimary: true }],
      primaryBranchId: branchId,
      branchScope: { type: "ALL" },
      branchId,
      branch: "Main Branch",
      role: "Account Owner",
      sessionId: "owner-full",
      authLevel: "FULL",
    };
    const identity = new PosIdentityService(db);
    const employee = (code: string, name: string, role: string, pin: string) =>
      identity.createEmployee(owner, {
        idempotencyKey: `employee-${code}`,
        fullName: name,
        employeeCode: code,
        jobTitle: name,
        roleId: standardRoleId(role),
        assignedBranchIds: [branchId],
        primaryBranchId: branchId,
        pin,
        pinConfirmation: pin,
        effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
        temporaryPin: false,
      });
    await employee("SUP-01", "Wanjiru Supervisor", "SUPERVISOR", "731905");
    const cashierRow = await employee("CASH-01", "Brian Cashier", "CASHIER", "602947");
    // Setup Centre's cash account, which cash paid out is posted against.
    for (const [key, id, type] of [
      ["CASH", "drawer-cash", "CASH"],
      ["PAYMENT_CLEARING", "clearing", "ASSET"],
    ] as const) {
      await db
        .prepare(
          "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json) VALUES (?,?,?,?,?,'KES',1,'{}')",
        )
        .bind(tenantId, id, id, id, type)
        .run();
      await db
        .prepare(
          "INSERT INTO setup_account_mappings (tenant_id,id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at) VALUES (?,?,'TENANT',?,'REQUIRED',?,'CONFIGURED','APPROVED',?,?)",
        )
        .bind(tenantId, key, key, id, owner.id, stamp)
        .run();
    }
    await hydrateSeededTenantsForTests(db, {});
    const granted = await db
      .prepare("SELECT permission_code FROM role_permissions WHERE tenant_id=? AND role_id=?")
      .bind(tenantId, standardRoleId("CASHIER"))
      .all<{ permission_code: string }>();
    cashier = {
      ...owner,
      id: cashierRow.id,
      name: "Brian Cashier",
      roleIds: [standardRoleId("CASHIER")],
      permissions: (granted.results ?? []).map((row) => row.permission_code),
      branchScope: { type: "BRANCH", branchId },
      role: "Cashier",
      authLevel: "POS_PIN",
      salesTerminal: true,
    };
    signedIn = cashier;
    const commit = (action: string, payload: unknown) =>
      repo().commitMutation({
        actor: cashier,
        action,
        payload,
        idempotencyKey: crypto.randomUUID(),
        requestHash: crypto.randomUUID(),
        correlationId: crypto.randomUUID(),
      });
    let { state } = await commit("openPaymentDrawer", {
      input: {
        tenantId,
        branchId,
        employeeId: cashier.id,
        openingFloatMinor: 500_000,
        currency: "KES",
        actor: cashier.name,
      },
    });
    ({ state } = await commit("recordDrawerCashMovement", {
      drawerSessionId: state.paymentOperations!.drawerSessions[0]!.id,
      type: "PAID_OUT",
      amountMinor: 80_000,
      reason: "Gas cylinder refill",
    }));
    requestId = state.paymentOperations!.cashRequests![0]!.id;
  }, 60_000);

  afterEach(() => {
    db.close();
    setConfigurationRepositoryForTests();
  });

  it("approves with the supervisor's code and PIN, recorded as the supervisor's", async () => {
    const result = await decide({ identifier: "sup-01", pin: "731905" });
    expect(result.status).toBe(200);
    expect(await requestNow()).toMatchObject({
      status: "APPROVED",
      decidedBy: "Wanjiru Supervisor",
    });
    const state = await repo().loadState(tenantId);
    expect(
      state.paymentOperations!.cashMovements.find((row) => row.type === "PAID_OUT"),
    ).toMatchObject({
      type: "PAID_OUT",
      amountMinor: 80_000,
      actor: "Brian Cashier",
      approvedBy: "Wanjiru Supervisor",
    });
    // The answer is the cashier's view: the drawer's expected cash stays hidden.
    expect(result.body.state!.paymentOperations!.drawerSessions[0]).toMatchObject({
      expectedHidden: true,
    });
    // The PIN is not kept anywhere in the stored records.
    const stored = db.sqlite
      .prepare("SELECT payload_json FROM authoritative_records WHERE tenant_id=?")
      .all(tenantId) as { payload_json: string }[];
    expect(stored.some((row) => row.payload_json.includes("731905"))).toBe(false);
  }, 60_000);

  it("refuses a wrong PIN, and the pay-out keeps waiting", async () => {
    const result = await decide({ identifier: "SUP-01", pin: "111111" });
    expect(result.status).toBe(401);
    expect((await requestNow()).status).toBe("PENDING");
  }, 60_000);

  it("refuses the cashier's own code: a cashier cannot approve", async () => {
    const result = await decide({ identifier: "CASH-01", pin: "602947" });
    expect(result.status).toBe(403);
    expect((await requestNow()).status).toBe("PENDING");
  }, 60_000);

  it("accepts a supervisor PIN only to decide a pay-out", async () => {
    const result = await decide({ identifier: "SUP-01", pin: "731905" }, "cancelDrawerPayout");
    expect(result.status).toBe(400);
    expect((await requestNow()).status).toBe("PENDING");
  }, 60_000);
});
