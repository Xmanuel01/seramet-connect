import { expect, test } from "@playwright/test";
import { fixture } from "./pos-stability-helpers";

test.beforeEach(async ({ page, baseURL }) => {
  if (
    baseURL !== "http://127.0.0.1:4173" ||
    process.env.SERAMET_E2E !== "true" ||
    !/^e2e-[a-f0-9-]+$/.test(fixture.tenantId)
  )
    throw new Error("Disposable loopback fixture only");
  await page.route(baseURL + "/api/seramet/**", (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        authorization: "Bearer " + fixture.managerAccessToken,
        "x-seramet-tenant-id": fixture.tenantId,
        "x-seramet-branch-id": fixture.firstBranchId,
      },
    }),
  );
  await page.goto("/login?account=1");
  await page.evaluate(
    ({ tenantId, branchId }) => {
      sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
      localStorage.setItem("seramet.session.tenant-id", tenantId);
      localStorage.setItem(
        "seramet.session.branch-scope.v2",
        JSON.stringify({ type: "BRANCH", branchId }),
      );
    },
    { tenantId: fixture.tenantId, branchId: fixture.firstBranchId },
  );
});

test("dashboard and purchasing actions navigate without nested disabled buttons", async ({
  page,
}) => {
  test.setTimeout(180000);
  const follow = async (name: string, destination: string) => {
    const link = page.getByRole("link", { name, exact: true }).filter({ visible: true }).last();
    await expect(link).toBeVisible();
    await expect(link.locator("button")).toHaveCount(0);
    await link.click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(destination);
    await expect(page.locator("main")).toBeVisible();
    await expect(page.getByText("This page didn't load", { exact: true })).toHaveCount(0);
  };
  await page.goto("/");
  await follow("Open POS", "/pos");
  await page.goto("/payables");
  await follow("Enter a bill", "/supplier-bills");
  await follow("Receiving", "/receiving");
  await page.goto("/suppliers");
  await page.getByRole("tab", { name: "Performance", exact: true }).click();
  await follow("Supplier bills", "/supplier-bills");
});

test("category table opens Columns, toggles a column and respects page boundaries", async ({
  page,
}) => {
  await page.goto("/categories");
  const columns = page.getByRole("button", { name: "Columns", exact: true });
  const code = page.getByRole("columnheader", { name: "Code", exact: true });
  await expect(code).toBeVisible();
  await columns.click();
  await page.getByRole("menuitemcheckbox", { name: "Code", exact: true }).click();
  await expect(code).toHaveCount(0);
  await page.keyboard.press("Escape");
  await columns.click();
  await page.getByRole("menuitemcheckbox", { name: "Code", exact: true }).click();
  await expect(code).toBeVisible();
  await page.getByPlaceholder("Search table").fill("no-results-" + fixture.tenantId);
  for (const name of ["Previous", "Next", "Export"])
    await expect(page.getByRole("button", { name, exact: true })).toBeDisabled();
});
