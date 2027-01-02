import { test, expect, type BrowserContext, type Page } from "./fixtures";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fixture } from "./pos-stability-helpers";
import { linkStockAccounts } from "./stock-accounts";

test.beforeAll(() => {
  if (
    process.env.CI !== "true" ||
    process.env.SERAMET_E2E !== "true" ||
    process.env.SERAMET_E2E_BASE_URL ||
    !/^e2e-[a-f0-9-]+$/.test(fixture.tenantId)
  )
    throw new Error("Disposable loopback category acceptance only");
});
const headers = {
  authorization: `Bearer ${fixture.managerAccessToken}`,
  "x-seramet-tenant-id": fixture.tenantId,
  "x-seramet-branch-id": fixture.firstBranchId,
};
test("inventory spreadsheet is scanned, reviewed, published once and visible after reload", async ({
  context,
  page,
}) => {
  await signIn(context, page);
  const post = async (path: string, body: unknown) => {
    const response = await context.request.post(`/api/seramet/${path}`, { headers, data: body });
    expect(response.ok(), `${path}: ${response.status()}`).toBe(true);
    return response.json();
  };
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  const { warehouse } = await post("inventory/warehouses", {
    branchId: fixture.firstBranchId,
    code: `IMP-${suffix}`,
    name: `Import store ${suffix}`,
    locationType: "MAIN",
  });
  const { category } = await post("inventory/categories", {
    code: `IMP-${suffix}`,
    name: `Import food ${suffix}`,
  });
  const code = `IMP-${suffix}-RICE`;
  await page.goto("/inventory-items?view=items");
  await page.getByRole("button", { name: "Import items", exact: true }).click();
  let dialog = page.getByRole("dialog", { name: "Import inventory items" });
  await expect(dialog.getByLabel("Inventory spreadsheet")).toBeEnabled();
  await dialog.getByLabel("Inventory spreadsheet").setInputFiles({
    name: `inventory-${suffix}.csv`,
    mimeType: "text/csv",
    buffer: Buffer.from(
      `code,name,categoryCode,baseUnit,dimension,warehouseId\n${code},Imported rice ${suffix},IMP-${suffix},KG,MASS,${warehouse.id}\n`,
    ),
  });
  await expect(dialog.getByText(code, { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect
    .poll(() =>
      dialog.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return {
          left: box.left,
          right: box.right,
          viewport: innerWidth,
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
          withinViewport: box.left >= 0 && box.right <= innerWidth,
          contentFits: element.scrollWidth <= element.clientWidth,
        };
      }),
    )
    .toMatchObject({ withinViewport: true, contentFits: true });
  await mkdir(".seramet/category-acceptance", { recursive: true });
  await page.screenshot({
    path: ".seramet/category-acceptance/inventory-import-phone.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(dialog.getByRole("button", { name: "Approve immutable plan" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Approve immutable plan" }).click();
  await page.reload();
  await page.getByRole("button", { name: "Import items", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Import inventory items" });
  await dialog.getByRole("button", { name: "Confirm and publish inventory" }).click();
  await expect(
    dialog.getByText("Published and verified. Existing stock balances were not changed."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.reload();
  await page.getByRole("searchbox", { name: "Search items" }).fill(code);
  await expect(
    page.locator("main").getByRole("button", { name: `Imported rice ${suffix}`, exact: true }),
  ).toBeVisible();
  const after = await context.request.get(
    `/api/seramet/inventory/items?branchId=${fixture.firstBranchId}&limit=500`,
    { headers },
  );
  expect(after.ok()).toBe(true);
  const body = await after.json();
  expect(body.items.filter((row: { code: string }) => row.code === code)).toHaveLength(1);
  expect(category).toBeTruthy();
});

test("attendance survives corrupt history, incomplete responses and a transient backend failure", async ({
  context,
  page,
}) => {
  await signIn(context, page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/seramet/attendance/records?**", (route) =>
    route.fulfill({
      json: {
        records: [
          {
            id: "corrupt-history-fixture",
            employeeId: fixture.userId,
            employeeName: "Historical record",
            branchId: fixture.firstBranchId,
            version: 1,
            businessDate: "2026-10-19",
            clockInAt: "invalid timestamp",
            clockOutAt: null,
            workedMinutes: null,
            earlyDepartureMinutes: null,
            minutesLate: null,
            clockInSource: "SUPERVISOR",
            clockOutSource: null,
          },
        ],
        hasMore: false,
      },
    }),
  );
  await page.goto("/attendance");
  // History opens on request since the Workforce tidy-up.
  await page.getByRole("button", { name: "My timecards", exact: true }).click();
  await expect(page.getByText("Invalid recorded time", { exact: true })).toBeVisible();
  await expect(page.getByText("This page didn't load", { exact: true })).toBeHidden();
  await page.route("**/api/seramet/attendance?**", (route) =>
    route.fulfill({ status: 503, json: { message: "Temporary attendance outage" } }),
  );
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("Temporary attendance outage", { exact: true })).toBeVisible();
  await page.route("**/api/seramet/attendance?**", (route) =>
    route.fulfill({ json: { ok: true, branchId: fixture.firstBranchId, employees: null } }),
  );
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(
    page.getByText("Attendance response is incomplete. Refresh or contact your supervisor.", {
      exact: true,
    }),
  ).toBeVisible();
  await page.unroute("**/api/seramet/attendance?**");
  await page.unroute("**/api/seramet/attendance/records?**");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("This page didn't load", { exact: true })).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test("campaign page gives an actionable configuration error without exposing secrets or crashing", async ({
  context,
  page,
}) => {
  await signIn(context, page);
  await page.goto("/campaigns");
  await page.getByRole("button", { name: "Connect email", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("protected server configuration");
  await expect(page.getByText("This page didn't load", { exact: true })).toBeHidden();
  expect(await page.locator("main").innerText()).not.toMatch(
    /api-key:|xkeysib-|disposable-provider-key/,
  );
});
async function signIn(context: BrowserContext, page: Page) {
  await context.route("**/api/seramet/**", (route) =>
    route.continue({ headers: { ...route.request().headers(), ...headers } }),
  );
  await page.goto("/login?account=1");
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

test("Sales through Finance routes load without page exceptions or API 5xx", async ({
  context,
  page,
}) => {
  test.setTimeout(600_000);
  await signIn(context, page);
  const nav = readFileSync("src/components/app/nav.ts", "utf8").split('group: "Finance"')[0]!;
  const paths = [...new Set([...nav.matchAll(/to: "([^"]+)"/g)].map((match) => match[1]!))];
  await scanPages(page, paths, "routes");
});

test("remaining Finance, Management, Intelligence, Marketing and System pages load without crashes", async ({
  context,
  page,
}) => {
  test.setTimeout(600_000);
  await signIn(context, page);
  const nav = readFileSync("src/components/app/nav.ts", "utf8").split('group: "Finance"')[1]!;
  const paths = [...new Set([...nav.matchAll(/to: "([^"]+)"/g)].map((match) => match[1]!))];
  expect(paths.length).toBeGreaterThan(0);
  await scanPages(page, paths, "remaining-routes");
});

async function scanPages(page: Page, paths: string[], report: string) {
  const results: { path: string; errors: string[]; failures: string[]; crash: boolean }[] = [];
  for (const path of paths) {
    const errors: string[] = [],
      failures: string[] = [];
    const pending = new Set<import("@playwright/test").Request>();
    const onError = (error: Error) => errors.push(error.message.slice(0, 160));
    const onRequest = (request: import("@playwright/test").Request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/api/seramet/") && !/events|realtime|health/.test(url.pathname))
        pending.add(request);
    };
    const onFinished = (request: import("@playwright/test").Request) => pending.delete(request);
    const onResponse = (response: import("@playwright/test").Response) => {
      if (response.status() >= 500 && new URL(response.url()).pathname.startsWith("/api/seramet/"))
        failures.push(`${response.status()} ${new URL(response.url()).pathname}`);
    };
    page.on("pageerror", onError);
    page.on("request", onRequest);
    page.on("requestfinished", onFinished);
    page.on("requestfailed", onFinished);
    page.on("response", onResponse);
    let crash = false;
    try {
      await page.goto(path);
      await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeVisible();
      await expect(page.locator("main")).toBeVisible();
      await expect.poll(() => pending.size).toBe(0);
      crash = await page.getByText("This page didn't load", { exact: true }).isVisible();
    } catch (cause) {
      errors.push(cause instanceof Error ? cause.message.slice(0, 180) : "Route did not load");
    } finally {
      results.push({ path, errors, failures, crash });
      page.off("pageerror", onError);
      page.off("request", onRequest);
      page.off("requestfinished", onFinished);
      page.off("requestfailed", onFinished);
      page.off("response", onResponse);
    }
  }
  await mkdir(".seramet/category-acceptance", { recursive: true });
  await writeFile(
    `.seramet/category-acceptance/${report}.json`,
    JSON.stringify({ localUncommittedCandidate: true, results }, null, 2),
  );
  expect(results.filter((row) => row.crash || row.errors.length || row.failures.length)).toEqual(
    [],
  );
}

test("table setup feeds QR selection; generated QR opens a real guest session and revocation is enforced", async ({
  context,
  page,
  browser,
}) => {
  await signIn(context, page);
  await page.goto("/tables");
  await page.getByRole("button", { name: "Add table", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add a restaurant table" });
  await dialog.getByLabel("Table number").fill("QR-ACCEPTANCE");
  await dialog.getByLabel("Seats", { exact: true }).fill("4");
  await dialog.getByRole("button", { name: "Create table", exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.goto("/qr-management");
  await page.getByRole("button", { name: "QR-ACCEPTANCE", exact: true }).click();
  await page.getByRole("combobox", { name: "Guests can", exact: true }).selectOption("MENU_ONLY");
  const response = page.waitForResponse(
    (result) =>
      result.url().endsWith("/guest-admin/qr/rotate") && result.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Make code", exact: true }).click();
  const issuedResponse = await response;
  expect(issuedResponse.status()).toBe(201);
  const { qr } = await issuedResponse.json();
  const image = page.getByRole("img", { name: "Table QR-ACCEPTANCE QR code", exact: true });
  await expect(image).toBeVisible();
  expect(
    await image.evaluate(
      (element: HTMLImageElement) => element.complete && element.naturalWidth > 0,
    ),
  ).toBe(true);
  const guest = await browser.newContext();
  try {
    const url = new URL(qr.guestPath, "http://127.0.0.1:4173");
    const sessionPath = `/api/seramet/guest/restaurants/${fixture.tenantId}/branch-a/sessions`;
    const opened = await guest.request.post(sessionPath, {
      data: { sessionType: "QR", qrToken: url.searchParams.get("qr") },
    });
    const body = await opened.json();
    expect(opened.status(), body.message ?? "QR guest session").toBe(201);
    expect(body.session.qrMode).toBe("MENU_ONLY");
    page.once("dialog", (question) => void question.accept());
    await page.getByRole("button", { name: "Turn off", exact: true }).click();
    await expect(page.getByText("Code turned off.")).toBeVisible();
    await expect(image).toHaveCount(0);
    expect(
      (
        await guest.request.post(sessionPath, {
          data: { sessionType: "QR", qrToken: url.searchParams.get("qr") },
        })
      ).status(),
    ).toBe(403);
  } finally {
    await guest.close();
  }
  const denied = await context.request.get(
    `/api/seramet/guest-admin/qr/tables?branchId=${fixture.firstBranchId}`,
    {
      headers: {
        ...headers,
        authorization: `Bearer ${fixture.restrictedAccessToken}`,
        "x-seramet-branch-id": fixture.secondBranchId,
      },
    },
  );
  expect(denied.status()).toBe(403);
});

test("categories, stores and items are added, changed and moved on their short lists", async ({
  context,
  page,
}) => {
  test.setTimeout(240_000);
  await signIn(context, page);
  const suffix = randomUUID().slice(0, 6).toUpperCase();
  const dialog = page.getByRole("dialog");
  const press = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const save = () => dialog.getByRole("button", { name: "Save", exact: true }).click();
  const chosen = (one: string) => page.getByRole("complementary", { name: `Selected ${one}` });

  await page.goto("/warehouses");
  await press("New store");
  await dialog.getByLabel("Name").fill(`Acceptance store ${suffix}`);
  await save();
  await expect(page.getByText(`Acceptance store ${suffix} saved.`)).toBeVisible();

  await page.goto("/categories");
  for (const name of [`Dry goods ${suffix}`, `Meat ${suffix}`]) {
    await press("New category");
    await dialog.getByLabel("Name").fill(name);
    await save();
    await expect(page.getByText(`${name} saved.`)).toBeVisible();
  }
  // The same name again is refused inside the pop-up.
  await press("New category");
  await dialog.getByLabel("Name").fill(`Meat ${suffix}`);
  await save();
  await expect(dialog.getByRole("alert")).toContainText("You already have a category called");
  await page.keyboard.press("Escape");
  await press(`Dry goods ${suffix}`);
  await chosen("category").getByRole("button", { name: "Edit", exact: true }).click();
  await dialog.getByLabel("Name").fill(`Dry store ${suffix}`);
  await dialog.getByLabel("Description (optional)").fill("Rice, flour and beans");
  await save();
  await expect(chosen("category")).toContainText("Rice, flour and beans");

  await page.goto("/inventory-items");
  await press("New item");
  await dialog.getByLabel("Name").fill(`Beans ${suffix}`);
  const pick = async (label: string, text: string | RegExp) => {
    const select = dialog.getByRole("combobox", { name: label, exact: true });
    const value = await select
      .locator("option")
      .filter({ hasText: text })
      .first()
      .getAttribute("value");
    await select.selectOption(value!);
  };
  await pick("Counted in", /\(kg\)/);
  await pick("Store", `Acceptance store ${suffix}`);
  await pick("Category", `Meat ${suffix}`);
  await save();
  await expect(page.getByText(`Beans ${suffix} saved.`)).toBeVisible();

  // Move the item to the right category from its own page, on a phone.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("searchbox", { name: "Search items" }).fill(suffix);
  await page.getByRole("button", { name: new RegExp(`^Beans ${suffix}`) }).click();
  await expect(page).toHaveURL(/\/items\//);
  await press("Change category");
  await pick(`Category of Beans ${suffix}`, `Dry store ${suffix}`);
  await save();
  await expect(page.getByText("Category changed.")).toBeVisible();
  await expect(page.locator("main")).toContainText(`Dry store ${suffix}`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  // Another branch doesn't have this item, so nothing of it stays on screen.
  await page.route("**/api/seramet/inventory/items/*", (route) =>
    route.fulfill({ status: 404, json: { ok: false } }),
  );
  await page.goto(page.url());
  await expect(page.getByText("This item isn't in this branch.")).toBeVisible();
  await page.unroute("**/api/seramet/inventory/items/*");

  // A category with items stays; an empty one can go.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/categories");
  await press(`Dry store ${suffix}`);
  await chosen("category").getByRole("button", { name: "Close category" }).click();
  await dialog.getByRole("button", { name: "Close category" }).click();
  await expect(dialog.getByRole("alert")).toContainText("still has items");
  await page.keyboard.press("Escape");
  await press(`Meat ${suffix}`);
  await chosen("category").getByRole("button", { name: "Close category" }).click();
  await dialog.getByRole("button", { name: "Close category" }).click();
  await expect(page.getByText(`Meat ${suffix} closed.`)).toBeVisible();
  await expect(page.getByRole("button", { name: `Meat ${suffix}`, exact: true })).toHaveCount(0);

  const { items } = await (
    await context.request.get(
      `/api/seramet/inventory/items?branchId=${fixture.firstBranchId}&limit=200`,
      { headers },
    )
  ).json();
  expect(items.find((row: { name: string }) => row.name === `Beans ${suffix}`)).toMatchObject({
    category_name: `Dry store ${suffix}`,
  });
});

test("stock is corrected, wasted, levelled, moved and counted on the short Inventory pages", async ({
  context,
  page,
}) => {
  test.setTimeout(300_000);
  await signIn(context, page);
  const suffix = randomUUID().slice(0, 6).toUpperCase();
  const api = async (path: string, data?: unknown) => {
    const response = await context.request.fetch(`/api/seramet/${path}`, {
      headers,
      method: data ? "POST" : "GET",
      ...(data ? { data } : {}),
    });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  const store = async (name: string) =>
    (
      await api("inventory/warehouses", {
        branchId: fixture.firstBranchId,
        name: `${name} ${suffix}`,
        code: `${name}-${suffix}`.toUpperCase(),
        locationType: "MAIN",
      })
    ).warehouse as { id: string };
  linkStockAccounts();
  const main = await store("Main");
  const bar = await store("Bar");
  const { units } = await api("inventory/units");
  await api("inventory/items", {
    name: `Sugar ${suffix}`,
    code: `SUGAR-${suffix}`,
    baseUnitId: units.find((row: { symbol: string }) => row.symbol === "kg").id,
    defaultWarehouseId: main.id,
    trackInventory: true,
  });
  const held = async () => {
    const { detail } = await api(
      `inventory/stock-detail?branchId=${fixture.firstBranchId}&warehouseId=${main.id}`,
    );
    return detail.rows[0].quantity_minor / 1_000_000;
  };
  const dialog = page.getByRole("dialog");
  const press = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const send = () => dialog.getByRole("button", { name: "Send for approval", exact: true }).click();
  const chosen = (one: string) => page.getByRole("complementary", { name: `Selected ${one}` });
  const row = (name: string) => page.getByRole("row").filter({ hasText: name });

  // Correct stock opens the form with the item already chosen. Nothing moves before approval.
  await page.goto(`/items/SUGAR-${suffix}`);
  await page.getByRole("link", { name: "Correct stock" }).click();
  await expect(dialog.getByLabel("Item").locator("option:checked")).toContainText(
    `Sugar ${suffix}`,
  );
  await dialog.getByRole("button", { name: "Add stock" }).click();
  await dialog.getByLabel(/^By how much/).fill("20");
  await dialog.getByLabel(/^Cost of one/).fill("150");
  await dialog.getByRole("button", { name: "Counted again" }).click();
  await send();
  await expect(page.getByText(/^Sent for approval/).first()).toBeVisible();
  expect(await held()).toBe(0);
  await row(`Sugar ${suffix}`).click();
  await chosen("correction").getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.getByText("Approved. Stock is updated.").first()).toBeVisible();
  expect(await held()).toBe(20);

  await press("Wastage");
  await press("Record wastage");
  await dialog.getByLabel("Item").selectOption({ label: `Sugar ${suffix} · 20 kg in stock` });
  await dialog.getByLabel(/^How much/).fill("2");
  await dialog.getByRole("button", { name: "Spoiled" }).click();
  await dialog.getByLabel("Note (optional)").fill("Left out overnight");
  await send();
  await row(`Sugar ${suffix}`).click();
  await expect(chosen("wastage")).toContainText("Left out overnight");
  await expect(chosen("wastage")).toContainText("300");
  await chosen("wastage").getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.getByText("Approved. Stock is updated.").first()).toBeVisible();
  expect(await held()).toBe(18);

  await page.goto("/inventory-items?view=reorder");
  await page.getByRole("searchbox", { name: "Search order levels" }).fill(suffix);
  await row(`Sugar ${suffix}`).click();
  await chosen("item").getByRole("button", { name: "Change level" }).click();
  await dialog.getByLabel(/^Order at/).fill("25");
  await dialog.getByLabel(/^Fill to/).fill("10");
  await expect(dialog.getByRole("alert")).toContainText("at least Order at");
  await dialog.getByLabel(/^Fill to/).fill("40");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Level saved.").first()).toBeVisible();
  await expect(row(`Sugar ${suffix}`)).toContainText("22 kg");
  await page.goto("/inventory");
  const change = page.getByRole("link").filter({ hasText: `Sugar ${suffix}` });
  await expect(change).toContainText("Buy 22 kg");
  await press("Latest changes");
  await expect(change.filter({ hasText: "Wasted" })).toContainText("-2 kg");

  await page.goto(`/items/SUGAR-${suffix}`);
  await page.getByRole("link", { name: "Move stock" }).click();
  await dialog.getByRole("combobox", { name: "From", exact: true }).selectOption(main.id);
  await dialog.getByRole("combobox", { name: "To", exact: true }).selectOption(bar.id);
  await dialog.getByLabel("Amount 1").fill("3");
  await expect(dialog.getByRole("button", { name: "Ask for transfer" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // Counting on a phone: going back keeps what was typed.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/stock-count");
  await press("Start count");
  await dialog.getByLabel("Store").selectOption(main.id);
  await dialog.getByRole("button", { name: "Start", exact: true }).click();
  const box = page.getByLabel(`Sugar ${suffix}, counted`);
  await box.fill("17");
  await press("All counts");
  await expect(page.getByText("Count saved. You can finish it later.")).toBeVisible();
  const count = page.getByRole("button", { name: new RegExp(`^Main ${suffix}`) });
  await count.click();
  await expect(box).toHaveValue("17");
  await press("Send for approval");
  await expect(page.getByText("Sent for approval.")).toBeVisible();
  expect(await held()).toBe(18);
  await count.click();
  const sheet = page.getByRole("dialog", { name: `Main ${suffix}` });
  await expect(sheet.getByRole("list", { name: "Differences" })).toContainText(
    "17 kg, expected 18",
  );
  await sheet.getByRole("button", { name: "Approve", exact: true }).click();
  const why = page.getByRole("dialog", { name: "Why do they differ?" });
  await why.getByRole("button", { name: "Counted again, it is right" }).click();
  await why.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(sheet.getByText("Approved. Stock is updated.")).toBeVisible();
  expect(await held()).toBe(17);
  for (const path of [
    "/inventory",
    "/inventory-items",
    "/inventory-items?view=reorder",
    "/categories",
    "/warehouses",
    "/stock-losses",
    "/store-issues",
    "/transfers",
  ]) {
    await page.goto(path);
    await expect(page.locator("main dl").first()).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `${path} fits a phone`,
    ).toBe(true);
  }
});

test("requisition export downloads authorized server rows and requested quantities", async ({
  context,
  page,
}) => {
  await signIn(context, page);
  const post = async (path: string, data: unknown) => {
    const response = await context.request.post(`/api/seramet/${path}`, { headers, data });
    const body = await response.json();
    expect(response.ok(), body.message ?? path).toBe(true);
    return body;
  };
  const { warehouse } = await post("inventory/warehouses", {
    branchId: fixture.firstBranchId,
    name: "Export store",
    code: `EXP-${randomUUID().slice(0, 8)}`,
    locationType: "MAIN",
  });
  const { units } = await (
    await context.request.get("/api/seramet/inventory/units", { headers })
  ).json();
  const kg = units.find((row: { symbol: string }) => row.symbol === "kg");
  expect(kg).toBeTruthy();
  const { item } = await post("inventory/items", {
    name: "Rice",
    code: `EXP-RICE-${randomUUID().slice(0, 8)}`,
    baseUnitId: kg.id,
    defaultWarehouseId: warehouse.id,
    trackInventory: true,
  });
  expect(item).toBeTruthy();
  const { requisition } = await post("procurement/requisitions", {
    branchId: fixture.firstBranchId,
    warehouseId: warehouse.id,
    sourceType: "MANUAL_REQUEST",
    lines: [{ inventoryItemId: item.id, requestedQuantityMicro: 2500000, unitId: kg.id }],
  });
  const { overview } = await (
    await context.request.get(
      `/api/seramet/procurement/overview?branchId=${fixture.firstBranchId}&limit=100`,
      { headers },
    )
  ).json();
  const expected = overview.requisitions.find((row: { id: string }) => row.id === requisition.id);
  expect(expected).toBeTruthy();
  await page.goto("/requisitions");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export requests", exact: true }).click();
  const file = await download;
  expect(file.suggestedFilename()).toContain("seramet-requisitions-");
  const csv = readFileSync((await file.path())!, "utf8");
  expect(csv).toContain(expected.requisition_number);
  expect(csv).toContain('"Rice","2.5","kg"');
});

test("cookbook scales portions and a rice anchor without changing the stored recipe", async ({
  context,
  page,
}) => {
  await signIn(context, page);
  const path = `/api/seramet/cookbook/library?branchId=${fixture.firstBranchId}`;
  const before = await (await context.request.get(path, { headers })).json();
  await page.goto("/cookbook");
  await page.getByRole("link", { name: /Acceptance Rice/ }).click();
  const ingredients = page.getByRole("region", { name: "Ingredients" });
  const line = (text: string) => ingredients.getByRole("listitem").filter({ hasText: text });
  await ingredients.getByLabel(/How many/).fill("50");
  await expect(line("Rice")).toContainText("4 kg");
  await ingredients.getByRole("button", { name: "Start from an ingredient" }).click();
  await ingredients.getByRole("combobox").selectOption({ label: "Rice" });
  await ingredients.getByLabel(/How much do you have/).fill("3");
  await expect(ingredients.getByText("Makes 37.5", { exact: false })).toBeVisible();
  await expect(line("Rice")).toContainText("3 kg");
  // What prints is what is on the screen, for the amount chosen.
  await page.emulateMedia({ media: "print" });
  const sheet = page.locator("[data-print-card]");
  await expect(sheet).toContainText("37.5");
  await expect(sheet).toContainText("3 kg Rice");
  await expect(page.locator("main")).toBeHidden();
  await page.emulateMedia({ media: "screen" });
  await page.getByRole("link", { name: "All recipes" }).click();
  await page.getByRole("link", { name: /Acceptance Breakfast/ }).click();
  await ingredients.getByLabel(/How many/).fill("2");
  await expect(line("Bread")).toContainText("4 slice");
  const after = await (await context.request.get(path, { headers })).json();
  expect(after.library.recipes).toEqual(before.library.recipes);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await mkdir(".seramet/category-acceptance", { recursive: true });
  await page.screenshot({
    path: ".seramet/category-acceptance/cookbook-phone.png",
    fullPage: true,
  });
});

test("prep and production are made from start to finish on their short lists", async ({
  context,
  page,
}) => {
  test.setTimeout(150_000);
  await signIn(context, page);
  const list = (name: string) => page.getByRole("table", { name });
  const dialog = page.getByRole("dialog");
  const press = (name: string) => page.getByRole("button", { name, exact: true }).click();

  await page.goto("/prep");
  await press("New prep");
  await dialog.getByLabel("What").selectOption({ label: "Acceptance Rice" });
  await dialog.getByLabel(/How much/).fill("25");
  await dialog.getByLabel("Why?").fill("Browser test");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  const prep = list("Prep").getByRole("row").filter({ hasText: "Acceptance Rice" });
  await expect(prep).toContainText("To do");
  await prep.click();
  // Approving and starting are one press for somebody who may do both.
  await press("Start");
  await dialog.getByRole("button", { name: "Start", exact: true }).click();
  await expect(prep).toContainText("Being made");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.goto("/production");
  await press("New run");
  const recipe = dialog.getByLabel("Recipe");
  const breakfast = recipe.locator("option").filter({ hasText: "Acceptance Breakfast" });
  await recipe.selectOption((await breakfast.getAttribute("value"))!);
  // Over a thousand, which used to leave the amount empty when finishing.
  await dialog.getByLabel("Amount to make").fill("1500");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  const run = list("Production runs").getByRole("row").filter({ hasText: "1,500" });
  await expect(run).toContainText("Planned");
  await run.click();
  await press("Start");
  await expect(run).toContainText("Being made");
  await press("Finish");
  await expect(dialog.getByLabel(/How much was made/)).toHaveValue("1500");
  await dialog.getByRole("button", { name: "Back", exact: true }).click();
  // Started food has used stock, so a run can be cancelled only before that.
  await expect(page.getByRole("button", { name: "Cancel run" })).toHaveCount(0);
  await press("New run");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  const planned = list("Production runs").getByRole("row").filter({ hasText: "Planned" });
  await planned.click();
  await press("Cancel run");
  await dialog.getByLabel("Why?").fill("Browser test");
  await dialog.getByRole("button", { name: "Cancel run", exact: true }).click();
  await expect(planned).toHaveCount(0);
  await press("Done");
  await expect(list("Production runs").getByRole("row").nth(1)).toContainText("Cancelled");

  await page.goto("/recipes");
  await page.getByRole("searchbox", { name: "Search recipes" }).fill("rice");
  await list("Recipes").getByRole("row").filter({ hasText: "Acceptance Rice" }).click();
  await page.getByRole("link", { name: "How to make it" }).click();
  await expect(page.getByRole("heading", { name: "Acceptance Rice", level: 1 })).toBeVisible();
});

test("a bar order goes from new to served with one button at a time", async ({ context, page }) => {
  await signIn(context, page);
  const branchId = fixture.firstBranchId;
  const setBar = (barScreen: boolean) =>
    context.request.put("/api/seramet/printing/kitchen-mode", {
      headers,
      data: { branchId, kitchenMode: "PRINTER_ONLY", barScreen },
    });
  expect((await setBar(true)).ok()).toBe(true);
  try {
    // The drinks are a stand-in, and so is the server's answer to each press.
    let state = "NEW";
    const pressed: string[] = [];
    const sentAt = new Date(Date.now() - 4 * 60_000).toISOString();
    await page.route("**/api/seramet/transactions**", async (route) => {
      const request = route.request();
      if (request.method() !== "GET") {
        const body = request.postDataJSON();
        if (body.action !== "setProductionStationStatus") return route.fallback();
        state = body.payload?.status ?? body.status;
        pressed.push(state);
      }
      const response = await context.request.get(`/api/seramet/transactions?branchId=${branchId}`, {
        headers,
      });
      const body = await response.json();
      body.state.orders = [
        {
          id: "ORD-BAR",
          branchId,
          branch: branchId,
          table: "4",
          channel: "DINE_IN",
          customer: "",
          status: "SENT_TO_KITCHEN",
          paymentStatus: "UNPAID",
          total: 900,
          createdAt: sentAt,
          events: [],
          lines: [
            {
              id: "line-1",
              name: "Mojito",
              quantity: 2,
              productId: "mojito",
              unitPrice: 450,
              total: 900,
              modifiers: [],
              productionStation: "BAR",
              productionStatus: state,
              sentAt,
            },
          ],
        },
      ];
      return route.fulfill({ json: body });
    });
    await page.goto("/bar");
    const order = page.getByRole("table", { name: "Bar orders" }).getByRole("row").nth(1);
    await expect(order).toContainText("Table 4");
    await expect(order).toContainText("Mojito x2");
    for (const action of ["Start", "Mark ready", "Served"])
      await order.getByRole("button", { name: action, exact: true }).click();
    await expect(page.getByText("No open bar orders.")).toBeVisible();
    expect(pressed).toEqual(["PREPARING", "READY", "SERVED"]);
  } finally {
    await setBar(false);
  }
});
