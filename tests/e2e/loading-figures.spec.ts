import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8"));

// KI-461-ZERO-WHILE-LOADING: a zero that isn't real reads as missing money.
test("pages say they are loading until the records arrive, never zero", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const headers = {
    authorization: `Bearer ${fixture.managerAccessToken}`,
    "x-seramet-tenant-id": fixture.tenantId,
    "x-seramet-user-id": fixture.userId,
    "x-seramet-branch-id": fixture.firstBranchId,
  };
  let release = () => {};
  let held = Promise.resolve();
  await page.route("**/api/seramet/**", async (route) => {
    const url = new URL(route.request().url());
    if (/\/(transactions|documents\/[a-z-]+)$/.test(url.pathname)) await held;
    await route.continue({ headers: { ...route.request().headers(), ...headers } });
  });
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
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [path, figure] of [
    ["/", "Net Sales"],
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
