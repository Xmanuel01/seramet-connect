import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerActor } from "@/lib/seramet-auth";
import {
  configureTransactionRecordIdNamespace,
  type TransactionState,
} from "@/lib/transaction-engine";
import { filterStateForActor } from "@/lib/transaction-read-filter";
import { payoutApproverLabel } from "@/payments/cash-controls";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { staffRolePresets } from "@/platform/staff-role-presets";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";

// Branch cash controls through the server commands the till and Payment Control send:
// a standard float, pay-outs that wait for a supervisor, and blind counts.

const tenantId = "cash-controls";
const branchId = "cash-branch";
let db: SqliteD1TestDatabase;
let repo: D1AuthoritativeTransactionRepository;
let command = 0;

const base = {
  tenantId,
  branchId,
  branch: branchId,
  roleIds: [] as string[],
  assignedBranchIds: [branchId],
  assignedBranches: [{ id: branchId, name: branchId }],
  branchScope: { type: "BRANCH" as const, branchId },
};
// The standard Cashier role, as a new business gets it.
const cashier: ServerActor = {
  ...base,
  id: "cash-cashier",
  name: "Amina Cashier",
  role: "Cashier",
  permissions: [...staffRolePresets["cashier"]!.permissions],
};
const supervisor: ServerActor = {
  ...base,
  id: "cash-supervisor",
  name: "Otieno Supervisor",
  role: "Supervisor",
  permissions: [...allPermissionCodes],
};

async function run(actor: ServerActor, action: string, payload: unknown) {
  command += 1;
  const result = await repo.commitMutation({
    actor,
    action,
    payload,
    idempotencyKey: `cash-${command}`,
    requestHash: `cash-hash-${command}`,
    correlationId: `cash-correlation-${command}`,
  });
  return result.state;
}

const openDrawer = (actor: ServerActor, floatMinor: number, reason?: string) =>
  run(actor, "openPaymentDrawer", {
    input: {
      tenantId,
      branchId,
      employeeId: actor.id,
      openingFloatMinor: floatMinor,
      currency: "KES",
      deviceId: "POS-1",
      actor: actor.name,
      ...(reason ? { openingFloatReason: reason } : {}),
    },
  });

const configure = (cashControls: Record<string, unknown>) =>
  run(supervisor, "configureDailyClosing", {
    branchId,
    mode: "SUPERVISOR_DAILY_CLOSE",
    materialVarianceMinor: 50_000,
    recipientUserIds: [],
    cashControls,
  });

const drawerOf = (state: TransactionState, actor = cashier) =>
  state.paymentOperations!.drawerSessions.find(
    (row) => row.employeeId === actor.id && row.status === "OPEN",
  )!;

beforeEach(async () => {
  db = createMigratedTestDatabase();
  command = 0;
  const stamp = new Date().toISOString();
  const exec = (sql: string, ...values: unknown[]) =>
    db
      .prepare(sql)
      .bind(...values)
      .run();
  await exec(
    "INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,'{}',?,?)",
    tenantId,
    tenantId,
    "Cash Grill",
    "Cash Grill",
    stamp,
    stamp,
  );
  await exec(
    "INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,payload_json) VALUES (?,?,?,?,'Africa/Nairobi',0,1,'{}')",
    tenantId,
    branchId,
    "CASH",
    "Cash Branch",
  );
  for (const user of [cashier, supervisor])
    await exec(
      "INSERT INTO users (tenant_id,id,name,active,payload_json,created_at,updated_at) VALUES (?,?,?,1,'{}',?,?)",
      tenantId,
      user.id,
      user.name,
      stamp,
      stamp,
    );
  // The cash accounts Setup Centre maps, which cash paid out is posted against.
  for (const [key, id, type] of [
    ["CASH", "drawer-cash", "CASH"],
    ["CUSTOMER_RECEIVABLE", "receivable", "ASSET"],
    ["SALES_REVENUE", "revenue", "INCOME"],
    ["TAX_PAYABLE", "vat", "LIABILITY"],
    ["PAYMENT_CLEARING", "clearing", "ASSET"],
  ] as const) {
    await exec(
      "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json) VALUES (?,?,?,?,?,'KES',1,'{}')",
      tenantId,
      id,
      id,
      id,
      type,
    );
    await exec(
      "INSERT INTO setup_account_mappings (tenant_id,id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at) VALUES (?,?,'TENANT',?,'REQUIRED',?,'CONFIGURED','APPROVED',?,?)",
      tenantId,
      key,
      key,
      id,
      supervisor.id,
      stamp,
    );
  }
  await hydrateSeededTenantsForTests(db, {});
  repo = new D1AuthoritativeTransactionRepository(db, { requireInvoiceLedger: true });
});

