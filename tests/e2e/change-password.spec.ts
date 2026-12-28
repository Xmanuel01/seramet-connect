import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8")) as {
  tenantId: string;
  firstBranchId: string;
  trustedAccessToken: string;
};
const publicApi = "**/api/seramet/public";

async function openApp(page: Page) {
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
}

// The identity provider is not part of this fixture, so its answers are played back here; the
// server side is covered by src/server/account-password.test.ts.
test("an account changes its password from the account button", async ({ page }, testInfo) => {
  await openApp(page);
  await page.route(`${publicApi}/auth/status`, (route) =>
    route.fulfill({ json: { ok: true, authenticated: true, restaurants: [] } }),
  );
  const sent: unknown[] = [];
  await page.route(`${publicApi}/auth/change-password`, (route) => {
    sent.push(route.request().postDataJSON());
    return sent.length === 1
      ? route.fulfill({ status: 400, json: { message: "Your current password is incorrect" } })
      : route.fulfill({ json: { ok: true, signedOutElsewhere: true } });
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: "Change password or PIN" }).click();
  const dialog = page.getByRole("dialog", { name: "Change password" });
  const fill = async (current: string, next: string, repeat = next) => {
    await dialog.getByLabel("Current password").fill(current);
    await dialog.getByLabel("New password", { exact: true }).fill(next);
    await dialog.getByLabel("Repeat new password").fill(repeat);
    await dialog.getByRole("button", { name: "Change password" }).click();
  };
  await fill("wrong-password", "new-password-1", "new-password-2");
  await expect(dialog.getByRole("alert")).toHaveText("The new passwords don't match.");
  expect(sent).toEqual([]);
  await fill("wrong-password", "new-password-1");
  await expect(dialog.getByRole("alert")).toHaveText("Your current password is incorrect");
  await page.screenshot({ path: testInfo.outputPath("change-password.png") });
  await fill("old-password-1", "new-password-1");
  await expect(dialog.getByRole("status")).toContainText("Password changed.");
  expect(sent.at(-1)).toEqual({ currentPassword: "old-password-1", newPassword: "new-password-1" });
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toBeHidden();
});

test("staff who signed in with a PIN change their PIN on a phone", async ({ page }, testInfo) => {
  await openApp(page);
  await page.route(`${publicApi}/auth/status`, (route) =>
    route.fulfill({ json: { ok: true, authenticated: false, restaurants: [] } }),
  );
  await page.route(`${publicApi}/auth/refresh`, (route) =>
    route.fulfill({ status: 401, json: {} }),
  );
  let sent: unknown;
  await page.route(`${publicApi}/employee/change-pin`, (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page
    .getByRole("button", { name: /settings/i })
    .first()
    .click();
  await page.getByRole("button", { name: "Change password or PIN" }).click();
  const dialog = page.getByRole("dialog", { name: "Change PIN" });
  await dialog.getByLabel("Current PIN").fill("602947");
  await dialog.getByLabel("New PIN", { exact: true }).fill("830275");
  await dialog.getByLabel("Repeat new PIN").fill("830275");
  await page.screenshot({ path: testInfo.outputPath("change-pin-phone.png") });
  await dialog.getByRole("button", { name: "Change PIN" }).click();
  await expect(dialog.getByRole("status")).toContainText("PIN changed.");
  expect(sent).toEqual({ currentPin: "602947", pin: "830275", pinConfirmation: "830275" });
});

test("a forgotten password is reset from the emailed link", async ({ page }, testInfo) => {
  const sent: Record<string, unknown> = {};
  for (const action of ["forgot-password", "reset-password"])
    await page.route(`${publicApi}/auth/${action}`, (route) => {
      sent[action] = route.request().postDataJSON();
      return route.fulfill({ json: { ok: true } });
    });
  await page.goto("/login?account=1");
  await page.getByRole("link", { name: "Forgot password?" }).click();
  await page.getByLabel("Email").fill("owner@example.test");
  await page.getByRole("button", { name: "Email me a link" }).click();
  await expect(page.getByRole("status")).toContainText("a link is on its way");
  expect(sent["forgot-password"]).toEqual({ email: "owner@example.test" });

  await page.goto("about:blank");
  await page.goto("/reset-password#access_token=one-time&type=recovery");
  await expect(page.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
  await page.getByLabel("New password", { exact: true }).fill("new-password-1");
  await page.getByLabel("Repeat new password").fill("new-password-1");
  await page.screenshot({ path: testInfo.outputPath("reset-password.png") });
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByRole("status")).toContainText("Sign in with your new password");
  expect(sent["reset-password"]).toEqual({ token: "one-time", newPassword: "new-password-1" });

  await page.goto("about:blank");
  await page.goto("/reset-password#error=access_denied&error_code=otp_expired");
  await expect(page.getByRole("alert")).toContainText("Ask for a new one");
});
