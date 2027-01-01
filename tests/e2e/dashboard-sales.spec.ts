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
    const read = async (label: string) => {
      const value = page
        .locator("main .seramet-metric")
        .filter({ has: page.getByText(label, { exact: true }) })
        .locator(".seramet-metric-value");
      // Until the records arrive it says Loading, which is not a figure.
      await expect(value).toContainText(/\d/);
      return Number((await value.innerText()).replace(/[^\d.]/g, ""));
    };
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
