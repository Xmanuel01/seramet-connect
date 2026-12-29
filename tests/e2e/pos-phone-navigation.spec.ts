import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8")) as {
  tenantId: string;
  firstBranchId: string;
  trustedAccessToken: string;
};

// Owner's iPhone, 29 Dec 2026: on Point of sale the menu button slid the page away and showed
// nothing, with no way back.
for (const path of ["/pos", "/kitchen"])
  test(`the menu opens and closes on a phone at ${path}`, async ({ page }, testInfo) => {
    await page.route("**/api/seramet/**", (route) =>
      route.continue({
        headers: {
          ...route.request().headers(),
          authorization: `Bearer ${fixture.trustedAccessToken}`,
          "x-seramet-tenant-id": fixture.tenantId,
          "x-seramet-branch-id": fixture.firstBranchId,
        },
      }),
    );
    await page.goto("/login?account=1");
    await page.evaluate(({ tenantId, firstBranchId }) => {
      sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
      localStorage.setItem("seramet.session.tenant-id", tenantId);
      localStorage.setItem(
        "seramet.session.branch-scope.v2",
        JSON.stringify({ type: "BRANCH", branchId: firstBranchId }),
      );
    }, fixture);
    await page.setViewportSize({ width: 396, height: 858 });
    await page.goto(path);
    const menu = page.getByRole("button", { name: "Open navigation" });
    const panel = page.getByRole("dialog", { name: "Navigation" });

    await menu.click();
    await expect(panel).toBeVisible();
    await expect(panel).toHaveCSS("opacity", "1");
    const link = panel.getByRole("navigation", { name: "Main pages" }).getByRole("link").first();
    await expect(link).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath("menu.png") });
    // Beside the panel, a tap brings the page back.
    await page.getByRole("button", { name: "Close navigation" }).click();
    await expect(panel).toBeHidden();
    await expect(menu).toBeInViewport();

    await menu.click();
    await panel.getByRole("button", { name: "All modules" }).click();
    await expect(page.getByRole("dialog", { name: "All modules" })).toBeVisible();
    await page.keyboard.press("Escape");
    await menu.click();
    await panel.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByRole("button", { name: "Change password or PIN" })).toBeVisible();
  });
