import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { expect, test } from "./fixtures";
import { createLocalDevelopmentDatabase } from "../../src/server/database/local-development-database";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8"));

// Owner report, 1 Jan 2027: an accepted Uber order stayed waiting, with no pop-up and no sound.
test("an app order pops up on any page, sounds, and goes to the kitchen and an invoice", async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  const { tenantId, firstBranchId: branchId } = fixture;
  expect(tenantId).toMatch(/^e2e-/);
  const headers = {
    authorization: `Bearer ${fixture.managerAccessToken}`,
    "x-seramet-tenant-id": tenantId,
    "x-seramet-user-id": fixture.userId,
    "x-seramet-branch-id": branchId,
  };
  const api = async (path: string, data?: unknown) => {
    const key = randomUUID();
    const response = await request.fetch(`/api/seramet/${path}`, {
      headers: { ...headers, "idempotency-key": key },
      method: data ? "POST" : "GET",
      ...(data
        ? {
            data: path.endsWith("/mutate") ? { ...(data as object), idempotencyKey: key } : data,
          }
        : {}),
    });
    expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
    return response.json();
  };
  const code = `APP_${randomUUID().slice(0, 6).toUpperCase()}`;
  await api("configuration/order-channels", {
    code,
    displayName: "Test Eats",
    channelType: "MARKETPLACE",
    useOnlinePrice: false,
    reason: "Browser test channel",
  });
  const other = `OTHER_${code}`;
  await api("configuration/order-channels", {
    code: other,
    displayName: `Other Eats ${code}`,
    channelType: "MARKETPLACE",
    useOnlinePrice: false,
    reason: "Browser test channel",
  });
  const { revision } = await api("transactions");
  const { state } = await api("transactions/mutate", {
    action: "upsertOrderDraft",
    expectedRevision: revision,
    payload: {
      targetStatus: "HELD",
      draft: {
        tenantId,
        branchId,
        branch: branchId,
        customer: `Guest ${code}`,
        channel: code,
        cashier: "Test Eats",
        lines: [
          {
            id: "L1",
            productId: fixture.menuItemId,
            name: "Pilot meal",
            category: "Main",
            quantity: 2,
            unitPrice: 1000,
          },
        ],
      },
    },
  });
  const order = state.orders.find((row: { channel: string }) => row.channel === code);
  const db = createLocalDevelopmentDatabase();
  const connectionId = `app-alert-${code}`;
  const change = async (next: object) => {
    const row = await db
      .prepare(
        "SELECT payload_json FROM authoritative_records WHERE tenant_id=? AND entity_type='state:orders' AND entity_id=?",
      )
      .bind(tenantId, order.id)
      .first<{ payload_json: string }>();
    const payload = { ...JSON.parse(row!.payload_json), ...next };
    await db
      .prepare(
        "UPDATE authoritative_records SET payload_json=?,status=? WHERE tenant_id=? AND entity_type='state:orders' AND entity_id=?",
      )
      .bind(JSON.stringify(payload), payload.status, tenantId, order.id)
      .run();
  };
  const source = {
    providerId: "provider-delivery-uber-eats",
    connectionId,
    externalStoreId: "test-store",
    externalOrderId: code,
    providerDisplayReference: "7731",
    externallyPaid: true,
    receivedAt: new Date().toISOString(),
  };
  const readyBy = new Date(Date.now() + 42 * 60_000).toISOString();
  const appReceipt = {
    app: "Uber Eats",
    reference: "7731",
    delivery: "RESTAURANT",
    customer: `Guest ${code}`,
    newCustomer: true,
    phone: "+254700000000",
    address: "Sample Court, Test Road",
    doorNumber: "B12",
    handover: "Deliver to door",
    instructions: "Call at the gate",
    trackingUrl: "https://example.com/start",
    items: [{ name: "Pilot meal", quantity: 2, amount: order.total, choices: [] }],
    subtotal: order.total,
    discount: 0,
    fees: [{ label: "Service fee", amount: 38 }],
    taxes: 0,
    tip: 0,
    total: order.total,
    customerPaid: order.total + 38,
    cashDue: 0,
    placedAt: source.receivedAt,
    readyBy,
    deliverBy: new Date(Date.now() + 72 * 60_000).toISOString(),
  };
  const bridgeId = randomUUID();
  await api("printing/printers", {
    branchId,
    name: "Test till printer",
    bridgeId,
    transport: "TCP",
    host: "127.0.0.1",
    roles: ["BILL", "RECEIPT", "INVOICE"],
  });
  const pending = {
    platformExpectedAmount: order.total,
    cashAmountDue: 0,
    merchantCashPortion: 0,
    marketplaceFeeDue: 0,
    unclassifiedCashDue: 0,
    collectionMode: "PLATFORM_PREPAID",
    externallyPaid: true,
    charges: [],
  };
  try {
    await change({
      // A second store of the same app, which no till channel links to.
      channel: "Uber Eats",
      externalSource: {
        ...source,
        fulfilmentType: "OWN_DELIVERY",
        metadata: { pendingMarketplaceFinancials: pending, appReceipt },
      },
    });
    // No delivery app is connected here: the test answers for it, refusing the first time.
    const answers: unknown[] = [];
    await page.route("**/api/seramet/**", (route) =>
      route.continue({ headers: { ...route.request().headers(), ...headers } }),
    );
    await page.route("**/marketplace/decision", async (route) => {
      answers.push(route.request().postDataJSON());
      if (answers.length === 1)
        return route.fulfill({ status: 400, json: { message: "Couldn't reach Uber Eats." } });
      await change({
        status: "OPEN",
        externalSource: {
          ...source,
          fulfilmentType: "OWN_DELIVERY",
          metadata: {
            pendingMarketplaceFinancials: pending,
            appReceipt,
            acceptanceConfirmedAt: new Date().toISOString(),
            marketplaceBooking: {
              connectionId,
              providerId: source.providerId,
              externalOrderId: code,
              currency: "KES",
              receivableAccount: "1100",
              cashDueAccounts: {},
            },
          },
        },
      });
      return route.fulfill({ status: 202, json: { ok: true } });
    });
    // The print bridge of this till, which takes the receipt without anyone asking.
    const printed: { id: string; sourceRecordId: string; content: string }[] = [];
    await page.route("http://127.0.0.1:48777/**", async (route) => {
      const headers = {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        "access-control-allow-private-network": "true",
      };
      const reply = (json: object) => route.fulfill({ status: 200, headers, json });
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (route.request().url().endsWith("/health"))
        return reply({ ok: true, paired: true, bridgeId, features: [] });
      const { authorization } = route.request().postDataJSON();
      const taken = await request.post("/api/seramet/printing/consume", {
        data: { authorization },
      });
      if (!taken.ok()) return route.fulfill({ status: 409, headers, json: {} });
      printed.push(JSON.parse(Buffer.from(authorization.payload, "base64url").toString()));
      return reply({ stage: "BYTES_SUBMITTED", bridgeJobId: "1", message: "Printed" });
    });
    await page.addInitScript(() => {
      const start = OscillatorNode.prototype.start;
      OscillatorNode.prototype.start = function (...args) {
        (window as unknown as { notes: number }).notes =
          ((window as unknown as { notes?: number }).notes ?? 0) + 1;
        return start.apply(this, args);
      };
    });
    await page.goto("/login?account=1");
    await page.evaluate(
      (token) =>
        localStorage.setItem(
          "seramet.print-bridge.client.v1",
          JSON.stringify({ enabled: true, endpoint: "http://127.0.0.1:48777", token }),
        ),
      randomUUID() + randomUUID(),
    );
    await page.evaluate((f) => {
      sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
      localStorage.setItem("seramet.session.tenant-id", f.tenantId);
      localStorage.setItem("seramet.session.user-id", f.userId);
      localStorage.setItem(
        "seramet.session.branch-scope.v2",
        JSON.stringify({ type: "BRANCH", branchId: f.firstBranchId }),
      );
    }, fixture);
    await mkdir(".seramet/app-order-alert", { recursive: true });
    const shot = async (name: string) => {
      await page.waitForTimeout(400);
      await page.screenshot({ path: `.seramet/app-order-alert/${name}.png` });
    };

    // A page that has nothing to do with orders.
    await page.goto("/customers");
    const alert = page.getByRole("dialog", { name: /Uber Eats order 7731/ });
    await expect(alert).toContainText("2 × Pilot meal");
    await expect(alert).toContainText("B12 · Sample Court, Test Road · (Deliver to door)");
    await expect(alert).toContainText(/Deliver by \d/);
    // The time comes from the app, and counts down with it.
    const minutes = Number(await alert.getByRole("spinbutton").inputValue());
    expect(minutes).toBeGreaterThan(36);
    expect(minutes).toBeLessThanOrEqual(42);
    expect(printed).toEqual([]);
    await shot("new-order");
    await alert.getByText("Ready in minutes").click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { notes?: number }).notes ?? 0), {
        timeout: 20_000,
      })
      .toBeGreaterThan(0);

    // Put aside, it stays one tap away on every page.
    await alert.getByRole("button", { name: "Later" }).click();
    await page.getByRole("button", { name: "1 app order waiting" }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(alert).toBeVisible();
    await shot("new-order-phone");
    await page.setViewportSize({ width: 1366, height: 900 });

    await alert.getByRole("button", { name: "Accept order" }).click();
    await expect(alert.getByRole("alert")).toContainText("Couldn't reach Uber Eats");
    await alert.getByRole("button", { name: "Accept order" }).click();
    await expect(alert).toContainText("Not in the kitchen yet");
    expect(answers).toHaveLength(2);
    await shot("accepted");
    const receipts = () =>
      printed.filter((job) => job.id.startsWith("APP_ORDER:") && job.sourceRecordId === order.id);
    await expect.poll(() => receipts().length, { timeout: 30_000 }).toBe(1);
    expect(receipts()[0]!.content).toContain("Sample Court, Test Road");

    // The cashier is selling on another app's channel when they send it (owner, 1 Jan 2027).
    await alert.getByRole("button", { name: "Later" }).click();
    await page.goto("/pos");
    await alert.getByRole("button", { name: "Later" }).click();
    await page.getByRole("button", { name: `Other Eats ${code}`, exact: true }).click();
    await page.getByRole("button", { name: "1 app order waiting" }).click();
    await alert.getByRole("button", { name: "Send to kitchen" }).click();
    await expect(page).toHaveURL(/\/pos/);
    await expect
      .poll(
        async () => {
          const now = (await api("transactions")).state;
          return {
            order: now.orders.find((row: { id: string }) => row.id === order.id)?.status,
            channel: now.orders.find((row: { id: string }) => row.id === order.id)?.channel,
            customer: now.orders.find((row: { id: string }) => row.id === order.id)?.customer,
            invoices: now.bills.filter((bill: { orderIds: string[] }) =>
              bill.orderIds.includes(order.id),
            ).length,
          };
        },
        { timeout: 30_000 },
      )
      .toEqual({
        order: "SENT_TO_KITCHEN",
        channel: "Uber Eats",
        customer: `Guest ${code}`,
        invoices: 1,
      });
    await shot("sent");
    await page.goto("/orders");
    await expect(page.getByText(order.id).filter({ visible: true }).first()).toBeVisible();
    await expect(alert).toHaveCount(0);
    expect(receipts()).toHaveLength(1);

    // The order shows the delivery, and its receipt prints again when asked.
    await page.goto("/marketplace");
    await page.getByRole("button", { name: "View" }).filter({ visible: true }).first().click();
    await expect(page.getByText("Deliver to door · Call at the gate")).toBeVisible();
    await expect(page.getByText("Amount paid")).toBeVisible();
    await shot("order-details");
    await page.getByRole("button", { name: "Print Uber Eats receipt" }).click();
    await expect.poll(() => receipts().length).toBe(2);
  } finally {
    db.close();
  }
});
