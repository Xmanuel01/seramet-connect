import { test, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { fixture } from "./pos-stability-helpers";

test("a table QR order waits for the cashier, preserves the current sale, and sends only reviewed items", async ({
  page,
  context,
  browser,
}) => {
  test.setTimeout(180_000);
  if (
    process.env.CI !== "true" ||
    process.env.SERAMET_E2E !== "true" ||
    process.env.SERAMET_E2E_BASE_URL ||
    !/^e2e-[a-f0-9-]+$/.test(fixture.tenantId)
  )
    throw new Error("Disposable loopback guest review only");
  const headers = {
    authorization: `Bearer ${fixture.managerAccessToken}`,
    "x-seramet-tenant-id": fixture.tenantId,
    "x-seramet-branch-id": fixture.firstBranchId,
  };
  await context.route("**/api/seramet/**", (route) =>
    route.continue({ headers: { ...route.request().headers(), ...headers } }),
  );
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
  await page.goto("/tables");
  await page.getByRole("button", { name: "Add table", exact: true }).click();
  const add = page.getByRole("dialog", { name: "Add a restaurant table" });
  await add.getByLabel("Table number").fill("QR-REVIEW");
  await add.getByLabel("Seats", { exact: true }).fill("4");
  await add.getByRole("button", { name: "Create table", exact: true }).click();
  await expect(add).toBeHidden();
  await page.goto("/qr-management");
  const tables = page.getByRole("combobox", { name: "Table", exact: true });
  const option = tables.locator("option").filter({ hasText: "QR-REVIEW" });
  await expect(option).toHaveCount(1);
  await tables.selectOption((await option.getAttribute("value"))!);
  const issued = page.waitForResponse(
    (response) =>
      response.url().endsWith("/guest-admin/qr/rotate") && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Generate or rotate" }).click();
  const { qr } = await (await issued).json();
  await page.goto("/pos");
  await expect(page.getByLabel("Connection: Online")).toBeVisible();
  await page.getByPlaceholder("Search dishes or scan barcode").fill("Pilot meal");
  await page.getByRole("button", { name: "Add Pilot meal to order" }).click();
  await page.getByPlaceholder("Item note").fill("Preserve the current cashier sale");
  const guest = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const customer = await guest.newPage();
    await customer.goto(new URL(qr.guestPath, page.url()).toString());
    await expect(customer.getByRole("button", { name: "Dine in", exact: true })).toBeVisible();
    await expect(customer.getByRole("button", { name: "Takeaway", exact: true })).toBeEnabled();
    await expect(customer.getByRole("button", { name: /delivery/i })).toHaveCount(0);
    await expect(customer.getByText("Table QR-REVIEW", { exact: false })).toBeVisible();
    await mkdir(".seramet/guest-review", { recursive: true });
    await customer.screenshot({ path: ".seramet/guest-review/customer-menu.png", fullPage: true });
    await customer.getByRole("button", { name: "Add Pilot meal", exact: true }).click();
    await customer.getByRole("button", { name: /1 item/ }).click();
    await expect(customer.getByRole("button", { name: "Review total", exact: true })).toHaveCount(
      0,
    );
    let lostReceipt: { order: { orderReference: string } } | undefined;
    await customer.route(
      "**/api/seramet/guest/restaurants/*/*/orders",
      async (route) => {
        const response = await route.fetch();
        lostReceipt = await response.json();
        await route.abort("failed");
      },
      { times: 1 },
    );
    await customer.getByRole("button", { name: "Order", exact: true }).click();
    await expect.poll(() => lostReceipt?.order.orderReference).toBeTruthy();
    await customer.reload();
    await customer.getByRole("button", { name: /1 item/ }).click();
    const placed = customer.waitForResponse(
      (response) => response.url().endsWith("/orders") && response.request().method() === "POST",
    );
    await customer.getByRole("button", { name: "Order", exact: true }).click();
    const receipt = await (await placed).json();
    expect(receipt.ok, receipt.message ?? "Guest submission should succeed").toBe(true);
    await expect(
      customer.getByText("Waiting for cashier acceptance. Preparation starts after approval."),
    ).toBeVisible();
    const review = page.getByRole("dialog", { name: "Guest order · Table QR-REVIEW", exact: true });
    await expect(review).toBeVisible();
    const readState = async () =>
      (await (await context.request.get("/api/seramet/transactions", { headers })).json()).state;
    let state = await readState();
    const order = state.orders.find(
      (row: { guestContext?: { trackingReference: string } }) =>
        row.guestContext?.trackingReference === receipt.order.orderReference,
    );
    expect(order.status).toBe("HELD");
    expect(receipt.order.orderReference).toBe(lostReceipt?.order.orderReference);
    expect(
      state.orders.filter(
        (row: { guestContext?: { trackingReference: string } }) =>
          row.guestContext?.trackingReference === receipt.order.orderReference,
      ),
    ).toHaveLength(1);
    expect(
      state.kitchenPrintObligations.filter((row: { orderId: string }) => row.orderId === order.id),
    ).toHaveLength(0);
    await review.getByLabel("Quantity for Pilot meal").fill("2");
    await review.getByLabel(/Review note/).fill("Customer requested two meals");
    await review.getByRole("button", { name: "Review final total", exact: true }).click();
    await expect(
      review.getByRole("button", { name: "Accept & send kitchen", exact: true }),
    ).toBeEnabled();
    await page.screenshot({ path: ".seramet/guest-review/cashier-review.png", fullPage: true });
    await review.getByRole("button", { name: "Accept & send kitchen", exact: true }).click();
    await expect(review).toBeHidden();
    await expect(page.getByPlaceholder("Item note")).toHaveValue(
      "Preserve the current cashier sale",
    );
    state = await readState();
    const accepted = state.orders.find((row: { id: string }) => row.id === order.id);
    expect(accepted.status).toBe("SENT_TO_KITCHEN");
    expect(accepted.table).toBe("QR-REVIEW");
    expect(accepted.lines).toHaveLength(1);
    expect(accepted.lines[0].quantity).toBe(2);
    expect(
      state.kitchenPrintObligations.filter((row: { orderId: string }) => row.orderId === order.id),
    ).toHaveLength(1);
    expect(await customer.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  } finally {
    await guest.close();
  }
});
