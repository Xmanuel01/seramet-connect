import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8")) as {
  tenantId: string;
  firstBranchId: string;
  trustedAccessToken: string;
};

test("the foot of the navigation offers the Windows app and says what it can't do yet", async ({
  context,
  page,
}, testInfo) => {
  await context.route("**/api/seramet/**", (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        authorization: `Bearer ${fixture.trustedAccessToken}`,
        "x-seramet-tenant-id": fixture.tenantId,
        "x-seramet-branch-id": fixture.firstBranchId,
      },
    }),
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/login?account=1");
  await page.evaluate(({ tenantId, firstBranchId }) => {
    sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
    localStorage.setItem("seramet.session.tenant-id", tenantId);
    localStorage.setItem(
      "seramet.session.branch-scope.v2",
      JSON.stringify({ type: "BRANCH", branchId: firstBranchId }),
    );
  }, fixture);
  await page.goto("/");
  const button = page.getByRole("button", { name: "Download Windows app" });
  await expect(button).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("nav.png") });
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Seramet for Windows" });
  await expect(dialog.getByText("It can't take sales offline yet.")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Download for Windows" })).toHaveAttribute(
    "href",
    /\/windows-runtime-v[\d.]+\/SerametSetup-[\d.]+-UNSIGNED\.exe$/,
  );
  await page.screenshot({ path: testInfo.outputPath("dialog.png") });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Collapse navigation" }).click();
  await expect(button).toBeInViewport();
});
