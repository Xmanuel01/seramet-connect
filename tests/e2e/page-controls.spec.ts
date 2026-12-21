import { expect, test } from "@playwright/test";
import { fixture } from "./pos-stability-helpers";

const managerHeaders = () => ({
  authorization: "Bearer " + fixture.managerAccessToken,
  "x-seramet-tenant-id": fixture.tenantId,
  "x-seramet-branch-id": fixture.firstBranchId,
});

test.beforeEach(async ({ page, baseURL }) => {
  if (
    baseURL !== "http://127.0.0.1:4173" ||
    process.env.SERAMET_E2E !== "true" ||
    !/^e2e-[a-f0-9-]+$/.test(fixture.tenantId)
  )
    throw new Error("Disposable loopback fixture only");
  await page.route(baseURL + "/api/seramet/**", (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        ...managerHeaders(),
      },
    }),
  );
  await page.goto("/login?account=1");
  await page.evaluate(
    ({ tenantId, branchId }) => {
      sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
      localStorage.setItem("seramet.session.tenant-id", tenantId);
      localStorage.setItem(
        "seramet.session.branch-scope.v2",
        JSON.stringify({ type: "BRANCH", branchId }),
      );
    },
    { tenantId: fixture.tenantId, branchId: fixture.firstBranchId },
  );
});

test("dashboard and purchasing actions navigate without nested disabled buttons", async ({
  page,
}) => {
  test.setTimeout(180000);
  const follow = async (name: string, destination: string) => {
    const link = page.getByRole("link", { name, exact: true }).filter({ visible: true }).last();
    await expect(link).toBeVisible();
    await expect(link.locator("button")).toHaveCount(0);
    await link.click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(destination);
    await expect(page.locator("main")).toBeVisible();
    await expect(page.getByText("This page didn't load", { exact: true })).toHaveCount(0);
  };
  await page.goto("/");
  await follow("Open POS", "/pos");
  await page.goto("/payables");
  await follow("Enter a bill", "/supplier-bills");
  await follow("Receiving", "/receiving");
  await page.goto("/suppliers");
  await page.getByRole("tab", { name: "Performance", exact: true }).click();
  await follow("Supplier bills", "/supplier-bills");
});

test("category table opens Columns, toggles a column and respects page boundaries", async ({
  page,
}) => {
  await page.goto("/categories");
  const columns = page.getByRole("button", { name: "Columns", exact: true });
  const code = page.getByRole("columnheader", { name: "Code", exact: true });
  await expect(code).toBeVisible();
  await columns.click();
  await page.getByRole("menuitemcheckbox", { name: "Code", exact: true }).click();
  await expect(code).toHaveCount(0);
  await page.keyboard.press("Escape");
  await columns.click();
  await page.getByRole("menuitemcheckbox", { name: "Code", exact: true }).click();
  await expect(code).toBeVisible();
  await page.getByPlaceholder("Search table").fill("no-results-" + fixture.tenantId);
  for (const name of ["Previous", "Next", "Export"])
    await expect(page.getByRole("button", { name, exact: true })).toBeDisabled();
});

test("unmatched payments remain selectable beyond 100 rows on desktop and mobile", async ({
  page,
}) => {
  let mutations = 0;
  await page.route("**/api/seramet/transactions/mutate", (route) => {
    mutations++;
    return route.abort();
  });
  // Exercise the list with a large read fixture. Never post synthetic payments.
  await page.route(/\/api\/seramet\/transactions(?:\?.*)?$/, async (route) => {
    const response = await route.fetch({
      headers: { ...route.request().headers(), ...managerHeaders() },
    });
    const body = await response.json();
    const stamp = new Date().toISOString();
    body.state.paymentOperations.transactions = Array.from({ length: 102 }, (_, i) => ({
      id: "TEST-PAY-" + (i + 1),
      tenantId: fixture.tenantId,
      branchId: fixture.firstBranchId,
      paymentMethodId: "test",
      direction: "COLLECTION",
      amountMinor: 15000,
      unallocatedAmountMinor: 15000,
      currency: "KES",
      status: "UNVERIFIED",
      merchantReference: "TEST-REF-" + i,
      occurredAt: stamp,
      createdAt: stamp,
      createdBy: "test",
      metadata: {},
    }));
    body.state.paymentOperations.matches = [15000, 5000].map((amountMinor, i) => ({
      id: "TEST-MATCH-" + i,
      tenantId: fixture.tenantId,
      branchId: fixture.firstBranchId,
      status: "APPROVED",
      leftType: "PAYMENT_TRANSACTION",
      leftId: "TEST-PAY-" + (102 - i),
      rightType: "BANK_TRANSACTION",
      rightId: "TEST-BANK-" + i,
      amountMinor,
    }));
    body.state.paymentOperations.bankTransactions = [
      {
        id: "TEST-BANK-1",
        tenantId: fixture.tenantId,
        branchId: fixture.firstBranchId,
        amountMinor: 12000,
        currency: "KES",
        status: "PARTIAL",
        externalTransactionId: "BANK-1",
      },
    ];
    await route.fulfill({ response, json: body });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/payment-control");
  await page.getByRole("button", { name: /^Unmatched/ }).click();
  await page.getByRole("button", { name: "Show more payments (100 of 101)" }).click();
  const selected = page.getByRole("combobox", { name: "Payment to match", exact: true });
  await page.getByRole("button", { name: "TEST-PAY-101", exact: true }).press("Enter");
  await expect(selected).toHaveValue("TEST-PAY-101");
  await expect(selected.locator("option:checked")).toContainText("100.00 remaining");
  await expect(selected.locator('option[value="TEST-PAY-102"]')).toHaveCount(0);
  const bank = page.getByLabel("Bank transaction to match");
  await bank.selectOption("TEST-BANK-1");
  await expect(page.getByText(/Amount to match:/)).toContainText("70.00");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /^TEST-PAY-100/ }).click();
  await expect(selected).toHaveValue("TEST-PAY-100");
  await expect(bank).toHaveValue("");
  await expect(page.getByRole("button", { name: "Match", exact: true })).toBeDisabled();
  await page.getByPlaceholder("Search reference or transaction").fill("missing-reference");
  await expect(page.getByText("No payments match these filters.")).toBeVisible();
  await expect(selected).toHaveValue("");
  await page.getByLabel("Payment business date").fill("2020-01-01");
  await expect(page.getByRole("button", { name: "Match payments", exact: true })).toBeDisabled();
  expect(mutations).toBe(0);
});
