import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import type { ServerActor, SerametEnv } from "@/lib/seramet-auth";
import type { TransactionState } from "@/lib/transaction-engine";
import {
  HOLDS_HEADER,
  holdsHeader,
  stateFromAnswer,
  type HeldState,
  type TransactionStateChanges,
} from "@/lib/transaction-state-changes";
import { setConfigurationRepositoryForTests } from "@/platform/repositories/configuration-repository";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { RestaurantRegistrationService } from "@/server/registration-service";

// Tills send the revision of the copy they hold and get back only what changed since. Whatever
// they are sent, they must end up with what a full load gives.

let signedIn: ServerActor;
vi.mock("@/lib/seramet-auth", async (original) => ({
  ...(await original<typeof import("@/lib/seramet-auth")>()),
  authenticateSerametRequest: vi.fn(async () => signedIn),
}));
import { handleSerametApiRequest } from "@/lib/seramet-api";

let db: SqliteD1TestDatabase;
let tenantId = "";
let branchId = "";
let owner: ServerActor;

type Answer = {
  ok: boolean;
  state?: TransactionState;
  changes?: TransactionStateChanges;
  revision?: number;
  view?: string;
  unchanged?: boolean;
  current?: Answer;
};

/** A till: keeps its copy the way the app does. */
class Till {
  held: HeldState | null = null;
  constructor(private readonly actor: () => ServerActor = () => owner) {}

  private async send(path: string, init: RequestInit = {}) {
    signedIn = this.actor();
    const held = this.held;
    const response = await handleSerametApiRequest(
      new Request(`http://localhost/api/seramet/${path}`, {
        ...init,
        headers: {
          "content-type": "application/json",
          "x-seramet-branch-id": branchId,
          [HOLDS_HEADER]: holdsHeader(held),
        },
      }),
      { SERAMET_DB: db, SERAMET_ENVIRONMENT: "development" } as SerametEnv,
    );
    const body = (await response!.json()) as Answer;
    const answer = body.current ?? body;
    const state = stateFromAnswer(answer, held);
    if (state && answer.view) this.held = { state, revision: answer.revision!, view: answer.view };
    return { status: response!.status, body };
  }

  refresh = () => this.send(`transactions?branchId=${branchId}`);

  order = (customer: string, expectedRevision = this.held!.revision) =>
    this.send("transactions/mutate", {
      method: "POST",
      body: JSON.stringify({
        action: "holdOrder",
        payload: { draft: { tenantId, branchId, branch: branchId, ...draft(customer) } },
        idempotencyKey: `command:${crypto.randomUUID()}`,
        expectedRevision,
      }),
    });
}

const draft = (customer: string) => ({
  customer,
  channel: "Takeaway",
  cashier: "Restaurant Owner",
  waiter: "Restaurant Owner",
  lines: [],
});

const inOrder = (state: TransactionState) => ({
  orders: [...state.orders].sort((a, b) => a.id.localeCompare(b.id)),
  audit: [...state.auditEvents].sort((a, b) => a.id.localeCompare(b.id)),
});

async function expectSameAsFullLoad(till: Till, actor?: () => ServerActor) {
  const fresh = new Till(actor);
  const { body } = await fresh.refresh();
  expect(body.state).toBeDefined();
  expect(till.held!.revision).toBe(body.revision);
  expect(inOrder(till.held!.state)).toEqual(inOrder(body.state!));
}

describe.sequential("sending a till only what changed", () => {
  beforeEach(async () => {
    db = createMigratedTestDatabase();
    const now = Math.floor(Date.now() / 1000);
    const provisioned = await new RestaurantRegistrationService(db).register(
      {
        provider: "supabase",
        subject: "owner-subject-changes",
        sessionId: "owner-session-changes",
        email: "owner-changes@example.test",
        emailVerified: true,
        issuedAt: now,
        expiresAt: now + 3600,
      },
      {
        idempotencyKey: "registration-changes-0001",
        administratorName: "Restaurant Owner",
        legalName: "Changes Grill Limited",
        tradingName: "Changes Grill",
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
    owner = {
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
      branchScope: { type: "BRANCH", branchId },
      branchId,
      branch: "Main Branch",
      role: "Account Owner",
      authLevel: "FULL",
    };
    await hydrateSeededTenantsForTests(db, {});
  });
  afterEach(() => {
    setConfigurationRepositoryForTests();
    db.close();
  });

  it("gives the first load whole, then only the new records", async () => {
    const till = new Till();
    expect((await till.refresh()).body.state).toBeDefined();
    const first = await till.order("First");
    expect(first.status).toBe(200);
    expect(first.body.state).toBeUndefined();
    expect(first.body.changes!.records["state:orders"]).toHaveLength(1);
    const second = await till.order("Second");
    expect(second.body.changes!.records["state:orders"]).toHaveLength(1);
    expect(till.held!.state.orders).toHaveLength(2);
    await expectSameAsFullLoad(till);
  });

  it("brings another till up to date with everything it missed", async () => {
    const [till, watching] = [new Till(), new Till()];
    await till.refresh();
    await watching.refresh();
    for (const name of ["A", "B", "C"]) await till.order(name);
    const { body } = await watching.refresh();
    expect(body.state).toBeUndefined();
    expect(body.changes!.records["state:orders"]).toHaveLength(3);
    await expectSameAsFullLoad(watching);
  });

  it("answers a refused, outdated command with what changed", async () => {
    const [till, late] = [new Till(), new Till()];
    await till.refresh();
    await late.refresh();
    await till.order("A");
    const refused = await late.order("B");
    expect(refused.status).toBe(409);
    expect(refused.body.current!.changes).toBeDefined();
    await expectSameAsFullLoad(late);
    expect((await late.order("B")).status).toBe(200);
    await expectSameAsFullLoad(late);
  });

  it("sends a full copy when a commit in between did not record its changes", async () => {
    const [till, watching] = [new Till(), new Till()];
    await till.refresh();
    await watching.refresh();
    await till.order("A");
    await till.order("B");
    await db
      .prepare(
        "UPDATE mutation_commits SET response_json='{}' WHERE tenant_id=? AND new_revision=(SELECT MAX(new_revision) FROM mutation_commits WHERE tenant_id=?)",
      )
      .bind(tenantId, tenantId)
      .run();
    expect((await watching.refresh()).body.state).toBeDefined();
    await expectSameAsFullLoad(watching);
  });

  it("sends a full copy when the person's access has changed", async () => {
    let actor = owner;
    const [till, watching] = [new Till(), new Till(() => actor)];
    await till.refresh();
    await watching.refresh();
    await till.order("A");
    actor = {
      ...owner,
      permissions: owner.permissions.filter((code) => code !== permissions.payrollManage),
    };
    expect((await watching.refresh()).body.state).toBeDefined();
    await expectSameAsFullLoad(watching, () => actor);
  });

  it("answers app versions that hold nothing exactly as before", async () => {
    signedIn = owner;
    const response = await handleSerametApiRequest(
      new Request(`http://localhost/api/seramet/transactions?branchId=${branchId}`),
      { SERAMET_DB: db, SERAMET_ENVIRONMENT: "development" } as SerametEnv,
    );
    expect(Object.keys((await response!.json()) as object).sort()).toEqual([
      "ok",
      "revision",
      "state",
    ]);
  });
});
