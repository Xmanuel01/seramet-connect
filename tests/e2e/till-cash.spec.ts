import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";

// The till's own cash journey: the start-of-shift float pop-up, a safe drop from the Cash
// button and the end-of-shift count. Supervisor PIN approval is covered by
// src/server/cash-payout-approval-api.test.ts.
const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8")) as {
  tenantId: string;
  firstBranchId: string;
  trustedAccessToken: string;
};

test.use({ answerStartShift: false });

test("a shift starts with the float count, drops cash to the safe and ends with a count", async ({
  context,
  page,
}) => {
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
  await page.goto("/login?account=1");
  await page.evaluate(({ tenantId, firstBranchId }) => {
    sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
    localStorage.setItem("seramet.session.tenant-id", tenantId);
    localStorage.setItem(
      "seramet.session.branch-scope.v2",
      JSON.stringify({ type: "BRANCH", branchId: firstBranchId }),
    );
  }, fixture);
  await page.goto("/pos");
  await expect(page.getByLabel("Connection: Online")).toBeVisible();

  // No drawer is open: the till asks for the float before the first sale.
  const start = page.getByRole("dialog", { name: "Start your shift" });
  await expect(start).toBeVisible();
  await start.getByLabel("Cash counted in the drawer").fill("5000");
  await start.getByRole("button", { name: "Open drawer" }).click();
  await expect(start).toBeHidden();

  // Cash to the safe from the Cash button; it needs no approval.
  await page.getByRole("button", { name: "Cash", exact: true }).click();
  const cash = page.getByRole("dialog", { name: "Cash" });
  await expect(cash.getByText("Expected in the drawer: Ksh 5,000.")).toBeVisible();
  await cash.getByRole("radio", { name: "Safe drop" }).click();
  await cash.getByLabel("Amount").fill("1500");
  await cash.getByLabel("What it was for").fill("Midday drop");
  await cash.getByRole("button", { name: "Record" }).click();
  await expect(cash.getByText("Safe drop of Ksh 1,500 recorded.")).toBeVisible();
  await expect(cash.getByText("Expected in the drawer: Ksh 3,500.")).toBeVisible();

  // End of shift: the count matches and the drawer closes.
  await cash.getByRole("button", { name: "End shift and count" }).click();
  const end = page.getByRole("dialog", { name: "End shift" });
  await end.getByLabel("Cash counted").fill("3500");
  await end.getByRole("button", { name: "Close shift" }).click();
  const closed = page.getByRole("dialog", { name: "Shift closed" });
  await expect(closed.getByText("The drawer balances.")).toBeVisible();
  await closed.getByRole("button", { name: "Done" }).click();
  // The next shift's float is not asked for straight away; the button starts it.
  await expect(start).toBeHidden();
  await page.getByRole("button", { name: "Start shift" }).click();
  await expect(start).toBeVisible();
});
