import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), ".seramet/e2e-fixture.json"), "utf8"),
) as { tenantId: string; userId: string; secondBranchId: string };
test("supervisor confirms one combined close, downloads the snapshot and retains mobile layout", async ({
  page,
}) => {
  const branchId = fixture.secondBranchId;
  await page.route("**/api/seramet/**", (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        "x-seramet-dev-auth": "enabled",
        "x-seramet-tenant-id": fixture.tenantId,
        "x-seramet-user-id": fixture.userId,
        "x-seramet-branch-id": branchId,
      },
    }),
  );
  await page.goto("/login?account=1");
  await page.evaluate(
    ({ tenantId, userId, branchId }) => {
      sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
      localStorage.setItem("seramet.session.tenant-id", tenantId);
      localStorage.setItem("seramet.session.user-id", userId);
      localStorage.setItem(
        "seramet.session.branch-scope.v2",
        JSON.stringify({ type: "BRANCH", branchId }),
      );
    },
    { ...fixture, branchId },
  );
  await page.goto("/payment-control");
  await expect(page.getByRole("heading", { name: "Payments", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "M-Pesa", exact: true }).click();
  await expect(page.getByText("Payment details", { exact: true })).toBeVisible();
  await expect(
    page.getByText("No unmatched till or Paybill receipts for this branch."),
  ).toBeVisible();
  await page.getByRole("button", { name: "All", exact: true }).click();
  const opened = await page.evaluate(
    async ({ tenantId, userId, branchId }) => {
      const current = await (await fetch("/api/seramet/transactions")).json();
      const idempotencyKey = crypto.randomUUID();
      const response = await fetch("/api/seramet/transactions/mutate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({
          idempotencyKey,
          expectedRevision: current.revision,
          action: "openPaymentDrawer",
          payload: {
            input: {
              tenantId,
              branchId,
              employeeId: userId,
              openingFloatMinor: 10000,
              currency: "KES",
              actor: userId,
            },
          },
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(body));
      return body.state.paymentOperations.drawerSessions[0].id as string;
    },
    { ...fixture, branchId },
  );
  await page.reload();
  await page.getByRole("button", { name: "Daily closing", exact: true }).click();
  await expect(page).toHaveURL(/\/period-close\?tab=daily$/);
  await expect(page.getByRole("region", { name: "Daily closing" })).toHaveCount(1);
  const trading = page.getByRole("region", { name: "End of day report" });
  const reportButton = page.getByRole("button", { name: "End of day report" });
  await reportButton.click();
  for (const name of [
    "Sales summary",
    "Sales per payment method",
    "Sales per category",
    "Payments received (money in)",
    "Payments made (money out)",
    "Shorts",
    "Summary",
  ]) {
    await expect(trading.getByRole("table", { name, exact: true })).toBeVisible();
  }
  const refreshed = page.waitForResponse((response) =>
    response.url().includes("/api/seramet/daily-closing/trading-report?"),
  );
  await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
  expect((await refreshed).ok()).toBe(true);
  const workbook = page.waitForEvent("download");
  await trading.getByRole("button", { name: "Export Excel" }).click();
  const file = await workbook;
  expect(file.suggestedFilename()).toMatch(/^end-of-day-.*\.xlsx$/);
  await file.saveAs(resolve(".seramet/daily-closing/trading.xlsx"));
  for (const [tab, table] of [
    ["Detailed", "Invoices"],
    ["Analysis", "Gross sales by hour"],
    ["Shifts", "Cashier shifts"],
  ] as const) {
    await trading.getByRole("tab", { name: tab }).click();
    await expect(trading.getByRole("table", { name: table })).toBeVisible();
  }
  await expect(trading.getByText("Not counted", { exact: true }).first()).toBeVisible();
  const day = await page.getByLabel("Closing business date", { exact: true }).inputValue();
  await trading.getByLabel("From date & time").fill(day + "T12:00");
  await trading.getByLabel("To date & time").fill(day + "T11:00");
  await expect(trading.getByRole("button", { name: "Export Excel" })).toBeDisabled();
  await trading.getByLabel("To date & time").fill(day + "T13:00");
  await trading.getByRole("button", { name: "Apply" }).click();
  await expect(trading.getByText(/Provider reconciliation is shown/)).toBeVisible();
  await expect(page.getByLabel("Closing business date", { exact: true })).toHaveValue(day);
  await reportButton.click();
  const close = page.getByRole("button", { name: "Close Business Day", exact: true });
  await expect(close).toBeEnabled();
  await close.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  const before = await page.evaluate(
    async () =>
      (await (await fetch("/api/seramet/transactions")).json()).state.paymentOperations.dayCloses,
  );
  expect(before.filter((day: { status: string }) => day.status === "CLOSED")).toHaveLength(0);
  await close.click();
  await dialog.getByLabel(`Counted KES ${opened}`).fill("100.00");
  await dialog.getByRole("button", { name: "Review confirmation", exact: true }).click();
  await expect(dialog.getByText(/this day can.t be changed/)).toBeVisible();
  await mkdir(resolve(".seramet/daily-closing"), { recursive: true });
  await page.screenshot({
    path: resolve(".seramet/daily-closing/confirmation-desktop.png"),
    fullPage: true,
  });
  await dialog.getByRole("button", { name: "Confirm & Close Business Day", exact: true }).click();
  try {
    await expect(dialog).not.toBeVisible();
    await expect(page.getByText("Day closed. The report is below.")).toBeVisible();
    const revision = await page.evaluate(async (branchId) => {
      const payload = await (await fetch("/api/seramet/transactions")).json();
      return payload.state.paymentOperations.dayCloses.find(
        (day: { branchId: string; status: string }) =>
          day.branchId === branchId && day.status === "CLOSED",
      ).snapshot.revision as number;
    }, branchId);
    const date = await page.getByLabel("Closing business date", { exact: true }).inputValue();
    await page.getByRole("tab", { name: "History", exact: true }).click();
    await expect(page.getByRole("region", { name: "Closing history" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Close Business Day", exact: true })).toHaveCount(
      0,
    );
    const download = page.waitForEvent("download");
    await page
      .getByRole("group", { name: `Closing report ${date} revision ${revision}`, exact: true })
      .getByRole("button", { name: "Download PDF", exact: true })
      .click();
    const report = await download;
    expect(report.suggestedFilename()).toMatch(/daily-closing.*\.pdf/);
    await report.saveAs(resolve(".seramet/daily-closing/disposable-report.pdf"));
    for (const period of ["Monthly", "Quarterly", "Annual"]) {
      await page.getByRole("tab", { name: period, exact: true }).click();
      if (period === "Monthly") {
        // The current month has not ended, so it cannot be closed yet and says why.
        await expect(page.getByRole("button", { name: "Close month", exact: true })).toBeDisabled();
        await expect(page.getByRole("list", { name: "Month close checks" })).toContainText(
          "Close it once its last business day is over",
        );
      } else {
        await expect(
          page.getByRole("link", { name: "Close each month on the Monthly tab" }),
        ).toBeVisible();
      }
      await expect(
        page.getByRole("button", { name: "Close Business Day", exact: true }),
      ).toHaveCount(0);
    }
    await page.goto("/payment-control?tab=daily-closing");
    await expect(page).toHaveURL(/\/period-close\?tab=daily$/);
    await page.setViewportSize({ width: 390, height: 844 });
    const region = page.getByRole("region", { name: "Daily closing" });
    await expect(region).toBeVisible();
    await reportButton.click();
    await expect(trading.getByRole("table", { name: "Sales summary" })).toBeVisible();
    await trading.getByRole("tab", { name: "Shifts" }).click();
    await expect(trading.getByRole("table", { name: "Cashier shifts" })).toBeVisible();
    expect(await region.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    await page.screenshot({
      path: resolve(".seramet/daily-closing/closed-mobile.png"),
      fullPage: true,
    });
    const stored = await page.evaluate(
      async () => (await (await fetch("/api/seramet/transactions")).json()).state.paymentOperations,
    );
    expect(stored.drawerSessions.find((d: { id: string }) => d.id === opened).status).toBe(
      "CLOSED",
    );
    const prior = before.find(
      (day: { branchId: string; businessDate: string }) =>
        day.branchId === branchId && day.businessDate === date,
    );
    const closed = stored.dayCloses.find(
      (day: { branchId: string; businessDate: string }) =>
        day.branchId === branchId && day.businessDate === date,
    );
    expect(closed.snapshots).toHaveLength((prior?.snapshots.length ?? 0) + 1);
    expect(closed.snapshots.slice(0, -1)).toEqual(prior?.snapshots ?? []);
  } finally {
    // Restore only the disposable fixture's trading state for other suites; no live data is used.
    const reopened = await page.evaluate(async (branchId) => {
      const current = await (await fetch("/api/seramet/transactions")).json();
      const day = current.state.paymentOperations.dayCloses.find(
        (row: { branchId: string; status: string }) =>
          row.branchId === branchId && row.status === "CLOSED",
      );
      if (!day) return 200;
      const idempotencyKey = crypto.randomUUID();
      const response = await fetch("/api/seramet/transactions/mutate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({
          idempotencyKey,
          expectedRevision: current.revision,
          action: "reopenDay",
          payload: { dayCloseId: day.id, reason: "Disposable browser fixture cleanup" },
        }),
      });
      return response.status;
    }, branchId);
    expect(reopened).toBe(200);
  }
});
