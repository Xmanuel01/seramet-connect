import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test, type Page } from "./fixtures";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8"));

const headers = {
  authorization: `Bearer ${fixture.managerAccessToken}`,
  "x-seramet-tenant-id": fixture.tenantId,
  "x-seramet-user-id": fixture.userId,
  "x-seramet-branch-id": fixture.firstBranchId,
};

async function signIn(page: Page) {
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

// KI-461-ZERO-WHILE-LOADING: a zero that isn't real reads as missing money.
test("pages say they are loading until the records arrive, never zero", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  let release = () => {};
  let held = Promise.resolve();
  await page.route("**/api/seramet/**", async (route) => {
    const url = new URL(route.request().url());
    if (/\/(transactions|documents\/[a-z-]+)$/.test(url.pathname)) await held;
    await route.continue({ headers: { ...route.request().headers(), ...headers } });
  });
  await signIn(page);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [path, figure] of [
    ["/", "Gross Sales"],
    ["/invoices", "Still to collect"],
    ["/pending", "Still to collect"],
    ["/receipts", "Money received"],
    ["/orders", "Still open"],
    ["/delivery", "Total with fees"],
    ["/payment-control", "Sales today"],
  ] as const) {
    held = new Promise((done) => (release = done));
    await page.goto(path);
    const main = page.locator("main");
    const waiting = main.locator("[data-figure-loading]");
    await expect(main.getByText(figure, { exact: true }).first(), path).toBeVisible();
    await expect(waiting.first(), path).toBeVisible();
    await expect(main.getByText(/^(KES|Ksh) 0$/), path).toHaveCount(0);
    if (["/", "/invoices"].includes(path))
      await page.screenshot({ path: testInfo.outputPath(`loading${path.replace("/", "-")}.png`) });
    release();
    await expect(waiting, path).toHaveCount(0);
    await expect(main.getByText("Loading…", { exact: true }), path).toHaveCount(0);
  }
});

test("a failed first load says so and recovers with Try again", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  let failing = true;
  await page.route("**/api/seramet/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (failing && /\/(transactions|documents\/[a-z-]+)$/.test(pathname))
      return route.fulfill({ status: 503, json: { ok: false, message: "Unavailable" } });
    return route.continue({ headers: { ...route.request().headers(), ...headers } });
  });
  await signIn(page);
  await page.goto("/");
  const main = page.locator("main");
  const again = main.getByRole("button", { name: "Try again", exact: true });
  await expect(again).toBeVisible();
  await expect(main.getByText(/^(KES|Ksh) 0$/)).toHaveCount(0);
  await expect(main.getByText("Not available").first()).toBeAttached();
  await page.screenshot({ path: testInfo.outputPath("failed.png") });
  failing = false;
  await again.click();
  await expect(again).toBeHidden();
  await expect(main.getByText("Top-selling products")).toBeVisible();
});

// KI-485-DELIVERY-IN-SALES: the rider's money is not the restaurant's sale.
test("the dashboard counts an app order's delivery on its own, not in sales", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(120_000);
  const post = async (path: string, data: unknown) => {
    const response = await request.post(`/api/seramet/${path}`, { headers, data });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  const code = `APP_${randomUUID().slice(0, 6).toUpperCase()}`;
  await post("configuration/order-channels", {
    code,
    displayName: "Delivery Eats",
    channelType: "MARKETPLACE",
    useOnlinePrice: false,
    riderDeliveryEnabled: true,
    reason: "Browser test channel",
  });
  await page.route("**/api/seramet/**", (route) =>
    route.continue({ headers: { ...route.request().headers(), ...headers } }),
  );
  await signIn(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const figures = async () => {
    await page.goto("/");
    await expect(page.locator("main [data-figure-loading]")).toHaveCount(0);
    const read = async (label: string) =>
      Number(
        (
          await page
            .locator("main .seramet-metric")
            .filter({ has: page.getByText(label, { exact: true }) })
            .locator(".seramet-metric-value")
            .innerText()
        ).replace(/[^\d.]/g, ""),
      );
    return { gross: await read("Gross Sales"), deliveries: await read("Deliveries") };
  };
  const before = await figures();
  const { revision } = await (await request.get("/api/seramet/transactions", { headers })).json();
  await request
    .post("/api/seramet/transactions/mutate", {
      headers,
      data: {
        action: "upsertAndSendKitchen",
        expectedRevision: revision,
        idempotencyKey: randomUUID(),
        payload: {
          draft: {
            tenantId: fixture.tenantId,
            branchId: fixture.firstBranchId,
            branch: fixture.firstBranchId,
            customer: "Delivery sale",
            channel: code,
            cashier: fixture.userId,
            delivery: {
              status: "UNASSIGNED",
              address: "Test Road",
              charge: { amountMinor: 10_000, source: "ORDER", beneficiary: "RIDER" },
            },
            lines: [
              {
                id: `line-${code}`,
                productId: fixture.menuItemId,
                name: "Pilot meal",
                category: "MAIN MEALS",
                quantity: 1,
                unitPrice: 1000,
                productionStation: "MAIN",
              },
            ],
          },
          appOrder: { externalOrderId: code, dueOnDeliveryMinor: 112_500 },
        },
      },
    })
    .then(async (response) => expect(response.ok(), await response.text()).toBe(true));
  // 1,000 of food and the app's extra 25; the rider's 100 stands alone.
  await expect
    .poll(figures, { timeout: 30_000 })
    .toEqual({ gross: before.gross + 1025, deliveries: before.deliveries + 100 });
  await page.screenshot({ path: testInfo.outputPath("dashboard-sales-phone.png") });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: testInfo.outputPath("dashboard-sales-computer.png") });
  await page.goto("/reports");
  await expect(page.getByText("Deliveries", { exact: true }).first()).toBeVisible();
});
