import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";
import type { TransactionOrder, TransactionState } from "../../src/lib/transaction-engine";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8"));

// Owner request, 30 Dec 2026: the five busiest pages, short enough to use on a phone.
test("Orders, Delivery, Marketplace, Printers and Users and access work on a phone and a computer", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(240_000);
  const headers = {
    authorization: `Bearer ${fixture.managerAccessToken}`,
    "x-seramet-tenant-id": fixture.tenantId,
    "x-seramet-user-id": fixture.userId,
    "x-seramet-branch-id": fixture.firstBranchId,
  };
  const api = async (path: string, data?: unknown) => {
    const response = await request.fetch(`/api/seramet/${path}`, {
      headers,
      method: data ? "POST" : "GET",
      ...(data ? { data } : {}),
    });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  const suffix = randomUUID().slice(0, 6).toUpperCase();
  const channelCode = `OWN_${suffix}`;
  await api("configuration/order-channels", {
    displayName: `Own delivery ${suffix}`,
    code: channelCode,
    channelType: "OWN_DELIVERY",
    useOnlinePrice: false,
    riderDeliveryEnabled: true,
    requiresTable: false,
    reason: "Phone layout acceptance",
  });
  const addOrder = async (customer: string, channel: string, extra: object = {}) => {
    const { revision } = await api("transactions");
    const { state } = await api("transactions/mutate", {
      action: "upsertOrderDraft",
      payload: {
        targetStatus: "HELD",
        draft: {
          tenantId: fixture.tenantId,
          branchId: fixture.firstBranchId,
          branch: fixture.firstBranchId,
          customer,
          channel,
          cashier: fixture.userId,
          lines: [
            {
              id: `line-${customer}`,
              productId: "pilot-product",
              name: "Pilot meal",
              category: "MAIN MEALS",
              quantity: 1,
              unitPrice: 1000,
              productionStation: "MAIN",
            },
          ],
          ...extra,
        },
      },
      expectedRevision: revision,
      idempotencyKey: randomUUID(),
    });
    return (state as TransactionState).orders.find((order) => order.customer === customer)!;
  };
  const walkIn = await addOrder(`Walk-in ${suffix}`, "TAKEAWAY");
  const delivery = await addOrder(`Amina ${suffix}`, channelCode, {
    delivery: {
      status: "UNASSIGNED",
      recipientName: `Amina ${suffix}`,
      address: "Kipro Centre, Westlands",
      phone: "0712345678",
      doorNumber: "4B",
    },
  });

  await page.route("**/api/seramet/**", (route) =>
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
  const phone = { width: 390, height: 844 };
  const computer = { width: 1280, height: 900 };
  const shot = async (name: string) => {
    await page.evaluate(() =>
      Promise.all(document.getAnimations().map((motion) => motion.finished.catch(() => undefined))),
    );
    await page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
  };
  const fits = async () =>
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  const button = (name: string) => page.getByRole("button", { name, exact: true });

  await test.step("Orders: an order is in reach at once, and its actions open with it", async () => {
    await page.setViewportSize(phone);
    await page.goto("/orders");
    const row = page.getByRole("button", { name: new RegExp(`^${walkIn.id},`) });
    await expect(row).toBeInViewport();
    await fits();
    await shot("orders-phone");
    await row.click();
    const sheet = page.getByRole("dialog", { name: walkIn.customer });
    await expect(sheet.getByText("1 × Pilot meal")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Resume held" })).toBeEnabled();
    await shot("orders-phone-open");
    await sheet.getByRole("button", { name: "Cancel order" }).click();
    const cancel = page.getByRole("dialog", { name: `Cancel ${walkIn.id}` });
    await cancel.getByLabel("Reason").fill("Layout acceptance");
    await cancel.getByRole("button", { name: "Confirm cancellation" }).click();
    await expect(page.getByText(`${walkIn.id} cancelled.`, { exact: false })).toBeVisible();
    await button("Open").click();
    await expect(row).toHaveCount(0);
    await button("Done").click();
    await expect(row).toBeVisible();
    // Nothing covers the page once both windows are closed.
    await button("All totals").click();
    await expect(page.getByText("Cancelled orders", { exact: true })).toBeVisible();
    await button("Filters").click();
    await page.getByLabel("Order status").selectOption("CANCELLED");
    await shot("orders-phone-filters");
    await button("Show orders").click();
    await expect(button("Filters, 1 in use")).toBeVisible();

    // On a tablet, several orders can be ticked without one opening over the list.
    await page.setViewportSize({ width: 800, height: 1000 });
    await page.goto("/orders");
    for (const id of [walkIn.id, delivery.id])
      await page.getByRole("checkbox", { name: `Select ${id}`, exact: true }).check();
    await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.setViewportSize(computer);
    await page.goto("/orders");
    await button(delivery.id).click();
    const side = page.getByRole("complementary", { name: "Selected order" });
    await expect(side.getByText("1 × Pilot meal")).toBeVisible();
    await shot("orders-computer");
  });

  await test.step("Delivery: an active delivery shows its address and opens in full", async () => {
    await page.setViewportSize(phone);
    await page.goto("/delivery");
    const card = page.getByRole("article").filter({ hasText: delivery.id });
    await expect(card).toContainText("Kipro Centre, Westlands, 4B");
    await fits();
    await shot("delivery-phone");
    await card.getByRole("button", { name: "View" }).click();
    await expect(page.getByRole("dialog").getByText("0712345678")).toBeVisible();
    await shot("delivery-phone-open");
    await page.keyboard.press("Escape");
    await button("Finished").click();
    await expect(card).toHaveCount(0);
    await button("Riders").click();
    await expect(page).toHaveURL(/tab=riders$/);
    await page.setViewportSize(computer);
    await page.goto("/delivery");
    await expect(page.getByRole("row").filter({ hasText: delivery.id })).toBeVisible();
    await shot("delivery-computer");
  });

  await test.step("Printers: three tabs, and typing in one survives a look at another", async () => {
    await page.setViewportSize(phone);
    await page.goto("/seramet-printers");
    await expect(button("Add printer")).toBeVisible();
    await fits();
    await shot("printers-phone");
    await button("Receipts").click();
    await page.getByLabel("Location", { exact: true }).fill("Typed, not saved");
    await fits();
    await shot("printers-phone-receipts");
    await button("Kitchen").click();
    await expect(page.getByRole("radio", { name: "Kitchen screens", exact: true })).toBeVisible();
    await fits();
    await shot("printers-phone-kitchen");
    await button("Receipts").click();
    await expect(page.getByLabel("Location", { exact: true })).toHaveValue("Typed, not saved");
  });

  await test.step("Users and access: roles, permissions and branches", async () => {
    await page.goto("/settings");
    await button("Users and access").click();
    const roles = page.getByRole("list", { name: "Roles" });
    await expect(roles.getByRole("listitem").first()).toBeVisible();
    await fits();
    await shot("access-phone-roles");
    const cashier = roles.getByRole("button", { name: /^Cashier/ });
    await cashier.click();
    await expect(page.getByLabel("Role", { exact: true })).toHaveValue(/.+/);
    await expect(page.getByLabel("Role", { exact: true }).locator("option:checked")).toHaveText(
      "Cashier",
    );
    await shot("access-phone-permissions");
    await page.getByText("Customers & marketing", { exact: true }).click();
    await page
      .getByRole("radiogroup", { name: "Customers", exact: true })
      .getByRole("radio", { name: "Use", exact: true })
      .click();
    // Unsaved access changes are not lost, or saved, by looking at another tab.
    await button("Branches").click();
    await button("Permissions").click();
    await expect(page.getByText(/changes? not saved/)).toBeVisible();
    await button("Discard").click();
    await button("Branches").click();
    await shot("access-phone-branches");
    await page
      .getByRole("list", { name: "Where each person works" })
      .getByRole("button")
      .first()
      .click();
    await expect(page.getByRole("dialog").getByText("Assigned branches")).toBeVisible();
    await shot("access-phone-person");
    await page.setViewportSize(computer);
    await page.goto("/settings");
    await button("Users and access").click();
    await shot("access-computer");
  });

  await test.step("Marketplace: new orders first, answered from the list", async () => {
    // No delivery app is connected here, so the page is shown one of its orders.
    const received = new Date().toISOString();
    await page.route("**/api/seramet/transactions**", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } });
      const body = await response.json();
      const base = body.state?.orders?.find((order: TransactionOrder) => order.id === delivery.id);
      if (base)
        body.state.orders.push({
          ...base,
          id: "ORD-APP",
          externalSource: {
            providerId: "glovo",
            connectionId: "not-connected",
            externalOrderId: "7731",
            providerDisplayReference: "7731",
            receivedAt: received,
            externallyPaid: true,
            metadata: {},
          },
        });
      return route.fulfill({ response, json: body });
    });
    await page.setViewportSize(phone);
    await page.goto("/marketplace");
    await expect(button("Orders")).toBeVisible();
    const card = page.getByRole("article").filter({ hasText: "7731" });
    await expect(card).toContainText("1 Pilot meal");
    await expect(page.getByRole("button", { name: /^1\s*New$/ })).toBeVisible();
    await fits();
    await shot("marketplace-phone");
    await card.getByRole("button", { name: "Reject or change" }).click();
    await expect(page.getByRole("dialog").getByLabel("Rejection reason")).toBeVisible();
    await shot("marketplace-phone-open");
  });
});