afterEach(() => {
  db?.close();
  setConfigurationRepositoryForTests();
});

describe("standard float", () => {
  it("opens with the standard float, and asks why when the count is different", async () => {
    await configure({ standardFloatMinor: 500_000 });
    await expect(openDrawer(cashier, 480_000)).rejects.toThrow(/float here is KES.*5,000.*Say why/);
    const state = await openDrawer(cashier, 480_000, "Short a 200 note from last night");
    expect(drawerOf(state)).toMatchObject({
      openingFloatMinor: 480_000,
      standardFloatMinor: 500_000,
      openingFloatReason: "Short a 200 note from last night",
    });
  });

  it("needs no reason when the count matches, or when no standard float is set", async () => {
    let state = await openDrawer(cashier, 123_400);
    expect(drawerOf(state).standardFloatMinor).toBeUndefined();
    await configure({ standardFloatMinor: 500_000 });
    state = await openDrawer(supervisor, 500_000);
    expect(drawerOf(state, supervisor)).toMatchObject({ standardFloatMinor: 500_000 });
    expect(drawerOf(state, supervisor).openingFloatReason).toBeUndefined();
  });

  it("keeps the cash settings when other closing settings are saved, and clears with null", async () => {
    await configure({ standardFloatMinor: 500_000, payoutApprovalLimitMinor: 100_000 });
    let state = await run(supervisor, "configureDailyClosing", {
      branchId,
      mode: "SUPERVISOR_DAILY_CLOSE",
      materialVarianceMinor: 20_000,
      recipientUserIds: [],
    });
    expect(state.paymentOperations!.closingPolicies![0]!.cashControls).toEqual({
      standardFloatMinor: 500_000,
      payoutApprovalLimitMinor: 100_000,
    });
    state = await configure({ standardFloatMinor: null, blindCount: false });
    expect(state.paymentOperations!.closingPolicies![0]!.cashControls).toEqual({
      payoutApprovalLimitMinor: 100_000,
      blindCount: false,
    });
    await expect(configure({ payoutApprovalLimitMinor: -1 })).rejects.toThrow(/negative/);
  });
});

