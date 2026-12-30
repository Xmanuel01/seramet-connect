import { test, expect, type BrowserContext, type Page } from "./fixtures";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { fixture } from "./pos-stability-helpers";
import { invoiceDisplayName } from "../../src/lib/invoice-split";
import { printBridgeConfigStorageKey } from "../../src/lib/print-bridge-client-config";
import type { TransactionState } from "../../src/lib/transaction-engine";

test.beforeAll(() => {
  if (
    process.env.CI !== "true" ||
    process.env.SERAMET_E2E !== "true" ||
    process.env.SERAMET_E2E_BASE_URL ||
    !/^e2e-[a-f0-9-]+$/.test(fixture.tenantId)
  )
    throw new Error("Disposable loopback invoice acceptance only");
});

const headers = {
  authorization: `Bearer ${fixture.managerAccessToken}`,
  "x-seramet-tenant-id": fixture.tenantId,
  "x-seramet-branch-id": fixture.firstBranchId,
};

async function signIn(context: BrowserContext, page: Page) {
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
}

for (const multiple of [false, true]) {
  test(`custom ${multiple ? "multiple-person phone" : "two-person desktop"} invoice split is confirmed once and preserves failed drafts`, async ({
    context,
    page,
  }) => {
    await signIn(context, page);
    const api = async (path: string, data?: unknown) => {
      const response = await context.request.fetch(`/api/seramet/${path}`, {
        headers,
        method: data === undefined ? "GET" : "POST",
        data,
      });
      expect(response.ok(), `${path} HTTP ${response.status()}`).toBe(true);
      return response.json();
    };
    const snapshot = () =>
      api("transactions") as Promise<{ revision: number; state: TransactionState }>;
    const mutate = async (action: string, payload: unknown) =>
      api("transactions/mutate", {
        action,
        payload,
        expectedRevision: (await snapshot()).revision,
        idempotencyKey: randomUUID(),
      });
    const customer = randomUUID();
    await mutate("upsertAndSendKitchen", {
      draft: {
        tenantId: fixture.tenantId,
        branchId: fixture.firstBranchId,
        branch: fixture.firstBranchId,
        customer,
        channel: "DINE_IN",
        cashier: fixture.userId,
        lines: [
          {
            id: randomUUID(),
            productId: fixture.menuItemId,
            name: "Pilot meal",
            category: "MAIN_MEALS",
            quantity: 1,
            unitPrice: 1000,
            productionStation: "MAIN",
          },
        ],
      },
    });
    let current = await snapshot();
    const order = current.state.orders.find((item) => item.customer === customer)!;
    expect(order).toBeTruthy();
    await mutate("prepareInvoiceForPayment", { orderId: order.id });
    current = await snapshot();
    const invoice = current.state.bills.find((item) => item.orderIds.includes(order.id))!;
    const untouched = current.state.bills.filter((item) => item.id !== invoice.id);
    const amount = invoice.total;
    expect(amount).toBeGreaterThan(550);
    if (multiple) await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/invoices");
    // On a phone the whole line is the button, named by number, customer and amount.
    const invoiceLine = (id: string) =>
      page.getByRole("button", {
        name: multiple
          ? new RegExp(`^${invoiceDisplayName(id).replace(/[^\w-]/g, "\\$&")}(,|$)`)
          : invoiceDisplayName(id),
        exact: true,
      });
    const invoiceButton = invoiceLine(invoice.id);
    await expect(invoiceButton).toBeVisible();
    await expect(page.getByText("Delivery log", { exact: true })).toHaveCount(0);
    await invoiceButton.click();
    const chosen = multiple
      ? page.getByRole("dialog", { name: customer })
      : page.getByRole("complementary", { name: "Selected invoice" });
    for (const action of ["Settle", "Print bill", "Download PDF", "Email", "WhatsApp"])
      await expect(chosen.getByRole("button", { name: action, exact: true })).toBeVisible();
    await chosen.getByRole("button", { name: "Split bill", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `Split ${invoiceDisplayName(invoice.id)}` });
    await expect(dialog).toBeVisible();
    expect((await snapshot()).state.bills.find((item) => item.id === invoice.id)?.status).toBe(
      "OPEN",
    );
    await expect(dialog.getByLabel("Person 1 amount")).toHaveValue("");
    await dialog.getByLabel("Person 1 amount").fill("90071992547409.91");
    await dialog.getByLabel("Person 2 amount").fill("90071992547409.91");
    await expect(dialog.getByText(/Amount exceeds supported range/)).toBeVisible();
    if (multiple) await dialog.getByRole("radio", { name: "Multiple people" }).check();
    await dialog.getByLabel("Person 1 amount").fill(multiple ? "200" : "400");
    await dialog.getByLabel("Person 2 amount").fill(String(amount));
    const confirm = dialog.getByRole("button", { name: "Confirm split", exact: true });
    await expect(confirm).toBeDisabled();
    await expect(dialog.getByText(/Over by:/)).toBeVisible();
    await dialog.getByLabel("Person 2 amount").fill(multiple ? "300" : String(amount - 400));
    if (multiple) {
      await dialog.getByLabel("Person 3 amount").fill("50");
      await expect(confirm).toBeDisabled();
      await dialog.getByRole("button", { name: "Add person", exact: true }).click();
      await dialog.getByLabel("Person 4 amount").fill(String(amount - 550));
    }
    await expect(confirm).toBeEnabled();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await mkdir(".seramet/invoice-split-acceptance", { recursive: true });
    await page.screenshot({
      path: `.seramet/invoice-split-acceptance/${multiple ? "phone" : "desktop"}.png`,
      fullPage: true,
    });
    let attempts = 0;
    await page.route("**/api/seramet/transactions/mutate", async (route) => {
      if (route.request().postDataJSON().action !== "splitBill") return route.fallback();
      attempts++;
      if (attempts === 1)
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "Disposable unavailable response" }),
        });
      await route.fallback();
    });
    await confirm.click();
    await expect(confirm).toBeEnabled();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(dialog.getByLabel("Person 1 amount")).toHaveValue(multiple ? "200" : "400");
    expect((await snapshot()).state.bills.find((item) => item.id === invoice.id)?.status).toBe(
      "OPEN",
    );
    await confirm.dblclick();
    await expect(dialog).toBeHidden();
    const after = (await snapshot()).state;
    expect(after.bills.find((item) => item.id === invoice.id)?.status).toBe("SPLIT");
    const children = after.bills.filter((item) => item.splitFromBillId === invoice.id);
    expect(children).toHaveLength(multiple ? 4 : 2);
    expect(children.reduce((sum, item) => sum + Math.round(item.total * 100), 0)).toBe(
      Math.round(amount * 100),
    );
    expect(after.bills.filter((item) => untouched.some((before) => before.id === item.id))).toEqual(
      untouched,
    );
    expect(attempts).toBe(2);
    await page.reload();
    for (const child of children) await expect(invoiceLine(child.id)).toBeVisible();

    if (!multiple) {
      // Recombine the two disposable children; the same success banner is used for cash collection.
      for (const child of children)
        await page
          .getByRole("checkbox", { name: `Select ${invoiceDisplayName(child.id)}` })
          .check();
      await page.getByRole("button", { name: "Merge into one", exact: true }).click();
      const merge = page.getByRole("dialog", { name: "Merge 2 invoices into one" });
      await merge.getByRole("button", { name: "Customer asked for one bill" }).click();
      await merge.getByRole("button", { name: "Merge invoices", exact: true }).click();
      const notice = page.locator('[role="status"]').filter({ hasText: "Merged 2 invoices." });
      await expect(notice).toBeVisible();

      await expect(page.getByText(/^\d+ selected$/)).toHaveCount(0);
      await expect(notice).toHaveCount(0, { timeout: 7000 });
    } else {
      // Merging works from a phone too: pick two invoices from their own actions.
      for (const child of children.slice(0, 2)) {
        await invoiceLine(child.id).click();
        await page.getByRole("button", { name: "Pick to merge", exact: true }).click();
      }
      await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Merge into one", exact: true })).toBeEnabled();
      await page.getByRole("button", { name: "Clear selection", exact: true }).click();
    }
  });
}

