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
              productId: fixture.menuItemId,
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
  const walkIn = await addOrder(`Walk-in ${suffix}`, "DINE_IN");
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
    await button("Receipts and fonts").click();
    await page.getByLabel("Location", { exact: true }).fill("Typed, not saved");
    await fits();
    await shot("printers-phone-receipts");
    await button("Kitchen").click();
    await expect(page.getByRole("radio", { name: "Kitchen screens", exact: true })).toBeVisible();
    await fits();
    await shot("printers-phone-kitchen");
    await button("Receipts and fonts").click();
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

// Owner request, 30 Dec 2026: one short line per person or item, and a tap for the rest.
test("Employees, Payroll, Team Timecards, Imports and Image Manager are short on a phone", async ({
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
  await page.route("**/api/seramet/**", (route) =>
    route.continue({ headers: { ...route.request().headers(), ...headers } }),
  );
  const people = ["Amina Wanjiru", "Brian Otieno", "Catherine Njeri Kamau-Mwangi"].map(
    (name, index) => ({ id: `person-${index}`, name }),
  );
  await page.route("**/api/seramet/attendance/payroll?*", (route) =>
    route.fulfill({
      json: {
        employees: people.map((person, index) => ({
          ...person,
          employeeCode: `EMP-00${index + 1}`,
          jobTitle: "Cashier",
          daysWorked: 22,
          workedMinutes: 10_560,
          lateMinutes: index * 15,
          openShifts: 0,
          left: false,
        })),
      },
    }),
  );
  const { ...attendance } = (await (
    await request.get(`/api/seramet/attendance?branchId=${fixture.firstBranchId}`, { headers })
  ).json()) as { businessDate: string; serverNow: string };
  const session = {
    id: "session-1",
    employeeId: people[0]!.id,
    employeeName: people[0]!.name,
    branchId: fixture.firstBranchId,
    version: 1,
    businessDate: attendance.businessDate,
    clockInAt: new Date(Date.parse(attendance.serverNow) - 3 * 3_600_000).toISOString(),
    clockOutAt: attendance.serverNow,
    workedMinutes: 180,
    minutesLate: 12,
    earlyDepartureMinutes: null,
    clockInSource: "GEOFENCE",
    clockOutSource: "SUPERVISOR",
    scheduledMinutes: 480,
  };
  await page.route(/\/api\/seramet\/attendance\?/, (route) =>
    route.fulfill({
      json: {
        ...attendance,
        canManage: true,
        records: [session],
        employees: people.map((person) => ({
          ...person,
          employee_code: null,
          scheduled_start: null,
          scheduled_end: null,
          rest_day: 0,
          schedule_version: null,
        })),
      },
    }),
  );
  await page.route("**/api/seramet/attendance/records?*", (route) =>
    route.fulfill({
      json: { records: [session], hasMore: false, summary: null, serverNow: attendance.serverNow },
    }),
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
  const both = async (name: string) => {
    for (const [size, viewport] of Object.entries({ computer, phone })) {
      await page.setViewportSize(viewport);
      await page.screenshot({
        path: testInfo.outputPath(`${name}-${size}.png`),
        fullPage: true,
      });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    }
  };
  /** The row is short, opens with a tap, and closes again. */
  const opens = async (row: ReturnType<typeof page.locator>, hidden: string) => {
    expect((await row.boundingBox())!.height).toBeLessThan(100);
    const more = row.locator(`[data-mobile-label="${hidden}"]`);
    await expect(more).toBeHidden();
    await row.locator('[data-phone-part="title"]').click({ position: { x: 5, y: 5 } });
    await expect(more).toBeVisible();
    await expect(row.getByRole("button", { name: "Show less" })).toBeVisible();
  };

  await test.step("Employees: a tap opens the person, and Edit is there", async () => {
    await page.setViewportSize(phone);
    await page.goto("/employees");
    const row = page.getByRole("row").filter({ hasText: "Pilot approver" });
    await expect(row).toBeVisible();
    await both("employees");
    await opens(row, "Branch");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("employees-open.png") });
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Edit employee" })).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    // On a computer the whole row still opens the form.
    await page.setViewportSize(computer);
    await row.getByText("Pilot approver", { exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Edit employee" })).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
  });

  await test.step("Payroll: net pay shows at once, and pay can be typed after a tap", async () => {
    await page.setViewportSize(phone);
    await page.goto("/payroll");
    const row = page.getByRole("row").filter({ hasText: people[1]!.name });
    await expect(row).toBeVisible();
    await both("payroll");
    await opens(row, "Monthly pay");
    await page.screenshot({ path: testInfo.outputPath("payroll-open.png") });
    const pay = row.getByLabel(`Monthly pay for ${people[1]!.name}`);
    await pay.click();
    await pay.fill("26000");
    await expect(pay).toBeVisible();
    await expect(pay).toHaveValue("26000");
  });

  await test.step("Team Timecards: times show at once, the correction after a tap", async () => {
    await page.goto("/schedule");
    const row = page.getByRole("row").filter({ hasText: people[0]!.name });
    await expect(row).toBeVisible();
    await both("workday");
    await opens(row, "Late");
    await page.screenshot({ path: testInfo.outputPath("workday-open.png") });
    await page.getByRole("tab", { name: "Timecards", exact: true }).click();
    const card = page.getByRole("row").filter({ hasText: people[0]!.name });
    await expect(card).toContainText("Location verified / Supervisor exception");
    await both("timecards");
    await opens(card, "Actions");
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await page.getByLabel("Status filter").selectOption("LATE");
    await page.getByRole("button", { name: "Show timecards", exact: true }).click();
    await expect(page.getByRole("button", { name: "Filters, 1 in use" })).toBeVisible();
    await page.getByLabel("Attendance period").selectOption("custom");
    await expect(page.getByLabel("From business date")).toBeVisible();
  });

  await test.step("Imports: no internal codes, and the search box is usable", async () => {
    await page.goto("/menu-import");
    const search = page.getByPlaceholder("Search code, SKU, item or category");
    await search.fill("E2E-001");
    const row = page.getByRole("row", { name: "Edit Pilot meal", exact: true });
    await expect(row).toContainText("Main meals");
    await expect(page.getByText("MAIN_MEALS")).toHaveCount(0);
    await both("imports");
    expect((await row.boundingBox())!.height).toBeLessThan(100);
    expect((await search.boundingBox())!.width).toBeGreaterThan(280);
    await row.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
  });

  await test.step("Image Manager: an item without a photo takes a few lines, not a screen", async () => {
    await page.goto("/menu-images");
    // Other suites leave hundreds of items here, 24 to a page.
    await page.getByLabel("Search menu items").fill("Pilot meal");
    const card = page.getByRole("article").filter({ hasText: "Pilot meal" }).first();
    await expect(card).toContainText("No photo");
    await both("images");
    expect((await card.boundingBox())!.height).toBeLessThan(160);
    await expect(card.getByLabel("Upload photo for Pilot meal")).toBeAttached();
  });
});

// Owner request, 30 Dec 2026: "make the receipt, invoices to look like the orders page".
test("Invoices and Receipts work like Orders on a phone and a computer", async ({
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
  const mutate = async (action: string, payload: unknown) =>
    (
      await api("transactions/mutate", {
        action,
        payload,
        expectedRevision: (await api("transactions")).revision,
        idempotencyKey: randomUUID(),
      })
    ).state as TransactionState;
  const customer = `Wanjiru ${randomUUID().slice(0, 6)}`;
  const ordered = await mutate("upsertAndSendKitchen", {
    draft: {
      tenantId: fixture.tenantId,
      branchId: fixture.firstBranchId,
      branch: fixture.firstBranchId,
      customer,
      channel: "DINE_IN",
      cashier: fixture.userId,
      lines: [
        {
          id: `line-${customer}`,
          productId: fixture.menuItemId,
          name: "Pilot meal",
          category: "MAIN MEALS",
          quantity: 2,
          unitPrice: 1000,
          productionStation: "MAIN",
        },
      ],
    },
  });
  const order = ordered.orders.find((row) => row.customer === customer)!;
  const billed = await mutate("prepareInvoiceForPayment", { orderId: order.id });
  if (!billed.paymentOperations?.drawerSessions?.some((row) => row.status === "OPEN"))
    await mutate("openPaymentDrawer", {
      input: {
        tenantId: fixture.tenantId,
        branchId: fixture.firstBranchId,
        employeeId: fixture.userId,
        openingFloatMinor: 0,
        currency: "KES",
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
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  };
  const line = page.getByRole("button", { name: new RegExp(customer) });

  await test.step("Pending, Refunds and Online orders share the layout", async () => {
    await page.goto("/pending");
    for (const [size, viewport] of Object.entries({ phone, computer })) {
      await page.setViewportSize(viewport);
      if (size === "phone") await line.click();
      else await page.getByRole("row").filter({ hasText: customer }).getByText(customer).click();
      const chosen =
        size === "phone"
          ? page.getByRole("dialog", { name: customer })
          : page.getByRole("complementary", { name: "Selected invoice" });
      await expect(chosen).toContainText("Still to collect");
      await expect(chosen.getByRole("button", { name: "Settle", exact: true })).toBeVisible();
      await shot(`pending-${size}`);
      if (size === "phone") await page.keyboard.press("Escape");
    }
    // Opens on every date, and says so when narrowed to one.
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await page.getByRole("button", { name: "Today", exact: true }).click();
    await page.getByRole("button", { name: "Show pending invoices", exact: true }).click();
    await page.getByRole("button", { name: "Show all dates", exact: true }).click();
    for (const [path, search] of [
      ["refunds", "Search refunds"],
      ["online-orders", "Search orders"],
    ] as const) {
      await page.goto(`/${path}`);
      await expect(page.getByRole("searchbox", { name: search, exact: true })).toBeVisible();
      for (const [size, viewport] of Object.entries({ phone, computer })) {
        await page.setViewportSize(viewport);
        await shot(`${path}-${size}`);
      }
    }
  });

  await test.step("Invoices: found, opened and settled from a phone", async () => {
    await page.setViewportSize(phone);
    await page.goto("/invoices");
    await expect(line).toBeVisible();
    expect((await line.boundingBox())!.y).toBeLessThan(700);
    // Owner, 31 Dec 2026: what apps owe is always in view, not behind a button.
    await expect(page.locator("dt").filter({ hasText: /^Receivables$/ })).toBeVisible();
    await shot("invoices-phone");
    await line.click();
    const sheet = page.getByRole("dialog", { name: customer });
    await expect(sheet).toContainText("2 × Pilot meal");
    await expect(sheet).toContainText("Still to collect");
    await shot("invoice-phone-open");
    await page.keyboard.press("Escape");
    await page.setViewportSize(computer);
    await page.getByRole("row").filter({ hasText: customer }).getByText(customer).click();
    const aside = page.getByRole("complementary", { name: "Selected invoice" });
    await expect(aside.getByRole("button", { name: "Settle", exact: true })).toBeVisible();
    await shot("invoices-computer");
    await page.getByRole("button", { name: "Receivables", exact: true }).click();
    // Nothing here is owed by an app, so this cash invoice is not listed.
    await expect(page.getByText("No invoices match this view.")).toBeVisible();
    await page.getByRole("button", { name: "Unpaid", exact: true }).click();
    await page.getByRole("row").filter({ hasText: customer }).getByText(customer).click();
    await page.setViewportSize(phone);
    await sheet.getByRole("button", { name: "Settle", exact: true }).click();
    const settle = page.getByRole("dialog", { name: "Settle invoice", exact: true });
    await settle.getByRole("button", { name: "Cash", exact: true }).click();
    await settle.getByRole("button", { name: "Settle invoice", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Settlement recorded" })).toBeVisible();
    await page.getByRole("button", { name: "Do not print", exact: true }).click();
    // Paid, so it leaves the unpaid list and its sheet closes with it.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(line).toHaveCount(0);
    await page.getByRole("button", { name: "Paid", exact: true }).click();
    await expect(line).toBeVisible();
  });

  await test.step("Printers: the fonts are one tap away, together", async () => {
    await page.goto("/seramet-printers");
    await page.getByRole("button", { name: "Receipts and fonts", exact: true }).click();
    for (const name of ["Font", "Font size", "Line spacing"])
      await expect(page.getByRole("combobox", { name, exact: true })).toBeVisible();
    await shot("printer-fonts-phone");
    await page.setViewportSize(computer);
    await shot("printer-fonts-computer");
    await page.setViewportSize(phone);
  });

  await test.step("Receipts: the same list, with the receipt's own actions", async () => {
    await page.goto("/receipts");
    await expect(line).toBeVisible();
    await shot("receipts-phone");
    await line.click();
    const sheet = page.getByRole("dialog", { name: customer });
    await expect(sheet).toContainText("Cash");
    await expect(sheet.getByRole("button", { name: "Print a copy", exact: true })).toBeVisible();
    await shot("receipt-phone-open");
    // The preview needs a printer, so printing-operational.spec.ts covers it.
    await sheet.getByRole("button", { name: "Email", exact: true }).click();
    await expect(page.getByLabel("Recipient email")).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.setViewportSize(computer);
    await page.getByRole("row").filter({ hasText: customer }).getByText(customer).click();
    await shot("receipts-computer");
    // A day out of sight always says so.
    await page.getByRole("button", { name: "Filters", exact: true }).click();
    await page.getByRole("button", { name: "All dates", exact: true }).click();
    await page.getByRole("button", { name: "Show receipts", exact: true }).click();
    await expect(page.getByText("Showing all dates.")).toBeVisible();
    await page.getByRole("button", { name: "Back to today", exact: true }).click();
    await expect(page.getByText("Showing all dates.")).toHaveCount(0);
  });
});

// Owner request, 30 Dec 2026: the last pages of the clean-up.
test("Kitchen analytics, Loyalty, Prep, Production and the Windows app are short and plain", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const headers = {
    authorization: `Bearer ${fixture.managerAccessToken}`,
    "x-seramet-tenant-id": fixture.tenantId,
    "x-seramet-user-id": fixture.userId,
    "x-seramet-branch-id": fixture.firstBranchId,
  };
  await page.route("**/api/seramet/**", (route) =>
    route.continue({ headers: { ...route.request().headers(), ...headers } }),
  );
  // Real shape, busier numbers: a quiet test store would show only dashes.
  await page.route(/\/api\/seramet\/kitchen-analytics\/overview/, async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } });
    const body = await response.json();
    const day = { ticketCount: 40, completedCount: 38, lateCount: 5, lateBps: 1250 };
    const overview = body.overview ?? body;
    Object.assign(overview.summary, {
      ...day,
      completionBps: 9500,
      averagePrepMs: 840_000,
    });
    Object.assign(overview.cookbook, { recipeCount: 12, missingCount: 3 });
    overview.stations = ["Grill", "Bar"].map((stationName, index) => ({
      ...day,
      stationId: `station-${index}`,
      stationName,
      averagePrepMs: 700_000,
      averageReadyPickupMs: 90_000,
      throughputPerHourMilli: 6_400,
      quality: index ? "INSUFFICIENT_DATA" : "HIGH",
    }));
    overview.daily = [{ ...day, businessDate: overview.periodEnd, averagePrepMs: 700_000 }];
    await route.fulfill({ json: body });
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
  const both = async (name: string) => {
    for (const [size, viewport] of Object.entries({
      computer: { width: 1280, height: 900 },
      phone: { width: 390, height: 844 },
    })) {
      await page.setViewportSize(viewport);
      await page.screenshot({ path: testInfo.outputPath(`${name}-${size}.png`), fullPage: true });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    }
  };

  await test.step("Kitchen analytics: six numbers, the rest on request", async () => {
    await page.goto("/kitchen-analytics");
    await expect(page.getByText("5 (12.5%)").first()).toBeVisible();
    await expect(page.locator("dt")).toHaveCount(6);
    await both("kitchen");
    await page.getByRole("button", { name: "All numbers", exact: true }).click();
    await expect(page.locator("dt")).toHaveCount(12);
    await page.getByRole("button", { name: "Fewer numbers", exact: true }).click();
    await expect(page.locator("dt")).toHaveCount(6);
  });

  await test.step("Loyalty: one Create button makes a program, then a reward", async () => {
    const name = `Regulars ${randomUUID().slice(0, 6)}`;
    await page.goto("/loyalty");
    const create = page.getByRole("button", { name: "Create", exact: true }).last();
    await create.click();
    await page.getByRole("menuitem", { name: "Program", exact: true }).click();
    await page.getByLabel("Name", { exact: true }).fill(name);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
    await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/^1 point for every .*100.* spent$/).first()).toBeVisible();
    await create.click();
    await page.getByRole("menuitem", { name: "Reward", exact: true }).click();
    await page.getByRole("combobox", { name: /^Program/ }).selectOption({ label: name });
    await page.getByLabel("Name", { exact: true }).fill(`Free tea ${name}`);
    await both("loyalty");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText(`Reward: Free tea ${name} · 100 points`)).toBeVisible();
  });

  await test.step("Prep and Production: plain words", async () => {
    await page.goto("/prep");
    await expect(page.getByRole("button", { name: "Suggest again", exact: true })).toBeVisible();
    await expect(page.getByText("Prep done", { exact: true })).toBeVisible();
    await both("prep");
    await page.goto("/production");
    await expect(page.getByText("Value made today", { exact: true })).toBeVisible();
    await both("production");
  });
});

// Owner request, 31 Dec 2026: money paid above the bill is recorded, decided and reported.
test("extra M-Pesa money is kept, given back and shown in Overpayments", async ({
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
  const read = async () => (await api("transactions")).state as TransactionState;
  const mutate = async (action: string, payload: unknown) =>
    (
      await api("transactions/mutate", {
        action,
        payload,
        expectedRevision: (await api("transactions")).revision,
        idempotencyKey: randomUUID(),
      })
    ).state as TransactionState;
  const customer = `Otieno ${randomUUID().slice(0, 6)}`;
  const ordered = await mutate("upsertAndSendKitchen", {
    draft: {
      tenantId: fixture.tenantId,
      branchId: fixture.firstBranchId,
      branch: fixture.firstBranchId,
      customer,
      channel: "DINE_IN",
      cashier: fixture.userId,
      lines: [
        {
          id: `line-${customer}`,
          productId: fixture.menuItemId,
          name: "Pilot meal",
          category: "MAIN MEALS",
          quantity: 1,
          unitPrice: 1000,
          productionStation: "MAIN",
        },
      ],
    },
  });
  const order = ordered.orders.find((row) => row.customer === customer)!;
  const billed = await mutate("prepareInvoiceForPayment", { orderId: order.id });
  if (!billed.paymentOperations?.drawerSessions?.some((row) => row.status === "OPEN"))
    await mutate("openPaymentDrawer", {
      input: {
        tenantId: fixture.tenantId,
        branchId: fixture.firstBranchId,
        employeeId: fixture.userId,
        openingFloatMinor: 100_000,
        currency: "KES",
      },
    });
  else
    await mutate("recordDrawerCashMovement", {
      drawerSessionId: billed.paymentOperations.drawerSessions.find((row) => row.status === "OPEN")!
        .id,
      type: "PAID_IN",
      amountMinor: 100_000,
      reason: "Change for the till",
    });
  const heldNow = async () =>
    (await read()).paymentOperations!.drawerSessions.find((row) => row.status === "OPEN")!
      .expectedCashMinor;
  const before = await heldNow();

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
    await page.waitForTimeout(400);
    await page.screenshot({ path: testInfo.outputPath(`${name}.png`), animations: "disabled" });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  };

  await page.setViewportSize(phone);
  await page.goto("/invoices");
  await page.getByRole("button", { name: new RegExp(customer) }).click();
  await page
    .getByRole("dialog", { name: customer })
    .getByRole("button", { name: "Settle", exact: true })
    .click();
  const settle = page.getByRole("dialog", { name: "Settle invoice", exact: true });
  await settle.getByRole("button", { name: "M-Pesa", exact: true }).click();
  await settle.getByLabel("Amount", { exact: true }).fill("1500");
  const code = randomUUID().slice(0, 8).toUpperCase();
  await settle.getByPlaceholder("Last 3 characters of the code").fill(code);
  await expect(settle.getByText("More than the bill by")).toBeVisible();
  await shot("extra-settle");
  await settle.getByRole("button", { name: "Settle invoice", exact: true }).click();

  // The choice comes straight after the payment: part back in cash now.
  const done = page.getByRole("dialog", { name: "Settlement recorded" });
  await expect(done.getByText(/500.* extra/)).toBeVisible();
  await done.getByRole("button", { name: "Give it back in cash", exact: true }).click();
  await done.getByLabel("Amount", { exact: true }).fill("200");
  await shot("extra-choice");
  await done.getByRole("button", { name: "Save", exact: true }).click();
  await expect(done.getByRole("status")).toContainText("Give the customer");
  await done.getByRole("button", { name: "Do not print", exact: true }).click();
  expect(await heldNow()).toBe(before - 20_000);

  // The rest is still owed, in Payments. Keep it for the customer.
  await page.goto("/payment-control?tab=overpayments");
  const row = page.getByRole("button", { name: new RegExp(customer) });
  await expect(row).toContainText("300");
  await row.click();
  const sheet = page.getByRole("dialog", { name: /still owed/ });
  await expect(sheet).toContainText("Returned in cash");
  await expect(sheet).toContainText(code);
  await shot("extra-detail");
  await sheet.getByRole("button", { name: "Keep it for next time", exact: true }).click();
  await sheet.getByLabel("Phone", { exact: true }).fill("0712345678");
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
  await expect(sheet).toContainText("Customer credit");
  await page.keyboard.press("Escape");
  await shot("extra-phone");
  await page.setViewportSize(computer);
  await page.getByRole("row").filter({ hasText: customer }).click();
  await shot("extra-computer");
  const state = await read();
  const saved = state.paymentOperations!.overpayments!.find((item) => item.reference === code)!;
  expect(saved).toMatchObject({
    amountMinor: 50_000,
    heldAs: "CUSTOMER_CREDIT",
    customerPhone: "0712345678",
    status: "OPEN",
  });
  expect(state.bills.find((item) => item.id === saved.invoiceId)).toMatchObject({
    status: "PAID",
    paid: 1000,
  });

  // The day's closing page shows it, apart from sales.
  await page.setViewportSize(phone);
  await page.goto("/period-close?tab=daily");
  await expect(page.getByText("Extra money from customers", { exact: true })).toBeVisible();
  await shot("extra-closing");

  // The customer leaves the rest as a tip; it is shared out from the drawer.
  await mutate("settleOverpayment", {
    overpaymentId: saved.id,
    type: "TIP",
    customerConsent: true,
  });
  await page.goto("/payment-control?tab=overpayments");
  await page.getByRole("button", { name: "Staff tips", exact: true }).click();
  await shot("tips-owed");
  await page.getByRole("button", { name: "Pay tips to staff", exact: true }).click();
  const tips = page.getByRole("dialog", { name: "Pay tips to staff" });
  const payButton = tips.getByRole("button", { name: /^Pay / });
  await expect(payButton).toBeDisabled();
  await tips.getByLabel("Amount to share", { exact: true }).fill("300");
  await tips.getByRole("button", { name: "Everyone", exact: true }).click();
  await expect(payButton).toBeEnabled();
  const shares = tips.getByLabel(/^Amount for /);
  expect(await shares.count()).toBeGreaterThan(1);
  await shot("tips-pay");
  // Changing one share splits the rest among the others.
  await shares.first().fill("50");
  await expect(payButton).toBeEnabled();
  await shares.first().fill("350");
  await expect(payButton).toBeDisabled();
  await shares.first().fill("50");
  const held = await heldNow();
  await payButton.click();
  await expect(tips).toBeHidden();
  await expect(page.getByText("KES 300.00 paid.", { exact: true })).toBeVisible();
  expect(await heldNow()).toBe(held - 30_000);
  const payout = (await read()).paymentOperations!.tipPayouts![0]!;
  expect(payout).toMatchObject({ amountMinor: 30_000, type: "CASH" });
  expect(payout.lines[0]!.amountMinor).toBe(5_000);
  expect(payout.lines.every((line) => line.amountMinor % 100 === 0)).toBe(true);
  await shot("tips-paid");
  await page.getByRole("list", { name: "Tip pay-outs" }).getByRole("button").first().click();
  await expect(
    page.getByRole("dialog", { name: /in tips/ }).getByRole("list", { name: "Who got it" }),
  ).toBeVisible();
  await shot("tips-detail");
  // Recorded by mistake: undone with a reason, the cash is back and the tips are owed again.
  const beforeUndo = await heldNow();
  const paidSheet = page.getByRole("dialog", { name: /in tips/ });
  await paidSheet.getByRole("button", { name: "Undo this pay-out", exact: true }).click();
  const undo = paidSheet.getByRole("button", { name: /^Undo .*300/ });
  await expect(undo).toBeDisabled();
  await paidSheet.getByLabel("Reason", { exact: true }).fill("Paid the wrong people");
  await shot("tips-undo");
  await undo.click();
  await expect(page.getByText(/300.* is owed to staff again/).first()).toBeVisible();
  expect(await heldNow()).toBe(beforeUndo + 30_000);
  await shot("tips-undone");
  await expect(page.getByRole("button", { name: "Pay tips to staff", exact: true })).toBeVisible();
  await page.setViewportSize(computer);
  await page.keyboard.press("Escape");
  await shot("tips-computer");
  await page.setViewportSize(phone);
  await page.goto("/period-close?tab=daily");
  await expect(page.getByText("Tips for staff", { exact: true })).toBeVisible();
  await shot("tips-closing");

  // A delivery app asks 1,120 for food of 1,000; the customer sends 1,200. Any app, by its name.
  const appCode = `APP_${randomUUID().slice(0, 6).toUpperCase()}`;
  await api("configuration/order-channels", {
    code: appCode,
    displayName: "Test Eats",
    channelType: "MARKETPLACE",
    useOnlinePrice: false,
    reason: "Browser test channel",
  });
  const appCustomer = `Achieng ${randomUUID().slice(0, 6)}`;
  const appNumber = randomUUID().slice(0, 5).toUpperCase();
  await mutate("upsertAndSendKitchen", {
    draft: {
      tenantId: fixture.tenantId,
      branchId: fixture.firstBranchId,
      branch: fixture.firstBranchId,
      customer: appCustomer,
      channel: appCode,
      cashier: fixture.userId,
      lines: [
        {
          id: `line-${appNumber}`,
          productId: fixture.menuItemId,
          name: "Pilot meal",
          category: "MAIN MEALS",
          quantity: 1,
          unitPrice: 1000,
          productionStation: "MAIN",
        },
      ],
    },
    appOrder: { externalOrderId: appNumber, dueOnDeliveryMinor: 112_000 },
  });
  await page.goto("/invoices");
  const stillToCollect = async () =>
    Number(
      (
        await page
          .locator("dl > div")
          .filter({ has: page.getByText("Still to collect", { exact: true }) })
          .innerText()
      ).replace(/\D/g, ""),
    );
  await page.getByRole("button", { name: new RegExp(appCustomer) }).waitFor();
  await expect.poll(stillToCollect).toBeGreaterThanOrEqual(1120);
  const toCollectBefore = await stillToCollect();
  await page.getByRole("button", { name: new RegExp(appCustomer) }).click();
  await page
    .getByRole("dialog", { name: appCustomer })
    .getByRole("button", { name: "Collect", exact: true })
    .click();
  const collect = page.getByRole("dialog", { name: "Collect payment", exact: true });
  // A slip of the finger is refused in words, not a broken page.
  await collect.getByRole("button", { name: "M-Pesa", exact: true }).click();
  await collect.getByLabel("Amount received", { exact: true }).fill("1200.001");
  await collect.getByRole("button", { name: "Record payment", exact: true }).click();
  await expect(collect.getByRole("alert")).toContainText("Enter the amount received");
  await collect.getByLabel("Amount received", { exact: true }).fill("1200");
  await collect.getByRole("button", { name: "Cash", exact: true }).click();
  await collect.getByRole("button", { name: "Record payment", exact: true }).click();
  await expect(collect.getByRole("alert")).toContainText(/Give .*80.* change/);
  await collect.getByRole("button", { name: "M-Pesa", exact: true }).click();
  await expect(collect.getByRole("alert")).toBeHidden();
  await expect(collect.getByRole("status")).toContainText(/80.* more than Test Eats asked for/);
  await collect.getByLabel("Transaction reference", { exact: true }).fill("QX7");
  await shot("app-collect");
  await collect.getByRole("button", { name: "Record payment", exact: true }).click();
  await expect(collect).toBeHidden();
  await expect(
    page
      .getByText(new RegExp(`80.* is credit for ${appCustomer} .Test Eats ${appNumber}.`))
      .first(),
  ).toBeVisible();
  await expect.poll(stillToCollect).toBe(toCollectBefore - 1120);
  await shot("app-done");
  await page.goto("/payment-control?tab=overpayments");
  await page.getByRole("button", { name: "Customer credit", exact: true }).click();
  const appCredit = page.getByRole("button", { name: new RegExp(appCustomer) });
  await expect(appCredit).toContainText(`Test Eats ${appNumber}`);
  await appCredit.click();
  await expect(page.getByRole("dialog", { name: /still owed/ })).toContainText(
    `Test Eats ${appNumber}`,
  );
  await shot("app-credit");

  // The customer refuses the order: cancelling it sends the money back in the same step.
  await page.goto("/orders");
  await page.getByRole("button", { name: new RegExp(appCustomer) }).click();
  await page
    .getByRole("dialog", { name: appCustomer })
    .getByRole("button", { name: "Cancel order" })
    .click();
  const cancel = page.getByRole("dialog", { name: /^Cancel ORD-/ });
  await expect(cancel).toContainText(/already paid .*1,200.* Send it back first/);
  await cancel.getByLabel("Reason").fill("Customer refused it");
  const giveBack = cancel.getByRole("button", { name: /^Give back .*1,200.* and cancel$/ });
  await expect(giveBack).toBeDisabled();
  await cancel.getByLabel("Code of the money sent back").fill("RV9");
  await shot("app-cancel");
  await giveBack.click();
  await expect(cancel).toBeHidden();
  await expect(page.getByText(/cancelled\. .*1,200.* given back to the customer/)).toBeVisible();

  // The same food typed again under a slightly different number is asked about once.
  await page.setViewportSize(computer);
  const place = async (number: string) => {
    await page.goto("/pos");
    await page.getByRole("button", { name: "Test Eats", exact: true }).click();
    await page.getByPlaceholder("Search dishes or scan barcode").fill("Pilot meal");
    await page.getByRole("button", { name: "Add Pilot meal to order", exact: true }).click();
    await page.getByLabel("Test Eats order number").fill(number);
    await page.getByRole("button", { name: "Place Order", exact: true }).click();
  };
  const typed = randomUUID().slice(0, 4).toUpperCase();
  const numberBox = page.getByLabel("Test Eats order number");
  await place(`${typed}1`);
  await expect(numberBox).toHaveValue("");
  await place(`${typed}2`);
  const question = page.getByText(new RegExp(`Same food as Test Eats ${typed}1`)).first();
  await expect(question).toBeVisible();
  await shot("app-similar");
  await page.setViewportSize(phone);
  await shot("app-similar-phone");
  await page.setViewportSize(computer);
  await expect(numberBox).toHaveValue(`${typed}2`);
  await page.getByRole("button", { name: "Place Order", exact: true }).click();
  await expect(numberBox).toHaveValue("");

  // Food that went out before anyone typed it in: its real time, and no kitchen ticket.
  const clock = (at: number) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Nairobi",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(at);
  const earlier = clock(Date.now() - 2 * 60_000);
  await page.getByRole("button", { name: "Test Eats", exact: true }).click();
  await page.getByPlaceholder("Search dishes or scan barcode").fill("Pilot meal");
  await page.getByRole("button", { name: "Add Pilot meal to order", exact: true }).click();
  await page.getByRole("button", { name: "Add Pilot meal to order", exact: true }).click();
  await numberBox.fill(`${typed}3`);
  await page.getByLabel("Food already served").check();
  const save = page.getByRole("button", { name: "Save order", exact: true });
  await save.click();
  await expect(page.getByText("Enter the time they ordered").first()).toBeVisible();
  await page.getByLabel("Customer ordered at").fill(earlier);
  await page.getByLabel("Customer ordered at").scrollIntoViewIfNeeded();
  await shot("order-already-served");
  await save.click();
  await expect(page.getByText(/served, no kitchen ticket/).first()).toBeVisible();
  await expect(page.getByLabel("Food already served")).toHaveCount(0);

  // Handed over right after it was typed in: the page asks when they really ordered.
  await place(`${typed}4`);
  await page.getByRole("button", { name: "Place Order", exact: true }).click();
  await expect(numberBox).toHaveValue("");
  await page.goto("/orders");
  await page.setViewportSize(phone);
  await page
    .getByRole("button", { name: /Test Eats/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Handed to rider", exact: true }).click();
  const asking = page.getByRole("dialog", { name: "When did they order?" });
  await expect(asking).toContainText("already handed over");
  await expect(asking.getByRole("button", { name: "Just now" })).toBeVisible();
  await asking.getByLabel("Customer ordered at").fill(earlier);
  await shot("order-time-question");
  await asking.getByRole("button", { name: "Save time" }).click();
  await expect(asking).toBeHidden();
  await expect(page.getByText(new RegExp(`now shows ${earlier}`)).first()).toBeVisible();
  await page.setViewportSize(computer);
});
