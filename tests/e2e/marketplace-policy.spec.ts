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
  const hours = await db
    .prepare(
      "SELECT operating_hours_json FROM branch_operating_profiles WHERE tenant_id=? AND branch_id=?",
    )
    .bind(tenantId, branchId)
    .first<{ operating_hours_json: string }>();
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
    const link = (
      connectionId: string,
      type: string,
      internalId: string,
      metadata: Record<string, unknown>,
    ) =>
      db
        .prepare(
          `INSERT INTO provider_mappings
          (tenant_id,id,branch_id,connection_id,provider_id,resource_type,internal_id,external_id,
           status,sync_status,metadata_json,created_at,updated_at)
          VALUES (?,?,?,?,'provider-delivery-uber-eats',?,?,?,'MAPPED','SYNCED',?,?,?)`,
        )
        .bind(
          tenantId,
          `${connectionId}:${type}:${internalId}`,
          branchId,
          connectionId,
          type,
          internalId,
          `app-${internalId}`,
          JSON.stringify({
            id: `${connectionId}:${type}:${internalId}`,
            tenantId,
            branchId,
            connectionId,
            providerId: "provider-delivery-uber-eats",
            resourceType: type,
            internalId,
            externalId: `app-${internalId}`,
            status: "MAPPED",
            syncStatus: "SYNCED",
            metadata,
            createdAt: stamp,
            updatedAt: stamp,
          }),
          stamp,
          stamp,
        )
        .run();
    await link(stores[0]!, "STORE", branchId, { confirmedStoreStatus: "OPEN" });
    // The app needs opening hours before it takes a menu.
    await db
      .prepare(
        `INSERT INTO branch_operating_profiles
        (tenant_id,branch_id,operating_hours_json,created_by,created_at,updated_by,updated_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(tenant_id,branch_id) DO UPDATE SET
        operating_hours_json=excluded.operating_hours_json`,
      )
      .bind(
        tenantId,
        branchId,
        JSON.stringify({ monday: { open: "08:00", close: "22:00" } }),
        userId,
        stamp,
        userId,
        stamp,
      )
      .run();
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
    const openStore = async (name: string) => {
      await page.goto("/marketplace");
      await page.getByRole("button", { name: "Stores", exact: true }).click();
      const list = page.getByRole("list", { name: "Stores" });
      await expect(list.getByRole("link")).toHaveCount(2);
      await list.getByRole("link", { name }).click();
      await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
    };
    const cooking = page.getByLabel("Cooking time (minutes)", { exact: true });
    const advanced = page.getByRole("button", { name: "Advanced" });
    const save = page.getByRole("button", { name: "Save", exact: true });
    await openStore(stores[0]!);
    await expect(cooking).toHaveValue("17");
    await expect(page.getByRole("button", { name: "Open", exact: true })).toHaveCount(0);
    for (const name of ["Pause", "Close"])
      await expect(page.getByRole("button", { name, exact: true })).toBeEnabled();
    await expect(save).toBeDisabled();
    await cooking.fill("0");
    await expect(save).toBeDisabled();
    await cooking.fill("22");
    await page.getByLabel("Unknown dish").selectOption("MANAGER_REVIEW");
    await advanced.click();
    await page.getByLabel("Uber order API").selectOption("EATS_POS");
    await save.click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
    await openStore(stores[1]!);
    await expect(cooking).toHaveValue("39");
    await advanced.click();
    await expect(page.getByLabel("Uber order API")).toHaveValue("DELIVERY");
    await openStore(stores[0]!);
    await expect(cooking).toHaveValue("22");
    await expect(page.getByLabel("Unknown dish")).toHaveValue("MANAGER_REVIEW");
    await advanced.click();
    await expect(page.getByLabel("Uber order API")).toHaveValue("EATS_POS");
    expect(writes).toEqual([api]);

    // The store's menu: nothing goes out before the button, and the button sends it all.
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    await page.route("**/api/seramet/integrations/marketplace/*", async (route) => {
      const request = route.request();
      if (request.method() === "GET") return route.fallback();
      const path = new URL(request.url()).pathname.split("/").pop()!;
      sent.push({ path, body: request.postDataJSON() });
      // The choice of dishes is ours and really saved; the app itself is never called.
      if (path === "store-menu")
        return route.continue({
          headers: { ...request.headers(), ...auth(userId, fixture.managerAccessToken) },
        });
      return route.fulfill({ json: { ok: true, queued: { record: { status: "PENDING" } } } });
    });
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    const sell = page.getByRole("switch", { name: "Sell Pilot meal" }).filter({ visible: true });
    await expect(sell).toHaveAttribute("aria-checked", "true");
    const send = page.getByRole("button", { name: /^Send \d+ changes? to Uber Eats$/ });
    await expect(send).toBeVisible();
    const label = await send.innerText();
    await sell.click();
    await expect(sell).toHaveAttribute("aria-checked", "false");
    // Looking at the orders doesn't lose what was changed.
    await page.getByRole("button", { name: "Orders", exact: true }).click();
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await expect(sell).toHaveAttribute("aria-checked", "false");
    await sell.click();
    await expect(sell).toHaveAttribute("aria-checked", "true");
    await expect(send).toHaveText(label);
    expect(sent).toEqual([]);
    await send.click();
    await expect(page.getByText("Sent. Uber Eats is updating.")).toBeVisible();
    expect(sent.map((call) => call.path)).toEqual(["menu-sync"]);
    expect(sent[0]!.body).toMatchObject({ connectionId: stores[0], allowDestructive: false });

    // Once the app has a dish, only what changes on it goes out.
    const menu = await page.request.get(
      `/api/seramet/integrations/marketplace/menu-preview?connectionId=${stores[0]}`,
      { headers: auth(userId, fixture.managerAccessToken) },
    );
    for (const item of (await menu.json()).menu.items) {
      await link(stores[0]!, "ITEM", item.internalId, {
        displayName: item.name,
        lastSyncedSnapshot: item,
        lastAvailabilitySync: { available: true },
      });
      if (item.name === "Pilot meal")
        await link(stores[1]!, "ITEM", item.internalId, { displayName: item.name });
    }
    sent.length = 0;
    await page.reload();
    await expect(sell).toHaveAttribute("aria-checked", "true");
    await expect(send).toHaveCount(0);
    const dish = page.getByRole("button", { name: /^Pilot meal/ }).filter({ visible: true });
    const openDish = async () => {
      await dish.click();
      await page.getByRole("switch", { name: "Sold out" }).click();
    };
    await openDish();
    await page.getByLabel("Back on").selectOption({ label: "Tomorrow" });
    await page.getByLabel(/^Price/).fill("1150.50");
    await save.click();
    await expect(send).toHaveText("Send 1 change to Uber Eats");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(send).toBeInViewport({ ratio: 1 });
    await expect(page.getByText(/1,150\.50 · sold out · not sent/)).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 720 });
    expect(sent).toEqual([]);
    await send.click();
    await expect.poll(() => sent.map((call) => call.path)).toEqual(["price", "availability"]);
    expect(sent[0]!.body).toMatchObject({ connectionId: stores[0], price: 1150.5 });
    expect(sent[1]!.body).toMatchObject({ connectionIds: [stores[0]], available: false });
    expect(Date.parse(String(sent[1]!.body["restoreAt"]))).toBeGreaterThan(Date.now());
    // This stand-in gives no outcome, so the change waits, and goes again with the same key.
    await expect(send).toHaveText("Send 1 change to Uber Eats");
    await send.click();
    await expect.poll(() => sent.length).toBe(3);
    expect(sent[2]!.body).toEqual(sent[1]!.body);

    // Taking a dish off the app asks first.
    await sell.click();
    page.once("dialog", (question) => {
      expect(question.message()).toBe("Take Pilot meal off Uber Eats?");
      void question.dismiss();
    });
    await send.click();
    await expect(send).toBeEnabled();
    expect(sent).toHaveLength(3);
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
    for (const id of stores) {
      await db
        .prepare("DELETE FROM provider_mappings WHERE tenant_id=? AND connection_id=?")
        .bind(tenantId, id)
        .run();
      await db
        .prepare("DELETE FROM provider_connections WHERE tenant_id=? AND id=?")
        .bind(tenantId, id)
        .run();
    }
    await db
      .prepare(
        "UPDATE branch_operating_profiles SET operating_hours_json=? WHERE tenant_id=? AND branch_id=?",
      )
      .bind(hours?.operating_hours_json ?? "{}", tenantId, branchId)
      .run();
    await invalidate();
    db.close();
  }
});
