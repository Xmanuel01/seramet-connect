import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "./fixtures";

const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), ".seramet/e2e-fixture.json"), "utf8"),
) as {
  tenantId: string;
  userId: string;
  secondBranchId: string;
  managerAccessToken: string;
  menuItemId: string;
};

test("Period Close names the app orders stopping the day and marks them handed over", async ({
  page,
  request,
}) => {
  const branchId = fixture.secondBranchId;
  const headers = {
    authorization: `Bearer ${fixture.managerAccessToken}`,
    "x-seramet-tenant-id": fixture.tenantId,
    "x-seramet-user-id": fixture.userId,
    "x-seramet-branch-id": branchId,
  };
  const api = async (path: string, data?: unknown) => {
    const key = randomUUID();
    const response = await request.fetch(`/api/seramet/${path}`, {
      headers: { ...headers, "idempotency-key": key },
      method: data ? "POST" : "GET",
      ...(data
        ? {
            data: path.endsWith("/mutate") ? { ...(data as object), idempotencyKey: key } : data,
          }
        : {}),
    });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  const mutate = async (action: string, payload: unknown) => {
    const { revision } = await api("transactions");
    return (await api("transactions/mutate", { action, payload, expectedRevision: revision }))
      .state;
  };
  const code = `APP_${randomUUID().slice(0, 6).toUpperCase()}`;
  await api("configuration/order-channels", {
    code,
    displayName: "Test Eats",
    channelType: "MARKETPLACE",
    useOnlinePrice: false,
    reason: "Browser test channel",
  });
  const placed: string[] = [];
  for (const [index, due] of [0, 0, 400].entries()) {
    const state = await mutate("upsertAndSendKitchen", {
      draft: {
        tenantId: fixture.tenantId,
        branchId,
        branch: branchId,
        customer: "Test Eats",
        channel: code,
        cashier: "Manager",
        lines: [
          {
            id: `L${index}`,
            productId: fixture.menuItemId.replace("e2e-menu-", "e2e-menu-b-"),
            name: "Pilot meal",
            category: "Main",
            quantity: 1,
            unitPrice: 1000,
          },
        ],
      },
      appOrder: {
        externalOrderId: `${code}-${index + 1}`,
        ...(due ? { dueOnDeliveryMinor: due * 100 } : {}),
      },
    });
    placed.push(
      state.orders.find(
        (row: { externalSource?: { externalOrderId: string } }) =>
          row.externalSource?.externalOrderId === `${code}-${index + 1}`,
      ).id,
    );
  }

  await page.setViewportSize({ width: 1366, height: 900 });
  await page.route("**/api/seramet/**", (route) =>
    route.continue({ headers: { ...route.request().headers(), ...headers } }),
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
  // Sold on credit to the app: three orders of 1,000, of which the customer pays 400.
  await page.goto("/invoices");
  const receivables = page.locator("dl > div").filter({ has: page.getByText("Receivables") });
  await expect(receivables).toContainText(/2,600/);
  await page.getByRole("button", { name: "Receivables", exact: true }).click();
  await expect(page.getByRole("columnheader", { name: "Receivable", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: /^\D*600$/ })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("receivables.png") });

  await page.goto("/period-close");
  const closing = page.getByRole("region", { name: "Daily closing" });
  const close = closing.getByRole("button", { name: "Close Business Day", exact: true });
  await expect(
    closing.getByRole("heading", { name: "3 delivery-app orders not handed over" }),
  ).toBeVisible();
  await expect(close).toBeDisabled();
  await expect(closing.getByText(/^\d+ to finish$/)).toBeVisible();
  // The app is shown by name, never by the id its orders are booked under.
  await expect(
    closing
      .getByRole("table", { name: "Delivery apps", exact: true })
      .getByRole("cell", { name: "Test Eats", exact: true }),
  ).toBeVisible();
  await expect(closing.getByText(/manual:/)).toHaveCount(0);
  // The whole end-of-day report is on the page, without opening anything.
  const report = closing.getByRole("region", { name: "End of day report" });
  for (const name of [
    "Sales summary",
    "Sales per payment method",
    "Sales per category",
    "Payments received (money in)",
    "Payments made (money out)",
    "Shorts",
    "Summary",
  ])
    await expect(report.getByRole("table", { name, exact: true })).toBeVisible();
  const evidence = resolve(".seramet/daily-closing");
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: resolve(evidence, "blocked-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(report).toBeVisible();
  expect(await closing.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: resolve(evidence, "blocked-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1366, height: 900 });

  await closing.getByRole("checkbox", { name: new RegExp(placed[0]!) }).check();
  await closing.getByRole("button", { name: "Mark handed over (1)", exact: true }).click();
  await expect(closing.getByText("1 order marked handed over.")).toBeVisible();
  await expect(
    closing.getByRole("heading", { name: "2 delivery-app orders not handed over" }),
  ).toBeVisible();
  await closing.getByRole("checkbox", { name: "Select all", exact: true }).check();
  await closing.getByRole("button", { name: "Mark handed over (2)", exact: true }).click();
  await expect(closing.getByText("2 orders marked handed over.")).toBeVisible();
  await expect(closing.getByRole("heading", { name: /not handed over/ })).toHaveCount(0);

  const { state } = await api("transactions");
  for (const id of placed)
    expect(state.orders.find((row: { id: string }) => row.id === id).status).toBe("SERVED");
});
