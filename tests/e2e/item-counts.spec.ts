import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8"));

// Owner request, 31 Dec 2026: count portions in the kitchen and bought goods in Inventory, warn
// everyone when few are left, and stop selling at zero.
test("portions are counted, sold down, warned about and stopped at zero", async ({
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
  // After "Pilot meal" in the menu, which other tests expect to be the first item.
  const pot = `Wali maharagwe ${suffix}`;
  const plate = `${pot} plate`;
  const chapati = `${pot} na chapati`;
  const soda = `Soda ${suffix}`;
  const catalog = await api(`menu/catalog?branchId=${fixture.firstBranchId}`);
  for (const [index, name] of [plate, chapati, soda].entries())
    await api("setup/manual-menu-items", {
      branchId: fixture.firstBranchId,
      requestKey: randomUUID(),
      code: `COUNT_${index}_${suffix}`,
      name,
      categoryCode: catalog.items[0].category_code,
      basePrice: "300",
      currency: "KES",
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
  const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
  const sheet = page.getByRole("dialog");

  // The kitchen adds one pot that two dishes are served from, on a phone.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/portions");
  await page.getByRole("button", { name: "Add a dish", exact: true }).click();
  await sheet.getByRole("searchbox", { name: "Search the menu" }).fill(suffix);
  await sheet.getByRole("checkbox", { name: plate }).check();
  await sheet.getByRole("checkbox", { name: chapati }).check();
  await sheet.getByLabel("Name of the pot or dish").fill(pot);
  await sheet.getByLabel("Portions ready now").fill("4");
  await shot("portions-add-phone");
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
  const list = page.getByRole("list", { name: "Portions", exact: true });
  await expect(list.getByRole("button", { name: new RegExp(pot) })).toContainText("Low");
  const warnings = page.getByRole("log", { name: "Low stock warnings" });
  await expect(warnings).toContainText(`${pot} is running low: 4 left`);
  await shot("portions-low-phone");

  // More are portioned: no longer low.
  await list.getByRole("button", { name: new RegExp(pot) }).click();
  await sheet.getByLabel("More portions ready").fill("2");
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
  await expect(sheet.getByRole("status")).toHaveText("Saved.");
  await sheet.getByRole("button", { name: "Show history" }).click();
  await expect(sheet.getByRole("list", { name: "History" })).toContainText("+2");
  await shot("portions-detail-phone");
  await page.keyboard.press("Escape");
  await expect(list.getByRole("button", { name: new RegExp(pot) })).toContainText("6");
  await expect(warnings).not.toContainText(pot);

  // The till sells both dishes out of the same pot, and no more than are ready.
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto("/pos");
  await page.getByPlaceholder("Search dishes or scan barcode").fill(suffix);
  const add = (name: string) =>
    page.getByRole("button", { name: `Add ${name} to order`, exact: true });
  await expect(add(plate)).toBeVisible();
  for (let sold = 0; sold < 2; sold += 1) await add(plate).click();
  for (let sold = 0; sold < 4; sold += 1) await add(chapati).click();
  const more = page.getByRole("button", { name: `Add ${plate}`, exact: true });
  await expect(more).toBeDisabled();
  await page.getByRole("button", { name: "Place Order", exact: true }).click();
  await expect(warnings).toContainText(`${pot} is sold out`, { timeout: 20_000 });
  await expect(add(plate)).toHaveAttribute("aria-disabled", "true");
  await expect(add(chapati)).toContainText("Sold out");
  await expect(add(soda)).not.toContainText("Sold out");
  await shot("till-sold-out");

  // The warning never blocks the till, and the bell keeps it and shows every number.
  await expect(warnings).toBeVisible();
  expect(
    await warnings.evaluate((element) =>
      [...element.querySelectorAll("*")].every(
        (part) => getComputedStyle(part).pointerEvents === "none",
      ),
    ),
  ).toBe(true);
  await page.getByRole("button", { name: /notification/i }).click();
  await page.getByRole("menuitem", { name: `${pot} is sold out` }).click();
  await expect(sheet.getByRole("region", { name: "Portions" })).toContainText(pot);
  await expect(sheet.getByRole("link", { name: "Open Portions" })).toBeInViewport();
  await shot("numbers-left");
  await page.keyboard.press("Escape");

  // Bought goods work the same way inside Inventory Items, apart from the food.
  await page.goto("/inventory-items");
  await expect(page.getByRole("tab", { name: "Drinks & goods" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.getByRole("button", { name: "Add an item", exact: true }).click();
  await sheet.getByRole("searchbox", { name: "Search the menu" }).fill(suffix);
  await sheet.getByRole("checkbox", { name: /Show the whole menu/ }).check();
  await sheet.getByRole("checkbox", { name: soda }).check();
  await sheet.getByLabel("In stock now").fill("24");
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
  const goods = page.getByRole("list", { name: "Drinks & goods", exact: true });
  await expect(goods.getByRole("button", { name: new RegExp(soda) })).toContainText("24");
  await expect(goods).not.toContainText(pot);
  await shot("goods-computer");

  // Printers: the whole order for dispatch, and where each category is made.
  await page.goto("/seramet-printers?tab=kitchen");
  await page.getByRole("checkbox", { name: /Dispatch prints the whole order/ }).check();
  await expect(page.getByRole("heading", { name: "Where each category is made" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: /^Where .* is made$/ }).first()).toBeVisible();
  await shot("printers-kitchen");
});
