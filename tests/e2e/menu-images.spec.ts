import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "./fixtures";
import { createLocalDevelopmentDatabase } from "../../src/server/database/local-development-database";

const fixture = JSON.parse(readFileSync(resolve(".seramet/e2e-fixture.json"), "utf8")) as {
  tenantId: string;
  userId: string;
  firstBranchId: string;
  managerAccessToken: string;
  phoneAccessToken: string;
  menuItemId: string;
};
if (process.env.SERAMET_TEST_BROWSER)
  test.use({ launchOptions: { executablePath: process.env.SERAMET_TEST_BROWSER } });

async function signIn(page: Page, token: () => string) {
  if (process.env.SERAMET_E2E_BASE_URL || !fixture.tenantId.startsWith("e2e-"))
    throw new Error("Disposable loopback fixture required");
  await page.context().route("**/api/seramet/**", (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        authorization: `Bearer ${token()}`,
        "x-seramet-tenant-id": fixture.tenantId,
        "x-seramet-branch-id": fixture.firstBranchId,
      },
    }),
  );
  await page.goto("/login");
  await page.evaluate((f) => {
    sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
    localStorage.setItem("seramet.session.tenant-id", f.tenantId);
    localStorage.setItem("seramet.session.user-id", f.userId);
    localStorage.setItem(
      "seramet.session.branch-scope.v2",
      JSON.stringify({ type: "BRANCH", branchId: f.firstBranchId }),
    );
  }, fixture);
}

test("POS photos load without credit links or an info button", async ({ page }) => {
  await signIn(page, () => fixture.managerAccessToken);
  await page.route("**/api/seramet/menu/catalog?*", async (route) => {
    const response = await route.fetch({
      headers: {
        ...route.request().headers(),
        authorization: `Bearer ${fixture.managerAccessToken}`,
        "x-seramet-tenant-id": fixture.tenantId,
        "x-seramet-branch-id": fixture.firstBranchId,
      },
    });
    expect(response.ok()).toBe(true);
    const catalog = await response.json();
    Object.assign(catalog.items[0], {
      name: "Pilot meal",
      image_url: "/guest-cover.webp",
      image_credit: {
        representative: true,
        provider: "openverse",
        photographer: "Test photographer",
        sourceUrl: "https://example.test/photo",
        license: "CC BY 4.0",
        licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
      },
    });
    await route.fulfill({ response, json: catalog });
  });
  await page.goto("/pos");
  const product = page.getByRole("button", { name: "Add Pilot meal to order", exact: true });
  await expect(product).toBeVisible();
  await expect(product.locator("a")).toHaveCount(0);
  await expect(product.getByText("Representative photo.")).toHaveCount(0);
  await expect(product.getByRole("button")).toHaveCount(2);
  await expect(
    product.getByRole("button", { name: "Remove Pilot meal", exact: true }),
  ).toBeDisabled();
  await expect(product.getByRole("button", { name: "Add Pilot meal", exact: true })).toBeEnabled();
  await expect(product.locator("img")).toBeVisible();
  await expect
    .poll(() => product.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
  await page.screenshot({ path: ".seramet/pos-photo-credits.png" });
});

test("bulk progress excludes failures and retries only the failed searches", async ({ page }) => {
  await signIn(page, () => fixture.managerAccessToken);
  const items = Array.from({ length: 336 }, (_, index) => ({
    id: String(index),
    name: "Item " + index,
    category: "Meals",
    branches: [],
    imageUrl: null,
  }));
  const retried: string[] = [];
  let reads = 0;
  const reset = new Date(Date.now() + 3600000).toISOString();
  await page.route("**/api/seramet/menu-images?*", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON();
      expect(body.retryFailed).toBe(true);
      retried.push(...body.ids);
      return route.fulfill({ status: 202, json: { ids: body.ids } });
    }
    reads++;
    const searches = items.map(({ id }, index) => ({
      id,
      item_id: id,
      query: "Meals",
      candidates: [],
      status: index < 10 ? "REVIEW" : retried.includes(id) ? "QUEUED" : "FAILED",
      error:
        index < 10
          ? null
          : retried.includes(id)
            ? "Photo provider unavailable (429)"
            : "Daily photo search limit reached",
      retry_at: retried.includes(id) ? reset : null,
    }));
    return route.fulfill({
      json: {
        items,
        searches,
        enabled: true,
        providers: { openverse: true, commons: true },
        storageBytes: 0,
        bulkLimit: 200,
      },
    });
  });
  await page.goto("/menu-images");
  await expect(page.getByText("Completed: 10/336")).toBeVisible();
  const initial = reads;
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  await refresh.click();
  await expect(refresh).toBeEnabled();
  expect(reads).toBe(initial + 1);
  await expect(page.getByRole("progressbar")).toHaveAttribute("value", "10");
  await expect(page.getByRole("button", { name: "Generate Images (326)" })).toBeEnabled();
  await page.getByRole("button", { name: "Retry failed" }).click();
  await expect(page.getByText("Waiting: 326")).toBeVisible();
  expect(retried).toEqual(items.slice(10).map((item) => item.id));
  await expect(page.getByText(/Next automatic retry/)).toBeVisible();
  await expect(page.getByText("Waiting for provider", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/Photo provider unavailable \(429\)/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry failed" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Generate Images (0)" })).toBeDisabled();
});

