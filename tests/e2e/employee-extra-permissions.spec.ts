import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { expect, test } from "./fixtures";

const fixture = JSON.parse(readFileSync(resolve(".seramet/e2e-fixture.json"), "utf8")) as {
  tenantId: string;
  firstBranchId: string;
  userId: string;
  managerAccessToken: string;
  staff: Record<string, { id: string; token: string }>;
};
const headers = (token: string) => ({
  authorization: `Bearer ${token}`,
  "x-seramet-tenant-id": fixture.tenantId,
  "x-seramet-branch-id": fixture.firstBranchId,
});

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
])
  test(`one person is given an extra permission at ${viewport.width}px`, async ({ browser }) => {
    const chef = fixture.staff.chef!;
    const context = await browser.newContext({ viewport });
    await context.route("**/api/seramet/**", (route) =>
      route.continue({
        headers: { ...route.request().headers(), ...headers(fixture.managerAccessToken) },
      }),
    );
    const page = await context.newPage();
    await page.goto("/login");
    await page.evaluate(
      ({ tenant, branch, user }) => {
        sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
        localStorage.setItem("seramet.session.tenant-id", tenant);
        localStorage.setItem("seramet.session.user-id", user);
        localStorage.setItem(
          "seramet.session.branch-scope.v2",
          JSON.stringify({ type: "BRANCH", branchId: branch }),
        );
      },
      { tenant: fixture.tenantId, branch: fixture.firstBranchId, user: fixture.userId },
    );
    await page.goto("/employees");
    const register = await context.request.get("/api/seramet/employees", {
      headers: headers(fixture.managerAccessToken),
    });
    const { employees } = (await register.json()) as {
      employees: Array<{ id: string; name: string }>;
    };
    const name = employees.find((employee) => employee.id === chef.id)!.name;
    const open = async () => {
      // On a phone a tap on the person opens the row first; it may still be open.
      const more = page
        .getByRole("row")
        .filter({ hasText: name })
        .getByRole("button", { name: "Show more", exact: true });
      if (await more.isVisible()) await more.click();
      await page.getByRole("button", { name: `Actions for ${name}`, exact: true }).click();
      await page.getByRole("menuitem", { name: "Extra permissions", exact: true }).click();
    };
    await expect(page.getByRole("row").filter({ hasText: name })).toBeVisible();
    await open();
    const dialog = page.getByRole("dialog", { name: `Extra permissions for ${name}` });
    // What the chef's role gives is on, and can't be taken away here.
    await dialog.locator("summary").filter({ hasText: "Kitchen" }).first().click();
    await expect(
      dialog.locator('details[open] [role="radio"][aria-checked="false"]:disabled').first(),
    ).toBeVisible();
    await dialog.locator("summary").filter({ hasText: "Sales & front of house" }).click();
    const pos = dialog.getByRole("radiogroup", { name: "POS", exact: true });
    await pos.getByRole("radio", { name: "View", exact: true }).click();
    await mkdir(".seramet/evidence", { recursive: true });
    await page.screenshot({ path: `.seramet/evidence/extra-permissions-${viewport.width}.png` });
    await dialog.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(page.getByText(`${name}'s access was saved and is active now.`)).toBeVisible();

    const access = async () => {
      const response = await context.request.get(
        `/api/seramet/employees/${chef.id}/extra-permissions`,
        { headers: headers(fixture.managerAccessToken) },
      );
      return ((await response.json()) as { access: { extraPermissions: string[] } }).access;
    };
    expect((await access()).extraPermissions).toEqual(["pos.access"]);

    await expect(page.getByRole("row").filter({ hasText: name })).toBeVisible();
    await open();
    await dialog.locator("summary").filter({ hasText: "Sales & front of house" }).click();
    await pos.getByRole("radio", { name: "No access", exact: true }).click();
    await dialog.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect((await access()).extraPermissions).toEqual([]);
    await context.close();
  });
