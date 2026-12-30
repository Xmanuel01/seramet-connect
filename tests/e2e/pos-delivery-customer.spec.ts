import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8"));

// Owner request, 30 Dec 2026: a delivery customer is typed once, then picked on the next order.
test("a delivery customer is saved with their order and fills in the next one", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(180_000);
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
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  const dish = `Reorder meal ${suffix}`;
  const customer = `Amina ${suffix}`;
  const catalog = await api(`menu/catalog?branchId=${fixture.firstBranchId}`);
  await api("setup/manual-menu-items", {
    branchId: fixture.firstBranchId,
    requestKey: randomUUID(),
    code: `REORDER_${suffix}`,
    name: dish,
    categoryCode: catalog.items[0].category_code,
    basePrice: "900",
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
  await page.goto("/settings");
  await page.getByRole("button", { name: /POS and restaurant/ }).click();
  await page.getByLabel("Display name", { exact: true }).fill(`Riders ${suffix}`);
  await page.getByLabel("Code", { exact: true }).fill(`RIDERS_${suffix}`);
  await page.getByRole("combobox", { name: /Channel type/ }).selectOption("OTHER");
  await page.getByRole("checkbox", { name: "Rider delivery", exact: true }).first().check();
  const created = page.waitForResponse(
    (r) => r.url().endsWith("/configuration/order-channels") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Add channel", exact: true }).click();
  expect((await created).ok()).toBe(true);

  const name = page.getByLabel("Customer name (optional)", { exact: true });
  const address = page.getByLabel("Delivery address (optional)", { exact: true });
  const phone = page.getByLabel("Phone number (optional)", { exact: true });
  const door = page.getByLabel("Door / unit number (optional)", { exact: true });
  const amount = page.getByRole("spinbutton", { name: "Delivery amount (KES)", exact: true });
  const saved = page.getByRole("list", { name: "Saved customers" });
  await page.goto("/pos");
  await page.getByRole("button", { name: `Riders ${suffix}`, exact: true }).click();
  await page.getByPlaceholder("Search dishes or scan barcode").fill(dish);
  await page.getByRole("button", { name: `Add ${dish} to order`, exact: true }).click();
  await name.fill(customer);
  await expect(page.getByText(/Add a phone number or address to save/)).toBeVisible();
  // No phone: the name and address are enough.
  await address.fill("Kipro Centre, Westlands");
  await door.fill("4B");
  await amount.fill("150");
  const kept = page.waitForResponse((r) => r.url().endsWith("/customers/delivery-details"));
  await page.getByRole("button", { name: "Place Order", exact: true }).click();
  expect(await (await kept).json()).toMatchObject({ saved: true });
  await expect(name).toHaveValue("");

  await page.setViewportSize({ width: 390, height: 844 });
  await name.click();
  await name.pressSequentially(customer.slice(0, 9).toLowerCase());
  await expect(saved).toContainText("Kipro Centre, Westlands");
  await page.screenshot({ path: testInfo.outputPath("suggestions.png") });
  // Reached with the keyboard too: the list stays open while focus is in it.
  const suggestion = saved.getByRole("button", { name: new RegExp(customer) });
  await name.press("Tab");
  await expect(suggestion).toBeFocused();
  await suggestion.click();
  await expect(saved).toBeHidden();
  await expect(name).toHaveValue(customer);
  await expect(address).toHaveValue("Kipro Centre, Westlands");
  await expect(door).toHaveValue("4B");
  await expect(amount).toHaveValue("150");
  await expect(phone).toHaveValue("");
  // The dish search, needed next, keeps its room beside the picked customer.
  const search = await page.getByPlaceholder("Search dishes or scan barcode").boundingBox();
  expect(search!.width).toBeGreaterThan(80);
  await page.screenshot({ path: testInfo.outputPath("filled.png") });
});