describe("pay-outs a supervisor approves", () => {
  const payOut = (amountMinor: number, actor = cashier, type = "PAID_OUT") =>
    run(actor, "recordDrawerCashMovement", {
      drawerSessionId: drawerOf(stateNow!, cashier).id,
      type,
      amountMinor,
      reason: "Charcoal delivery",
    });
  let stateNow: TransactionState | undefined;

  beforeEach(async () => {
    stateNow = await openDrawer(cashier, 500_000);
  });

  it("holds every cashier pay-out for a supervisor when no limit is set; no cash moves", async () => {
    stateNow = await payOut(20_000);
    const [request] = stateNow.paymentOperations!.cashRequests!;
    expect(request).toMatchObject({
      status: "PENDING",
      type: "PAID_OUT",
      amountMinor: 20_000,
      requestedBy: cashier.name,
    });
    expect(drawerOf(stateNow).expectedCashMinor).toBe(500_000);
    // A second one from the same cashier waits for the first.
    await expect(payOut(5_000)).rejects.toThrow(/already have a pay-out waiting/);
    // The cashier cannot approve it.
    await expect(
      run(cashier, "decideDrawerPayout", { requestId: request!.id, decision: "APPROVE" }),
    ).rejects.toThrow();

    stateNow = await run(supervisor, "decideDrawerPayout", {
      requestId: request!.id,
      decision: "APPROVE",
    });
    const approved = stateNow.paymentOperations!.cashRequests!.find(
      (row) => row.id === request!.id,
    )!;
    expect(approved).toMatchObject({ status: "APPROVED", decidedBy: supervisor.name });
    const movement = stateNow.paymentOperations!.cashMovements.find(
      (row) => row.id === approved.cashMovementId,
    )!;
    expect(movement).toMatchObject({
      type: "PAID_OUT",
      amountMinor: 20_000,
      actor: cashier.name,
      approvedBy: supervisor.name,
    });
    expect(drawerOf(stateNow).expectedCashMinor).toBe(480_000);
    await expect(
      run(supervisor, "decideDrawerPayout", { requestId: request!.id, decision: "APPROVE" }),
    ).rejects.toThrow(/already been decided/);
  });

  it("names a hub's pay-out request in its installation namespace, so cloud replay matches", async () => {
    // A hub only sees its branch's requests; cloud replay sees the tenant's. A namespaced id
    // depends only on the installation's own requests, so both derive the same one.
    configureTransactionRecordIdNamespace("HUBA");
    try {
      stateNow = await payOut(20_000);
    } finally {
      configureTransactionRecordIdNamespace(undefined);
    }
    expect(stateNow.paymentOperations!.cashRequests![0]!.id).toBe("PAYOUT-HUBA-00001");
  });

  it("lets small pay-outs and safe drops through under the limit, and holds larger ones", async () => {
    await configure({ payoutApprovalLimitMinor: 50_000 });
    stateNow = await payOut(50_000);
    expect(drawerOf(stateNow).expectedCashMinor).toBe(450_000);
    stateNow = await payOut(300_000, cashier, "CASH_DROP");
    expect(drawerOf(stateNow).expectedCashMinor).toBe(150_000);
    stateNow = await payOut(50_001, cashier, "PETTY_CASH");
    expect(stateNow.paymentOperations!.cashRequests![0]).toMatchObject({
      status: "PENDING",
      type: "PETTY_CASH",
    });
    expect(drawerOf(stateNow).expectedCashMinor).toBe(150_000);
  });

  it("lets whichever role grants Approve till pay-outs approve, and no other", async () => {
    stateNow = await payOut(20_000);
    const [request] = stateNow.paymentOperations!.cashRequests!;
    // Closing the day is a different right: it does not approve pay-outs by itself.
    const closer: ServerActor = {
      ...base,
      id: "cash-closer",
      name: "Day closer",
      role: "Night manager",
      permissions: allPermissionCodes.filter((code) => code !== permissions.cashPayoutApprove),
    };
    await expect(
      run(closer, "decideDrawerPayout", { requestId: request!.id, decision: "APPROVE" }),
    ).rejects.toThrow();
    // A business-made role with the cashier's rights plus this one permission approves.
    const shiftLead: ServerActor = {
      ...base,
      id: "cash-shift-lead",
      name: "Wanjiru Shift lead",
      role: "Shift lead",
      permissions: [...staffRolePresets["cashier"]!.permissions, permissions.cashPayoutApprove],
    };
    stateNow = await run(shiftLead, "decideDrawerPayout", {
      requestId: request!.id,
      decision: "APPROVE",
    });
    expect(stateNow.paymentOperations!.cashRequests![0]).toMatchObject({
      status: "APPROVED",
      decidedBy: shiftLead.name,
    });
  });

  it("records a supervisor's own pay-out straight away", async () => {
    stateNow = await payOut(30_000, supervisor);
    expect(stateNow.paymentOperations!.cashRequests ?? []).toHaveLength(0);
    expect(drawerOf(stateNow).expectedCashMinor).toBe(470_000);
  });

  it("needs a reason to refuse, lets the cashier cancel, and moves no cash either way", async () => {
    stateNow = await payOut(20_000);
    const id = stateNow.paymentOperations!.cashRequests![0]!.id;
    await expect(
      run(supervisor, "decideDrawerPayout", { requestId: id, decision: "REJECT" }),
    ).rejects.toThrow(/Say why/);
    stateNow = await run(supervisor, "decideDrawerPayout", {
      requestId: id,
      decision: "REJECT",
      reason: "Supplier is paid by M-Pesa",
    });
    expect(stateNow.paymentOperations!.cashRequests![0]).toMatchObject({
      status: "REJECTED",
      decisionReason: "Supplier is paid by M-Pesa",
    });
    stateNow = await payOut(10_000);
    const second = stateNow.paymentOperations!.cashRequests!.find((row) => row.id !== id)!.id;
    stateNow = await run(cashier, "cancelDrawerPayout", { requestId: second });
    expect(stateNow.paymentOperations!.cashRequests!.find((row) => row.id === second)!.status).toBe(
      "CANCELLED",
    );
    expect(drawerOf(stateNow).expectedCashMinor).toBe(500_000);
  });

  it("will not close a drawer while a pay-out waits for a supervisor", async () => {
    stateNow = await payOut(20_000);
    const drawer = drawerOf(stateNow);
    await expect(
      run(supervisor, "closeBusinessDay", {
        businessDate: drawer.businessDate,
        drawerCounts: [{ drawerSessionId: drawer.id, countedByCurrency: { KES: 500_000 } }],
        confirmed: true,
      }),
    ).rejects.toThrow(/waiting for approval/);
  });
});

