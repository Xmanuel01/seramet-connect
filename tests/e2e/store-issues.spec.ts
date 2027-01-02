import { test, expect, type BrowserContext, type Page } from "./fixtures";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fixture } from "./pos-stability-helpers";

// Disposable local acceptance for store issues: a chef asks for items, the manager approves and
// issues them, stock and the COGS ledger move once; a chef records items taken, the manager
// rejects it and the stock comes back.
const suffix = randomUUID().slice(0, 8).toUpperCase();
const warehouseId = `e2e-store-${suffix}`;
const itemId = `e2e-item-flour-${suffix}`;
const KG = 1_000_000;

test.beforeAll(() => {
  if (
    process.env.CI !== "true" ||
    process.env.SERAMET_E2E !== "true" ||
    process.env.SERAMET_E2E_BASE_URL ||
    !/^e2e-[a-f0-9-]+$/.test(fixture.tenantId)
  )
    throw new Error("Disposable loopback store issue acceptance only");
  const db = new DatabaseSync(resolve(".seramet", "development.sqlite"));
  // This disposable fixture shares SQLite with the running Worker. Wait for a short
  // concurrent write to finish instead of failing immediately with SQLITE_BUSY.
  db.exec("PRAGMA busy_timeout = 5000");
  try {
    const t = fixture.tenantId;
    const stamp = new Date().toISOString();
    for (const [id, type] of [
      ["inventory", "ASSET"],
      ["cogs", "COGS"],
      ["waste", "EXPENSE"],
      ["variance", "EXPENSE"],
      ["payable", "LIABILITY"],
      ["opening", "EQUITY"],
    ])
      db.prepare(
        `INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json)
         VALUES (?,?,?,?,?,'KES',1,'{}') ON CONFLICT DO NOTHING`,
      ).run(t, `e2e-si-${id}`, `SI-${id.toUpperCase()}`, `Store issue ${id}`, type);
    db.prepare(
      `INSERT INTO inventory_account_mappings
        (tenant_id,id,inventory_account_id,opening_balance_account_id,accounts_payable_account_id,
         cogs_account_id,wastage_account_id,variance_account_id,accounting_mode,active,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,'PERPETUAL',1,?,?) ON CONFLICT DO NOTHING`,
    ).run(
      t,
      "e2e-si-mapping",
      "e2e-si-inventory",
      "e2e-si-opening",
      "e2e-si-payable",
      "e2e-si-cogs",
      "e2e-si-waste",
      "e2e-si-variance",
      stamp,
      stamp,
    );
    db.prepare(
      `INSERT INTO warehouses (tenant_id,id,branch_id,code,name,active,payload_json,location_type,created_at,updated_at)
       VALUES (?,?,?,?,?,1,'{}','MAIN',?,?)`,
    ).run(
      t,
      warehouseId,
      fixture.firstBranchId,
      `SI-${suffix}`,
      `Dry store ${suffix}`,
      stamp,
      stamp,
    );
    const unit = db
      .prepare(`SELECT id FROM unit_definitions WHERE tenant_id=? AND symbol='kg' LIMIT 1`)
      .get(t) as { id: string } | undefined;
    const unitId = unit?.id ?? `e2e-unit-kg-${suffix}`;
    if (!unit)
      db.prepare(
        `INSERT INTO unit_definitions (tenant_id,id,code,name,symbol,dimension,base_scale_numerator,base_scale_denominator,active,created_at,updated_at)
         VALUES (?,?,?,?,?,'MASS',1,1,1,?,?)`,
      ).run(t, unitId, `KG-${suffix}`, "Kilogram", "kg", stamp, stamp);
    db.prepare(
      `INSERT INTO inventory_items (tenant_id,id,sku,name,unit,active,payload_json,code,base_unit_id,purchase_unit_id,default_warehouse_id)
       VALUES (?,?,?,?,'kg',1,'{}',?,?,?,?)`,
    ).run(
      t,
      itemId,
      `FLOUR-${suffix}`,
      `Flour ${suffix}`,
      `FLOUR-${suffix}`,
      unitId,
      unitId,
      warehouseId,
    );
    // 20 kg at 150.00/kg.
    db.prepare(
      `INSERT INTO inventory_movements
        (tenant_id,id,branch_id,warehouse_id,item_id,movement_type,quantity_minor,source_type,source_id,
         idempotency_key,correlation_id,payload_json,created_at,unit_cost_minor,total_cost_minor,
         business_date,occurred_at,actor_id,negative_override)
       VALUES (?,?,?,?,?,'OPENING',?,'OPENING',?,?,?,'{}',?,15000,300000,?,?,'system:e2e',0)`,
    ).run(
      t,
      `e2e-si-opening-${suffix}`,
      fixture.firstBranchId,
      warehouseId,
      itemId,
      20 * KG,
      `e2e-si-opening-${suffix}`,
      `e2e-si-opening-${suffix}`,
      randomUUID(),
      stamp,
      stamp.slice(0, 10),
      stamp,
    );
  } finally {
    db.close();
  }
});

