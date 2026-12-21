import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authenticateSerametRequest, type SerametEnv, type ServerActor } from "@/lib/seramet-auth";
import { permissions } from "@/platform/permissions";
import {
  deploymentStages,
  evaluateStageChange,
  rolloutRulesWithinStages,
  type DeploymentEvidence,
} from "@/hybrid/progressive-deployment";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { handleHybridDeploymentApi } from "./hybrid-deployment-api";
import { handleHybridRolloutApi } from "./hybrid-rollout-api";

vi.mock("@/lib/seramet-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(),
}));

const tenantId = "tenant-a";
const branchId = "branch-a";
const otherBranch = "branch-b";
const admin: ServerActor = {
  id: "platform-admin",
  name: "Platform admin",
  tenantId,
  branchId,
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
const approval = { approvedBy: "Restaurant owner", statement: "Approved pilot at this branch" };

const clean: DeploymentEvidence = {
  environment: "production",
  activeInstallation: true,
  reconciledDays: 7,
  balancedDays: 7,
  openConflicts: 0,
  pendingPaymentReferences: 0,
  activatedBranches: 1,
};

describe("deployment stage gates", () => {
  it("advances one stage at a time and always allows going back", () => {
    expect(
      evaluateStageChange({ from: "SHADOW", to: "RECONCILIATION", evidence: clean }).blockers[0],
    ).toMatch(/one at a time/);
    for (const stage of deploymentStages)
      expect(evaluateStageChange({ from: stage, to: "DEVELOPMENT", evidence: clean }).allowed).toBe(
        true,
      );
  });

  it("needs the owner's named approval before a hub may hold sales", () => {
    const refused = evaluateStageChange({ from: "SHADOW", to: "PILOT", evidence: clean });
    expect(refused.allowed).toBe(false);
    expect(refused.blockers.join()).toMatch(/owner/);
    expect(
      evaluateStageChange({ from: "SHADOW", to: "PILOT", evidence: clean, ownerApproval: approval })
        .allowed,
    ).toBe(true);
  });

  it("blocks activation on an unbalanced day, an open conflict or an unverified payment", () => {
    const gate = evaluateStageChange({
      from: "RECONCILIATION",
      to: "MONITORED_ACTIVATION",
      ownerApproval: approval,
      evidence: {
        ...clean,
        balancedDays: 6,
        openConflicts: 2,
        pendingPaymentReferences: 1,
      },
    });
    expect(gate.allowed).toBe(false);
    expect(gate.blockers).toHaveLength(4);
  });

  it("keeps authority-bearing capabilities within each branch's stage", () => {
    const problems = rolloutRulesWithinStages(
      [
        { capability: "cloud-sync", enabled: true },
        { capability: "cloud-ingest", branchId, enabled: true },
        { capability: "offline-sales", enabled: true },
      ],
      {
        protocolVersion: 1,
        revision: 1,
        branches: [
          {
            branchId,
            stage: "PILOT",
            changedAt: "2026-12-20T00:00:00Z",
            changedBy: "x",
            reason: "pilot",
          },
        ],
      },
      [branchId, otherBranch],
    );
    // Branch A is at PILOT; a restaurant-wide offline-sales rule reaches branch B too.
    expect(problems).toEqual([expect.stringMatching(/offline-sales for branch branch-b/)]);
  });
});

describe("deployment API on the migrated schema", () => {
  let db: SqliteD1TestDatabase;
  let env: SerametEnv;
  const call = (method: string, body?: unknown, handler = handleHybridDeploymentApi) =>
    handler(
      new Request(
        `https://seramet.test/api/seramet/platform/hybrid/${
          handler === handleHybridDeploymentApi ? "deployment" : "rollout"
        }?tenantId=${tenantId}`,
        { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      ),
      env,
    );
  const move = async (toStage: string, expectedRevision: number, extra = {}) => {
    const response = (await call("PUT", {
      expectedRevision,
      branchId,
      toStage,
      reason: `Move to ${toStage} for the test`,
      ...extra,
    }))!;
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  beforeEach(async () => {
    db = createMigratedTestDatabase();
    await db
      .prepare(
        "INSERT INTO tenants(id,slug,legal_name,trading_name,default_currency,timezone,locale,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .bind(
        tenantId,
        tenantId,
        "T",
        "T",
        "KES",
        "Africa/Nairobi",
        "en-KE",
        "2026-01-01",
        "2026-01-01",
      )
      .run();
    for (const branch of [branchId, otherBranch])
      await db
        .prepare("INSERT INTO branches(tenant_id,id,code,name,timezone) VALUES (?,?,?,?,?)")
        .bind(tenantId, branch, branch, branch, "Africa/Nairobi")
        .run();
    env = {
      SERAMET_DB: db,
      SERAMET_ENVIRONMENT: "production",
      SERAMET_PLATFORM_ADMINS: `${tenantId}:${admin.id}`,
    };
    vi.mocked(authenticateSerametRequest).mockResolvedValue(admin);
  });
  afterEach(() => {
    db.close();
    vi.resetAllMocks();
  });

  it("starts every branch at DEVELOPMENT and refuses non-administrators", async () => {
    const listed = await (await call("GET"))!.json();
    expect(listed).toMatchObject({ ok: true, revision: 0 });
    expect(listed.branches.map((row: { stage: string }) => row.stage)).toEqual([
      "DEVELOPMENT",
      "DEVELOPMENT",
    ]);
    vi.mocked(authenticateSerametRequest).mockResolvedValueOnce({ ...admin, id: "someone" });
    await expect(call("GET")).rejects.toMatchObject({ status: 403 });
  });

  it("refuses to skip staging gates on production and records every change with evidence", async () => {
    // Production branches cannot claim isolated testing; and SHADOW needs an enrolled hub.
    expect((await move("ISOLATED_TESTING", 0)).status).toBe(409);
    await db
      .prepare(
        "INSERT INTO feature_flags (tenant_id,key,enabled,configuration_json,updated_by,updated_at) VALUES (?,?,1,?,?,?)",
      )
      .bind(
        tenantId,
        "hybrid.deployment.v1",
        JSON.stringify({
          protocolVersion: 1,
          revision: 1,
          branches: [
            {
              branchId,
              stage: "ISOLATED_TESTING",
              changedAt: "2026-12-19T00:00:00Z",
              changedBy: "staging",
              reason: "Certified on staging",
            },
          ],
        }),
        "staging",
        "2026-12-19T00:00:00Z",
      )
      .run();
    const shadow = await move("SHADOW", 1);
    expect(shadow.status).toBe(409);
    expect(JSON.stringify(shadow.body)).toMatch(/no enrolled installation/);
    // Going back always works, and is audited.
    expect((await move("DEVELOPMENT", 1)).status).toBe(200);
    const audits = await db
      .prepare(
        "SELECT COUNT(*) AS n FROM audit_events WHERE action='HYBRID_DEPLOYMENT_STAGE_CHANGED'",
      )
      .first("n");
    expect(audits).toBe(1);
    // A stale revision is refused (compare-and-set).
    await expect(move("DEVELOPMENT", 1)).rejects.toMatchObject({ status: 409 });
  });

  it("refuses an authority-bearing rollout rule for a branch below PILOT", async () => {
    await expect(
      call(
        "PUT",
        {
          expectedRevision: 0,
          enabled: true,
          reason: "Try to turn on offline sales",
          rules: [{ capability: "offline-sales", branchId, enabled: true }],
        },
        handleHybridRolloutApi,
      ),
    ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/PILOT/) });
  });
});
