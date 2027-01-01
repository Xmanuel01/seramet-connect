import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";
import { createLocalDevelopmentDatabase } from "../../src/server/database/local-development-database";

test("store defaults persist per store without a marketplace operation", async ({
  page,
  baseURL,
}) => {
  expect(new URL(baseURL!).hostname).toBe("127.0.0.1");
  const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8")) as {
    tenantId: string;
    userId: string;
    firstBranchId: string;
    managerAccessToken: string;
    restrictedAccessToken: string;
    restrictedUserId: string;
  };
  const { tenantId, userId, firstBranchId: branchId } = fixture;
  expect(tenantId).toMatch(/^e2e-/);
  const db = createLocalDevelopmentDatabase();
  const invalidate = () =>
    db
      .prepare(
        `INSERT INTO configuration_revisions(scope,revision,updated_at)
    VALUES (?,1,?) ON CONFLICT(scope) DO UPDATE SET revision=revision+1,updated_at=excluded.updated_at`,
      )
      .bind("tenant:" + tenantId, new Date().toISOString())
      .run();
  const stamp = new Date().toISOString();
  const stores = ["fixture-market-a", "fixture-market-b"];
  const api = "/api/seramet/integrations/marketplace/policy";
  const auth = (id: string, token: string) => ({
    authorization: "Bearer " + token,
    "x-seramet-tenant-id": tenantId,
    "x-seramet-user-id": id,
    "x-seramet-branch-id": branchId,
  });
  try {
    for (const [i, id] of stores.entries()) {
      await db
        .prepare(
          `INSERT INTO provider_connections
        (tenant_id,id,branch_id,provider_id,environment,status,payload_json,created_at,updated_at)
        VALUES (?,?,?,'provider-delivery-uber-eats','SANDBOX','CONFIGURED',?,?,?)`,
        )
        .bind(
          tenantId,
          id,
          branchId,
          JSON.stringify({ displayName: id, configuration: { defaultPrepMinutes: i ? 39 : 17 } }),
          stamp,
          stamp,
        )
        .run();
    }
    await invalidate();
    const writes: string[] = [];
    await page.route("**/api/seramet/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== new URL(baseURL!).origin) return route.abort();
      if (url.pathname.startsWith("/api/seramet/integrations/") && request.method() !== "GET") {
        writes.push(url.pathname);
        if (url.pathname !== api) return route.abort();
      }
      await route.continue({
        headers: { ...request.headers(), ...auth(userId, fixture.managerAccessToken) },
      });
    });
    await page.goto("/login");
    await page.evaluate(
      ({ tenantId, userId, branchId }) => {
        sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
        localStorage.setItem("seramet.session.tenant-id", tenantId);
        localStorage.setItem("seramet.session.user-id", userId);
        localStorage.setItem(
          "seramet.session.branch-scope.v2",
          JSON.stringify({ type: "BRANCH", branchId }),
        );
      },
      { tenantId, userId, branchId },
    );
    await page.goto("/marketplace");
    const openStores = () => page.getByRole("button", { name: "Stores", exact: true }).click();
    await openStores();
    const manage = page.getByRole("button", { name: "Manage store", exact: true });
    await expect(manage).toHaveCount(2);
    const prep = page.getByLabel("Preparation minutes", { exact: true });
    const save = page.getByRole("button", { name: "Save defaults" });
    await manage.first().click();
    await expect(prep).toHaveValue("17");
    for (const name of ["Open", "Pause", "Close"])
      await expect(page.getByRole("button", { name, exact: true })).toBeEnabled();
    await prep.fill("0");
    await page.getByLabel("Reason for change").fill("Change kitchen timing");
    await expect(save).toBeDisabled();
    await prep.fill("22");
    await page.getByLabel("Unmapped items or modifiers").selectOption("MANAGER_REVIEW");
    await page.getByLabel("Uber order API").selectOption("EATS_POS");
    await save.click();
    await expect(page.getByText("Store defaults saved. No marketplace update sent.")).toBeVisible();
    await manage.last().click();
    await expect(prep).toHaveValue("39");
    await expect(page.getByLabel("Uber order API")).toHaveValue("DELIVERY");
    await page.reload();
    await openStores();
    await manage.first().click();
    await expect(prep).toHaveValue("22");
    await expect(page.getByLabel("Unmapped items or modifiers")).toHaveValue("MANAGER_REVIEW");
    await expect(page.getByLabel("Uber order API")).toHaveValue("EATS_POS");
    expect(writes).toEqual([api]);
    const restricted = auth(fixture.restrictedUserId, fixture.restrictedAccessToken);
    expect(
      (
        await page.request.get(api + "?connectionId=" + stores[0], { headers: restricted })
      ).status(),
    ).toBe(403);
    expect(
      (
        await page.request.post(api, { headers: restricted, data: { connectionId: stores[0] } })
      ).status(),
    ).toBe(403);
  } finally {
    for (const id of stores)
      await db
        .prepare("DELETE FROM provider_connections WHERE tenant_id=? AND id=?")
        .bind(tenantId, id)
        .run();
    await invalidate();
    db.close();
  }
});