test("manager retrieves real keyless photographs, approves them and sees them on the POS", async ({
  page,
}) => {
  test.skip(
    process.env.SERAMET_LIVE_PHOTO_CHECK !== "true",
    "Opt-in free provider integration check",
  );
  test.setTimeout(180_000);
  if (process.env.SERAMET_E2E_BASE_URL || !fixture.tenantId.startsWith("e2e-"))
    throw new Error("Disposable loopback fixture required");
  const db = createLocalDevelopmentDatabase();
  try {
    // Local E2E object binding is in-memory, so previous runs' catalogue objects
    // are not present in this server. Only discard disposable fixture catalogue rows.
    await db.prepare("DELETE FROM menu_image_library WHERE owner_tenant_id LIKE 'e2e-%'").run();
    await db
      .prepare(
        "UPDATE menu_catalog_items SET name='Ugali',payload_json='{}' WHERE tenant_id=? AND id=?",
      )
      .bind(fixture.tenantId, fixture.menuItemId)
      .run();
    // Two catalog records exercise independent approvals and same-source storage reuse.
    await db
      .prepare(
        "INSERT INTO menu_catalog_items(tenant_id,id,code,name,category_code,selling_price_minor,currency,payload_json,created_at,updated_at) SELECT tenant_id,?,'PHOTO-SIDE',name,'SIDES',selling_price_minor,currency,'{}',created_at,updated_at FROM menu_catalog_items WHERE tenant_id=? AND id=?",
      )
      .bind(`${fixture.menuItemId}-photo-side`, fixture.tenantId, fixture.menuItemId)
      .run();
    await db
      .prepare(
        "INSERT INTO menu_item_branch_settings(tenant_id,branch_id,menu_item_id,available,channel_availability_json,updated_at) VALUES(?,?,?,1,'{}',?)",
      )
      .bind(
        fixture.tenantId,
        fixture.firstBranchId,
        `${fixture.menuItemId}-photo-side`,
        new Date().toISOString(),
      )
      .run();
  } finally {
    db.close();
  }
  let accessToken = fixture.phoneAccessToken;
  await signIn(page, () => accessToken);
  await page.goto("/menu-images");
  await expect(page.getByRole("heading", { name: "Image Manager", exact: true })).toBeVisible();
  if (process.env.SERAMET_PLATFORM_ADMINS) {
    await page.getByText("Platform photo-provider usage", { exact: true }).click();
    await expect(page.getByLabel("AI generation", { exact: true })).toBeDisabled();
    await expect(page.getByLabel("Unsplash", { exact: true })).toBeDisabled();
    for (const priority of ["2", "1"]) {
      await page.getByLabel("Openverse priority", { exact: true }).selectOption(priority);
      const saved = page.waitForResponse(
        (response) =>
          response.url().includes("/api/seramet/menu-images") &&
          response.request().method() === "POST",
      );
      await page.getByRole("button", { name: "Save provider settings", exact: true }).click();
      const result = await saved;
      expect(result.ok(), await result.text()).toBe(true);
      await expect(page.getByLabel("Openverse priority", { exact: true })).toHaveValue(priority);
    }
    await page.getByText("Platform photo-provider usage", { exact: true }).click();
  }
  await expect(page.getByRole("button", { name: /Generate Images/ })).toBeEnabled();
  await expect(page.getByText("Openverse does not endorse or certify Seramet.")).toBeVisible();
  await page.getByRole("button", { name: /Generate Images/ }).click();
  await expect(page.getByText("Photo to approve", { exact: true })).toHaveCount(2, {
    timeout: 90_000,
  });
  const providerCheck = await page.evaluate(async () => {
    const response = await fetch("/api/seramet/menu-images");
    return response.json();
  });
  expect(providerCheck.providers.openverse).toBe(true);
  expect(providerCheck.providers.commons).toBe(true);
  expect(providerCheck.providers.pexels).toBe(false);
  await page.getByRole("button", { name: "Search photo for Ugali", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Photo search query").fill("Ugali");
  await dialog.getByLabel("Photo provider").selectOption("openverse");
  await dialog.getByRole("button", { name: "Search again", exact: true }).click();
  await expect
    .poll(
      async () => {
        const result = await page.evaluate(async () =>
          (await fetch("/api/seramet/menu-images")).json(),
        );
        return result.searches.some(
          (s: { query: string; status: string; candidates: { provider: string }[] }) =>
            s.query === "Ugali" &&
            s.status === "REVIEW" &&
            s.candidates.some((c) => c.provider === "openverse"),
        );
      },
      { timeout: 90_000 },
    )
    .toBe(true);
  const candidate = dialog.getByRole("button", { name: /^Choose / }).first();
  await expect(candidate).toBeVisible();
  await candidate.click();
  const approval = page.waitForResponse(
    (response) =>
      response.url().includes("/api/seramet/menu-images") && response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Approve and apply" }).click();
  const approved = await approval;
  expect(approved.ok(), await approved.text()).toBe(true);
  await expect(dialog.getByRole("link", { name: "Openverse", exact: true }).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("article").getByText("Photo approved", { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  const remaining = page
    .locator("article")
    .filter({ has: page.getByText("Photo to approve", { exact: true }) });
  await remaining.getByRole("checkbox").check();
  const bulkResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/api/seramet/menu-images") && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Approve selected photos" }).click();
  const bulkApproved = await bulkResponse;
  expect(bulkApproved.ok(), await bulkApproved.text()).toBe(true);
  await expect(page.locator("article").getByText("Photo approved", { exact: true })).toHaveCount(2);
  const photo = page.locator('article img[alt="Ugali"]').first();
  await expect(photo).toBeVisible();
  await expect
    .poll(() => photo.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
  for (const viewport of [
    { width: 1440, height: 1000 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await page.screenshot({ path: `.seramet/menu-images-${viewport.width}.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  accessToken = fixture.managerAccessToken;
  await page.goto("/pos");
  const products = page.getByRole("button", { name: "Add Ugali to order", exact: true });
  await expect(products).toHaveCount(2);
  const product = products.first();
  await expect(product).toBeVisible();
  await expect(products.getByRole("link")).toHaveCount(0);
  await expect(products.getByText("Representative photo.")).toHaveCount(0);
  await expect
    .poll(() => product.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
  await page.screenshot({ path: ".seramet/menu-images-pos.png", fullPage: true });
  await expect(products.getByRole("button", { name: /Photo credits/i })).toHaveCount(0);
});