function onHand() {
  const db = new DatabaseSync(resolve(".seramet", "development.sqlite"));
  // This disposable fixture shares SQLite with the running Worker. Wait for a short
  // concurrent write to finish instead of failing immediately with SQLITE_BUSY.
  db.exec("PRAGMA busy_timeout = 5000");
  try {
    return db
      .prepare(
        `SELECT quantity_minor FROM inventory_balances WHERE tenant_id=? AND warehouse_id=? AND item_id=?`,
      )
      .get(fixture.tenantId, warehouseId, itemId) as { quantity_minor: number };
  } finally {
    db.close();
  }
}

function cogs() {
  const db = new DatabaseSync(resolve(".seramet", "development.sqlite"));
  // This disposable fixture shares SQLite with the running Worker. Wait for a short
  // concurrent write to finish instead of failing immediately with SQLITE_BUSY.
  db.exec("PRAGMA busy_timeout = 5000");
  try {
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(debit_minor-credit_minor),0) AS balance FROM journal_lines
          WHERE tenant_id=? AND account_id='e2e-si-cogs'`,
      )
      .get(fixture.tenantId) as { balance: number };
    return Number(row.balance);
  } finally {
    db.close();
  }
}

async function signInAs(context: BrowserContext, page: Page, token: string, userId: string) {
  await context.route("**/api/seramet/**", (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        authorization: `Bearer ${token}`,
        "x-seramet-tenant-id": fixture.tenantId,
        "x-seramet-branch-id": fixture.firstBranchId,
      },
    }),
  );
  await page.goto("/login?account=1");
  await page.evaluate(
    ({ f, user }) => {
      sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
      localStorage.setItem("seramet.session.tenant-id", f.tenantId);
      localStorage.setItem("seramet.session.user-id", user);
      localStorage.setItem(
        "seramet.session.branch-scope.v2",
        JSON.stringify({ type: "BRANCH", branchId: f.firstBranchId }),
      );
    },
    { f: fixture, user: userId },
  );
}

async function fillIssueForm(page: Page, quantity: string, reason: string) {
  await page.getByLabel("From", { exact: true }).selectOption({ label: `Dry store ${suffix}` });
  await page.getByLabel("For", { exact: true }).selectOption({ label: "Kitchen" });
  await page.getByLabel("Why?").fill(reason);
  await page.getByRole("combobox", { name: "Item 1" }).selectOption({ value: itemId });
  await page.getByLabel("Amount 1").fill(quantity);
}

test("a chef requests items, the manager issues them and stock and COGS move once", async ({
  browser,
}) => {
  const chef = fixture.staff.chef as { id: string; token: string };
  const chefContext = await browser.newContext();
  const chefPage = await chefContext.newPage();
  await signInAs(chefContext, chefPage, chef.token, chef.id);
  await chefPage.goto("/store-issues");
  await chefPage.getByRole("button", { name: "Ask for items", exact: true }).click();
  await fillIssueForm(chefPage, "4", `Bread ${suffix}`);
  await chefPage.getByRole("button", { name: "Send", exact: true }).click();
  await expect(
    chefPage.getByText("Sent. Stock goes down when the items are handed over."),
  ).toBeVisible();
  const chefRow = chefPage.getByRole("row", { name: new RegExp(`Bread ${suffix}`) });
  await expect(chefRow.getByText("To approve")).toBeVisible();
  // A chef cannot approve or issue.
  await chefRow.click();
  const chefChoice = chefPage.getByRole("complementary", { name: "Selected issue" });
  await expect(chefChoice.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  await expect(chefChoice.getByRole("button", { name: /Hand over|Approve/ })).toHaveCount(0);
  expect(onHand().quantity_minor).toBe(20 * KG);
  await chefContext.close();

  const managerContext = await browser.newContext();
  const page = await managerContext.newPage();
  await signInAs(managerContext, page, fixture.managerAccessToken, fixture.userId);
  const cogsBefore = cogs();
  await page.goto("/store-issues");
  const row = page.getByRole("row", { name: new RegExp(`Bread ${suffix}`) });
  await row.click();
  const chosen = page.getByRole("complementary", { name: "Selected issue" });
  await chosen.getByRole("button", { name: "Hand over", exact: true }).click();
  // A refusal shows inside the pop-up, and what was typed stays.
  const refuse = "**/api/seramet/inventory/store-issues/*/**";
  await page.route(refuse, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 409,
          json: { ok: false, message: "Not enough flour in the store" },
        })
      : route.fallback(),
  );
  await page.getByLabel(`Flour ${suffix} quantity`).fill("3");
  await page.getByRole("dialog").getByRole("button", { name: "Hand over", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveText(
    "Not enough flour in the store",
  );
  await expect(page.getByLabel(`Flour ${suffix} quantity`)).toHaveValue("3");
  await page.unroute(refuse);
  await page.getByRole("dialog").getByRole("button", { name: "Hand over", exact: true }).click();
  await expect(page.getByText("Handed over. Stock is updated.")).toBeVisible();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(
    page.getByRole("row", { name: new RegExp(`Bread ${suffix}`) }).getByText("Given out"),
  ).toBeVisible();
  // 3 kg x 150.00 = 450.00
  expect(onHand().quantity_minor).toBe(17 * KG);
  expect(cogs() - cogsBefore).toBe(45_000);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: "test-results/store-issues-history-mobile.png", fullPage: true });
  await managerContext.close();
});

test("a chef records items taken; rejecting it on review puts the stock back", async ({
  browser,
}) => {
  const chef = fixture.staff.chef as { id: string; token: string };
  const chefContext = await browser.newContext();
  const chefPage = await chefContext.newPage();
  await signInAs(chefContext, chefPage, chef.token, chef.id);
  const before = onHand().quantity_minor;
  await chefPage.goto("/store-issues");
  await chefPage.getByRole("button", { name: "Already taken", exact: true }).click();
  await fillIssueForm(chefPage, "2", `Taken ${suffix}`);
  await chefPage.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
  await expect(chefPage.getByText("Recorded. Stock has gone down")).toBeVisible();
  expect(onHand().quantity_minor).toBe(before - 2 * KG);
  await chefContext.close();

  const managerContext = await browser.newContext();
  const page = await managerContext.newPage();
  await signInAs(managerContext, page, fixture.managerAccessToken, fixture.userId);
  await page.goto("/store-issues");
  const row = page.getByRole("row", { name: new RegExp(`Taken ${suffix}`) });
  await expect(row.getByText("To review")).toBeVisible();
  await row.click();
  await page
    .getByRole("complementary", { name: "Selected issue" })
    .getByRole("button", { name: "Reject", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("Not taken - counted again");
  await dialog.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(page.getByText("Rejected. The stock is back")).toBeVisible();
  expect(onHand().quantity_minor).toBe(before);
  await page.screenshot({ path: "test-results/store-issues-desktop.png", fullPage: true });
  await managerContext.close();
});

// Owner request, 30 Dec 2026: every page that mirrors Orders has the same short list.
test("buying, stock and customer pages are short lists that still do the work", async ({
  browser,
}, testInfo) => {
  test.setTimeout(300_000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await signInAs(context, page, fixture.managerAccessToken, fixture.userId);
  const api = async (path: string, data: unknown) => {
    const response = await context.request.post(`/api/seramet/${path}`, {
      headers: {
        authorization: `Bearer ${fixture.managerAccessToken}`,
        "x-seramet-tenant-id": fixture.tenantId,
        "x-seramet-branch-id": fixture.firstBranchId,
      },
      data,
    });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  const phone = { width: 390, height: 844 };
  const computer = { width: 1280, height: 900 };
  const both = async (name: string) => {
    await expect(
      page.getByRole("heading", { level: 1 }).or(page.getByRole("dialog")).first(),
    ).toBeVisible();
    for (const [size, viewport] of Object.entries({ phone, computer })) {
      await page.setViewportSize(viewport);
      await page.waitForTimeout(400);
      await page.screenshot({
        path: testInfo.outputPath(`${name}-${size}.png`),
        animations: "disabled",
      });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `${name} fits a ${size}`,
      ).toBe(true);
    }
  };
  const chosen = (one: string) => page.getByRole("complementary", { name: `Selected ${one}` });
  const row = (text: string | RegExp) => page.getByRole("row").filter({ hasText: text });

  const { warehouse: bar } = await api("inventory/warehouses", {
    branchId: fixture.firstBranchId,
    name: `Bar store ${suffix}`,
    code: `BAR-${suffix}`,
    locationType: "MAIN",
  });
  const { supplier } = await api("procurement/suppliers", {
    name: `Unga Mills ${suffix}`,
    code: `UM-${suffix}`,
    currency: "KES",
  });
  const db = new DatabaseSync(resolve(".seramet", "development.sqlite"));
  db.exec("PRAGMA busy_timeout = 5000");
  const unitId = (
    db
      .prepare("SELECT base_unit_id FROM inventory_items WHERE tenant_id=? AND id=?")
      .get(fixture.tenantId, itemId) as { base_unit_id: string }
  ).base_unit_id;
  // Transfers need the branch linked to its company.
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO legal_entities (tenant_id,id,code,legal_name,country_code,base_currency,status,created_by,created_at,updated_by,updated_at)
     VALUES (?,'e2e-si-company','E2E-SI','Pilot Company','KE','KES','ACTIVE','system:e2e',?,'system:e2e',?) ON CONFLICT DO NOTHING`,
  ).run(fixture.tenantId, now, now);
  db.prepare(
    `INSERT INTO enterprise_nodes (tenant_id,id,node_type,code,name,legal_entity_id,branch_id,status,effective_from,created_by,created_at,updated_by,updated_at)
     VALUES (?,'e2e-si-branch','BRANCH','E2E-SI-BRANCH','Pilot Branch A','e2e-si-company',?,'ACTIVE',?,'system:e2e',?,'system:e2e',?) ON CONFLICT DO NOTHING`,
  ).run(fixture.tenantId, fixture.firstBranchId, now, now, now);
  db.close();
  await api("procurement/requisitions", {
    branchId: fixture.firstBranchId,
    warehouseId,
    sourceType: "MANUAL_REQUEST",
    lines: [{ inventoryItemId: itemId, requestedQuantityMicro: 5 * KG, unitId }],
  });
  await api("procurement/purchase-orders", {
    branchId: fixture.firstBranchId,
    warehouseId,
    supplierId: supplier.id,
    currency: "KES",
    overReceiptPolicy: "REJECT_OVER_RECEIPT",
    lines: [
      {
        inventoryItemId: itemId,
        purchaseUnitId: unitId,
        quantityMicro: 10 * KG,
        unitPriceMinor: 15_000,
        taxMinor: 0,
        discountMinor: 0,
      },
    ],
  });

  await test.step("Stock requests", async () => {
    await page.goto("/requisitions");
    await expect(row(`Flour ${suffix}`)).toBeVisible();
    await both("stock-requests");
  });

  await test.step("Purchase orders: approve from the chosen order", async () => {
    await page.goto("/purchase-orders");
    await row(supplier.name).click();
    await both("purchase-orders");
    await chosen("order")
      .getByRole("button", { name: /^Approve/ })
      .click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill("Agreed price");
    await dialog.getByRole("button", { name: /^Approve/ }).click();
    await expect(row(supplier.name)).toContainText("Approved");
  });

  await test.step("Receiving: one short row per item, saved at the bottom", async () => {
    const before = onHand().quantity_minor;
    await page.setViewportSize(phone);
    await page.goto("/receiving");
    const box = page.getByLabel(`Flour ${suffix}, received now`);
    await expect(box).toBeVisible();
    await box.fill("10");
    await both("receiving");
    await page.setViewportSize(phone);
    await page.getByRole("button", { name: "Save delivery", exact: true }).last().click();
    await expect(page.getByText(/delivery saved/).first()).toBeVisible();
    expect(onHand().quantity_minor).toBe(before + 10 * KG);
  });

  await test.step("Supplier bills", async () => {
    await page.goto("/supplier-bills");
    await expect(page.getByRole("searchbox", { name: /^Search .*bills/ })).toBeVisible();
    await both("supplier-bills");
  });

  await test.step("Transfers: approve, send and receive from the chosen transfer", async () => {
    const before = onHand().quantity_minor;
    await api("inventory/transfers/request", {
      sourceBranchId: fixture.firstBranchId,
      sourceWarehouseId: warehouseId,
      destinationBranchId: fixture.firstBranchId,
      destinationWarehouseId: bar.id,
      idempotencyKey: randomUUID(),
      lines: [{ inventoryItemId: itemId, quantityMicro: 2 * KG }],
    });
    await page.setViewportSize(computer);
    await page.goto("/transfers");
    await row(bar.name).click();
    await expect(chosen("transfer")).toContainText(`Flour ${suffix}`);
    await both("transfers");
    await chosen("transfer").getByRole("button", { name: "Approve", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Approve transfer" })
      .getByRole("button", { name: "Approve", exact: true })
      .click();
    await chosen("transfer").getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText(/^Sent\./).first()).toBeVisible();
    expect(onHand().quantity_minor).toBe(before - 2 * KG);
    await chosen("transfer").getByRole("button", { name: "Receive", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(`Flour ${suffix}`);
    await both("transfer-receive");
    await dialog.getByRole("button", { name: "Save delivery", exact: true }).click();
    await expect(page.getByText(/^Received\./).first()).toBeVisible();
  });

  await test.step("Stock count: one short row per item with its box", async () => {
    await page.goto("/stock-count");
    await page.getByRole("button", { name: "Start count", exact: true }).click();
    const start = page.getByRole("dialog", { name: "Start a count" });
    await start.getByLabel("Store").selectOption(warehouseId);
    await start.getByRole("button", { name: "Start", exact: true }).click();
    await page.setViewportSize(phone);
    await page.getByLabel(`Flour ${suffix}, counted`).fill("1");
    await both("stock-count");
    await expect(
      page.getByRole("button", { name: "Send for approval", exact: true }),
    ).toBeInViewport({
      ratio: 1,
    });
    await page.getByRole("button", { name: "Save for later", exact: true }).click();
    await expect(page.getByText("Saved. You can finish it later.")).toBeVisible();
  });

  const { customer } = await api("crm/customers", {
    displayName: `Achieng ${suffix}`,
    createdSource: "OPERATOR",
  });

  await test.step("Vouchers", async () => {
    await api("crm/vouchers", {
      code: `TEA${suffix}`,
      name: `Free tea ${suffix}`,
      validFrom: new Date().toISOString(),
      branchIds: [],
      channels: [],
      itemIds: [],
      categoryCodes: [],
      minimumSpendMinor: 0,
      currency: "KES",
      discountType: "FIXED_MINOR",
      discountValue: 20_000,
      customerSpecific: false,
      singleUse: false,
      stackingPolicy: "BLOCK",
    });
    await page.goto("/vouchers");
    await page.setViewportSize(computer);
    await row(`Free tea ${suffix}`).click();
    await expect(chosen("voucher").getByRole("button", { name: "Give one out" })).toBeVisible();
    await both("vouchers");
  });

  await test.step("Gift cards", async () => {
    await page.goto("/gift-cards");
    await expect(page.getByText("Check a card's balance", { exact: true })).toBeVisible();
    await both("gift-cards");
  });

  await test.step("Feedback: mark as dealt with", async () => {
    const { categories } = await (
      await context.request.get("/api/seramet/crm/feedback/categories", {
        headers: {
          authorization: `Bearer ${fixture.managerAccessToken}`,
          "x-seramet-tenant-id": fixture.tenantId,
          "x-seramet-branch-id": fixture.firstBranchId,
        },
      })
    ).json();
    await api("crm/feedback", {
      branchId: fixture.firstBranchId,
      customerId: customer.id,
      categoryId: categories[0].id,
      surveyType: "GENERAL",
      rating: 4,
      comment: `Cold food ${suffix}`,
      source: "OPERATOR_ENTRY",
    });
    await page.goto("/feedback");
    await row(`Cold food ${suffix}`).click();
    await both("feedback");
    await chosen("comment").getByRole("button", { name: "Mark as dealt with" }).click();
    await expect(row(`Cold food ${suffix}`)).toContainText("Resolved");
  });

  await test.step("Privacy requests: removing details asks first", async () => {
    await api("crm/privacy", {
      customerId: customer.id,
      requestType: "ANONYMIZATION",
      requestReference: `PR-${suffix}`,
    });
    await page.goto("/privacy-requests");
    await row(customer.displayName ?? `Achieng ${suffix}`).click();
    await both("privacy");
    page.once("dialog", (dialog) => void dialog.dismiss());
    await chosen("request").getByRole("button", { name: "Remove their details" }).click();
    await expect(row(`Achieng ${suffix}`)).toBeVisible();
    page.once("dialog", (dialog) => void dialog.accept());
    await chosen("request").getByRole("button", { name: "Remove their details" }).click();
    await expect(page.getByText(/^Customer details removed/).first()).toBeVisible();
  });
  await context.close();
});
