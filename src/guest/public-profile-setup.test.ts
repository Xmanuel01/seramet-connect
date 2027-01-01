import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GuestExperienceService } from "@/guest/guest-service";
import { publicProfileSettingsSchema } from "@/guest/schemas";
import type { ServerActor } from "@/lib/seramet-auth";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import { createDemoFixtureDatabase } from "@/server/database/local-development-database";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import type { SqliteD1TestDatabase } from "@/server/database/sqlite-test-adapter";

const tenantId = "tenant-demo-mona";
const branchId = "branch-demo-westlands";
const secret = "public-profile-setup-test-capability-secret";

const settings = (overrides: Record<string, unknown> = {}) =>
  publicProfileSettingsSchema.parse({
    branchId,
    restaurantSlug: "mona-swahili-demo",
    branchSlug: "westlands",
    publicName: "Mona Swahili",
    address: "Kipro Centre, Sports Road",
    description: "",
    phone: "",
    email: "",
    status: "OPEN",
    serviceModes: ["QR_TABLE"],
    operatingHours: {},
    orderingEnabled: true,
    reservationsEnabled: false,
    publiclyEnabled: true,
    minimumOrderMinor: 0,
    ...overrides,
  });

describe("public guest page setup", () => {
  let db: SqliteD1TestDatabase;
  let service: GuestExperienceService;

  beforeEach(async () => {
    db = createDemoFixtureDatabase();
    // Live branches start without a guest page; only the demo seed inserts one.
    db.sqlite
      .prepare("DELETE FROM public_branch_profiles WHERE tenant_id=? AND branch_id=?")
      .run(tenantId, branchId);
    await hydrateSeededTenantsForTests(db, {});
    service = new GuestExperienceService(db, new D1AuthoritativeTransactionRepository(db), secret);
  });

  afterEach(() => db?.close());

  it("lets staff set up a missing guest page and then issue a working table QR", async () => {
    expect(await service.qrReadiness(manager(), branchId)).toEqual({
      publicProfile: "MISSING",
      qrChannelConfigured: true,
    });
    await expect(
      service.rotateQrToken(manager(), { branchId, tableId: "table-demo-w-01", mode: "MENU_ONLY" }),
    ).rejects.toMatchObject({ status: 404 });

    const before = await service.publicProfileSetup(manager(), branchId);
    expect(before.profile).toBeNull();
    expect(before.suggested).toEqual({
      restaurantSlug: "mona-swahili-demo",
      branchSlug: "westlands",
      publicName: "Mona Swahili",
    });

    const hidden = await service.savePublicProfile(manager(), settings({ publiclyEnabled: false }));
    expect(hidden.profile).toMatchObject({ publiclyEnabled: false, serviceModes: ["QR_TABLE"] });
    expect((await service.qrReadiness(manager(), branchId)).publicProfile).toBe("DISABLED");
    await expect(
      service.rotateQrToken(manager(), { branchId, tableId: "table-demo-w-01", mode: "MENU_ONLY" }),
    ).rejects.toMatchObject({ status: 404 });

    const shown = await service.savePublicProfile(manager(), settings());
    expect(shown.profile).toMatchObject({
      publiclyEnabled: true,
      description: null,
      phone: null,
      email: null,
    });
    expect(
      db.sqlite
        .prepare("SELECT COUNT(*) AS count FROM public_branch_profiles WHERE tenant_id=?")
        .get(tenantId),
    ).toEqual({ count: 2 });
    expect(
      db.sqlite
        .prepare(
          "SELECT action FROM audit_events WHERE tenant_id=? AND entity_type='PUBLIC_BRANCH_PROFILE' ORDER BY action",
        )
        .all(tenantId),
    ).toEqual([{ action: "PUBLIC_PROFILE_CREATED" }, { action: "PUBLIC_PROFILE_UPDATED" }]);

    const qr = await service.rotateQrToken(manager(), {
      branchId,
      tableId: "table-demo-w-01",
      mode: "MENU_ONLY",
    });
    expect(qr.guestPath).toContain("/guest/mona-swahili-demo/menu?branch=westlands");
    await expect(
      service.createSession({
        restaurantSlug: "mona-swahili-demo",
        branchSlug: "westlands",
        sessionType: "QR",
        qrToken: qr.token,
      }),
    ).resolves.toMatchObject({ token: expect.any(String) });
  });

  it("keeps a restaurant web name with one business and a branch web name with one branch", async () => {
    await expect(
      service.savePublicProfile(manager(), settings({ branchSlug: "ngong-road" })),
    ).rejects.toMatchObject({
      status: 409,
      message: "Another branch already uses that branch web name",
    });

    db.sqlite.exec("PRAGMA foreign_keys = OFF");
    db.sqlite
      .prepare(
        `INSERT INTO public_branch_profiles
         (tenant_id,id,branch_id,restaurant_slug,branch_slug,public_name,address,currency,
          updated_by,created_at,updated_at)
         VALUES ('tenant-other','public-other','branch-other','someone-else','main','Other',
          'Elsewhere','KES','test','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
      )
      .run();
    db.sqlite.exec("PRAGMA foreign_keys = ON");
    await expect(
      service.savePublicProfile(manager(), settings({ restaurantSlug: "someone-else" })),
    ).rejects.toMatchObject({
      status: 409,
      message: "Another business already uses that restaurant web name",
    });
    expect(
      db.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM public_branch_profiles WHERE tenant_id=? AND branch_id=?",
        )
        .get(tenantId, branchId),
    ).toEqual({ count: 0 });
  });

  it("needs the digital menu permission and branch access to read or change the page", async () => {
    const qrOnly = {
      ...manager(),
      permissions: [permissions.qrManage],
      branchScope: { type: "BRANCH" as const, branchId },
      assignedBranchIds: [branchId],
    };
    await expect(service.publicProfileSetup(qrOnly, branchId)).rejects.toMatchObject({
      status: 403,
    });
    await expect(service.savePublicProfile(qrOnly, settings())).rejects.toMatchObject({
      status: 403,
    });
    await expect(service.qrReadiness(qrOnly, branchId)).resolves.toMatchObject({
      publicProfile: "MISSING",
    });
    const otherBranch = {
      ...manager(),
      permissions: [permissions.digitalMenuManage],
      branchScope: { type: "BRANCH" as const, branchId: "branch-demo-ngong-road" },
      assignedBranchIds: ["branch-demo-ngong-road"],
    };
    await expect(service.savePublicProfile(otherBranch, settings())).rejects.toMatchObject({
      status: 403,
    });
  });

  it("rejects web names, hours and emails guests could not use", () => {
    expect(() => settings({ restaurantSlug: "Mona Swahili!" })).toThrow();
    expect(() => settings({ operatingHours: { monday: ["22:00", "08:00"] } })).toThrow();
    expect(() => settings({ operatingHours: { funday: ["08:00", "22:00"] } })).toThrow();
    expect(() => settings({ email: "not-an-email" })).toThrow();
    expect(settings({ restaurantSlug: "  Mona-Swahili " }).restaurantSlug).toBe("mona-swahili");
  });
});

function manager(): ServerActor {
  return {
    id: "manager-public-profile",
    name: "Configured Manager",
    tenantId,
    roleIds: ["role-demo-branch-manager"],
    permissions: [...allPermissionCodes, permissions.tenantScopeAllBranches],
    assignedBranchIds: [branchId, "branch-demo-ngong-road"],
    assignedBranches: [
      { id: branchId, name: "Westlands" },
      { id: "branch-demo-ngong-road", name: "Ngong Road" },
    ],
    branchScope: { type: "ALL" },
    branchId,
    role: "General Manager",
    branch: "Westlands",
  };
}
