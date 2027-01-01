import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8"));

// Peak-hour simulation, 1 Jan 2027: with several tills and the kitchen saving, a second change
// landed before the till's one resend and staff saw "This order changed on another terminal".
test("an order goes through while other tills keep saving first", async ({ page, request }) => {
  const headers = {
    authorization: `Bearer ${fixture.managerAccessToken}`,
    "x-seramet-tenant-id": fixture.tenantId,
    "x-seramet-user-id": fixture.userId,
    "x-seramet-branch-id": fixture.firstBranchId,
  };
  const transactions = async () => {
    const response = await request.get("/api/seramet/transactions", { headers });
    return (await response.json()) as { revision: number; state: { orders: unknown[] } };
  };
  const otherTillSaves = async () => {
    const label = `Other till ${randomUUID().slice(0, 6)}`;
    const response = await request.post("/api/seramet/transactions/mutate", {
      headers,
      data: {
        action: "upsertOrderDraft",
        payload: {
          draft: {
            tenantId: fixture.tenantId,
            branchId: fixture.firstBranchId,
            branch: fixture.firstBranchId,
            customer: label,
            channel: "DINE_IN",
            cashier: fixture.userId,
            lines: [
              {
                id: `line-${label}`,
                productId: fixture.menuItemId,
                name: "Pilot meal",
                category: "MAIN MEALS",
                quantity: 1,
                unitPrice: 1000,
                productionStation: "MAIN",
              },
            ],
          },
          targetStatus: "OPEN",
        },
        idempotencyKey: randomUUID(),
        expectedRevision: (await transactions()).revision,
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };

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
  await page.goto("/pos");
  await page.getByPlaceholder("Search dishes or scan barcode").fill("Pilot meal");
  await page.getByRole("button", { name: "Add Pilot meal to order", exact: true }).click();

  const before = (await transactions()).state.orders.length;
  const answers: number[] = [];
  const keys = new Set<string>();
  await page.route("**/api/seramet/transactions/mutate", async (route) => {
    if (answers.length < 3) await otherTillSaves();
    keys.add(route.request().postDataJSON().idempotencyKey);
    const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } });
    answers.push(response.status());
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Place Order", exact: true }).click();
  await expect.poll(() => answers, { timeout: 30_000 }).toEqual([409, 409, 409, 200]);
  await expect(page.getByText("changed on another terminal")).toHaveCount(0);
  // One order from this till, whatever the number of sends, and the other tills' three.
  expect(keys.size).toBe(1);
  expect((await transactions()).state.orders).toHaveLength(before + 4);
});