test("saved enrolled bridge auto-discovers Windows printers without creating routes or printing", async ({
  context,
  page,
}) => {
  await signIn(context, page);
  let discoveries = 0;
  let completedDiscoveries = 0;
  page.on("response", (response) => {
    if (response.url() === "http://127.0.0.1:48777/printers" && response.status() === 200)
      completedDiscoveries++;
  });
  let writes = 0;
  await page.route("**/api/seramet/printing/**", async (route) => {
    if (route.request().method() === "POST") writes++;
    await route.fallback();
  });
  const token = randomUUID() + randomUUID();
  await page.evaluate(
    ({ token, key }) =>
      localStorage.setItem(
        key,
        JSON.stringify({ enabled: true, endpoint: "http://127.0.0.1:48777", token }),
      ),
    { token, key: printBridgeConfigStorageKey },
  );
  await page.route("http://127.0.0.1:48777/printers", (route) => {
    expect(route.request().headers().authorization).toBe(`Bearer ${token}`);
    discoveries++;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        bridgeId: "disposable-bridge",
        tenantId: fixture.tenantId,
        branchId: fixture.firstBranchId,
        printers: [
          {
            name: "Disposable Thermal Printer",
            driver: "Disposable Windows driver",
            physicalStatus: "UNKNOWN",
          },
        ],
      }),
    });
  });
  await page.goto("/seramet-printers");
  await expect(page.getByText("Disposable Thermal Printer", { exact: true })).toBeVisible();
  // Initial scope hydration may cancel its first request; only the live scope completes.
  expect(completedDiscoveries).toBe(1);
  expect(discoveries).toBeLessThanOrEqual(2);
  expect(writes).toBe(0);
  await page.getByRole("button", { name: "Set up this printer", exact: true }).click();
  await expect(page.getByLabel("Windows printer name")).toHaveValue("Disposable Thermal Printer");
  await expect(page.getByLabel("Print bridge ID")).toHaveValue("disposable-bridge");
  expect(writes).toBe(0);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.route("http://127.0.0.1:48777/printers", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        bridgeId: "disposable-bridge",
        tenantId: fixture.tenantId,
        branchId: fixture.secondBranchId,
        printers: [{ name: "Other branch printer", driver: "Windows", physicalStatus: "UNKNOWN" }],
      }),
    }),
  );
  await page.getByRole("button", { name: "Find printers on this computer", exact: true }).click();
  await expect(
    page.getByText("This computer is set up for a different restaurant or branch.", {
      exact: false,
    }),
  ).toBeVisible();
  await expect(page.getByText("Other branch printer", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Disposable Thermal Printer", { exact: true })).toHaveCount(0);
  expect(writes).toBe(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});

test("Connect this PC pairs the local bridge with a server enrollment and detects its printers", async ({
  context,
  page,
}) => {
  await signIn(context, page);
  let paired: { bridgeId: string; token: string; authorizationEndpoint: string } | null = null;
  await page.route("http://127.0.0.1:48777/health", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(
        paired
          ? {
              ok: true,
              paired: true,
              machineName: "FRONT DESK",
              version: "3.1.0",
              bridgeId: paired.bridgeId,
            }
          : { ok: true, paired: false, machineName: "FRONT DESK", version: "3.1.0" },
      ),
    }),
  );
  await page.route("http://127.0.0.1:48777/pair", (route) => {
    const body = route.request().postDataJSON();
    expect(route.request().headers().authorization).toBeUndefined();
    expect(body.tenantId).toBe(fixture.tenantId);
    expect(body.branchId).toBe(fixture.firstBranchId);
    paired = body;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ paired: true, bridgeId: body.bridgeId, machineName: "FRONT DESK" }),
    });
  });
  await page.route("http://127.0.0.1:48777/printers", (route) => {
    expect(route.request().headers().authorization).toBe(`Bearer ${paired?.token}`);
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        bridgeId: paired?.bridgeId,
        tenantId: fixture.tenantId,
        branchId: fixture.firstBranchId,
        printers: [{ name: "Front Desk Thermal", driver: "Generic / Text Only" }],
      }),
    });
  });
  await page.goto("/seramet-printers");
  const thisPc = page.getByRole("region", { name: "This computer" });
  await expect(thisPc).toContainText("The Seramet Print Bridge is installed on FRONT DESK");
  const enrollmentResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/seramet/printing/enrollment") && response.status() === 200,
  );
  await thisPc.getByRole("button", { name: "Connect this PC", exact: true }).click();
  const enrollment = await (await enrollmentResponse).json();
  await expect(page.getByText("Front Desk Thermal", { exact: true })).toBeVisible();
  await expect(thisPc).toContainText("FRONT DESK is ready to print");
  expect(paired!.bridgeId).toMatch(/^front-desk-[0-9a-f]{12}$/);
  expect(enrollment.bridgeId).toBe(paired!.bridgeId);
  expect((paired as unknown as { signingKey: string }).signingKey).toBe(enrollment.signingKey);
  expect(paired!.token).toMatch(/^[0-9a-f]{64}$/);
  expect(paired!.authorizationEndpoint).toBe(
    `${new URL(page.url()).origin}/api/seramet/printing/consume`,
  );
  const stored = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key) ?? "null"),
    printBridgeConfigStorageKey,
  );
  expect(stored).toEqual({
    enabled: true,
    endpoint: "http://127.0.0.1:48777",
    token: paired!.token,
  });
  await page.getByRole("button", { name: "Set up this printer", exact: true }).click();
  await expect(page.getByLabel("Print bridge ID")).toHaveValue(paired!.bridgeId);
  await expect(page.getByLabel("Windows printer name")).toHaveValue("Front Desk Thermal");
});