describe("blind count", () => {
  it("hides an open drawer's expected cash from the cashier but not from a supervisor", async () => {
    const state = await openDrawer(cashier, 500_000);
    const seenByCashier = drawerOf(filterStateForActor(state, cashier));
    expect(seenByCashier).toMatchObject({ expectedHidden: true, expectedCashMinor: 0 });
    expect(seenByCashier.currencyBalances["KES"]).toEqual({
      openingFloatMinor: 500_000,
      expectedCashMinor: 0,
    });
    expect(drawerOf(filterStateForActor(state, supervisor)).expectedCashMinor).toBe(500_000);
  });

  it("shows the expected cash when the branch switches blind count off", async () => {
    await configure({ blindCount: false });
    const state = await openDrawer(cashier, 500_000);
    const seen = drawerOf(filterStateForActor(state, cashier));
    expect(seen.expectedHidden).toBeUndefined();
    expect(seen.expectedCashMinor).toBe(500_000);
  });

  it("gives the standard cashier role cash adjust so safe drops can be recorded", () => {
    expect(cashier.permissions).toContain(permissions.cashAdjust);
    expect(cashier.permissions).not.toContain(permissions.reconciliationView);
  });
});

describe("who approves pay-outs is the business's choice", () => {
  const role = (name: string, granted: string[], active = true) => ({
    name,
    active,
    permissions: granted,
  });
  it("names the active roles that grant Approve till pay-outs", () => {
    expect(
      payoutApproverLabel([
        role("Cashier", [permissions.cashAdjust]),
        role("Shift lead", [permissions.cashPayoutApprove]),
        role("Manager", [permissions.cashPayoutApprove]),
        role("Old supervisor", [permissions.cashPayoutApprove], false),
      ]),
    ).toBe("Shift lead or Manager");
    expect(payoutApproverLabel([role("Owner", [permissions.cashPayoutApprove])])).toBe("Owner");
    expect(payoutApproverLabel([role("Cashier", [permissions.cashAdjust])])).toBe(
      "someone who can approve pay-outs",
    );
  });

  it("keeps pay-out approval for roles that had it before the permission existed", () => {
    const sql = readFileSync(
      resolve(process.cwd(), "migrations/0051_cash_payout_approve.sql"),
      "utf8",
    );
    // A day-closing role made before the permission existed, and a cashier role.
    db.sqlite.exec(
      `INSERT INTO roles (tenant_id,id,code,name,active) VALUES
         ('${tenantId}','role-closer','NIGHT_MANAGER','Night manager',1),
         ('${tenantId}','role-till','TILL','Till',1);
       INSERT INTO role_permissions (tenant_id,role_id,permission_code) VALUES
         ('${tenantId}','role-closer','reconciliation.approve'),
         ('${tenantId}','role-till','cash.adjust');`,
    );
    const before = db.sqlite
      .prepare(
        "SELECT COUNT(DISTINCT role_id) count FROM role_permissions WHERE permission_code='reconciliation.approve'",
      )
      .get()?.["count"];
    expect(Number(before)).toBeGreaterThan(0);
    // The backfill statements only; the version row is already recorded.
    for (const statement of sql
      .split(";")
      .filter((part) => /INSERT INTO (permissions|role_permissions)/.test(part)))
      db.sqlite.exec(statement);
    const missing = db.sqlite
      .prepare(
        `SELECT COUNT(*) count FROM role_permissions a WHERE a.permission_code='reconciliation.approve'
         AND NOT EXISTS (SELECT 1 FROM role_permissions b WHERE b.tenant_id=a.tenant_id
           AND b.role_id=a.role_id AND b.permission_code='cash.payout.approve')`,
      )
      .get()?.["count"];
    expect(Number(missing)).toBe(0);
    const granted = db.sqlite
      .prepare(
        "SELECT role_id FROM role_permissions WHERE tenant_id=? AND permission_code='cash.payout.approve'",
      )
      .all(tenantId)
      .map((row) => row["role_id"]);
    expect(granted).toEqual(["role-closer"]);
  });
});
