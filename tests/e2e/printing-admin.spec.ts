import { test, expect } from "./fixtures";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createServer } from "node:net";
import { randomBytes, randomUUID, createHmac } from "node:crypto";
import { deflateSync } from "node:zlib";
import { createBridge } from "../../local-print-bridge/server.mjs";

/** A 32 x 16 PNG: black left half, white right half. */
function logoPng() {
  const crc = (bytes: Buffer) => {
    let c = ~0;
    for (const byte of bytes) {
      c ^= byte;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(32, 0);
  header.writeUInt32BE(16, 4);
  header.set([8, 0, 0, 0, 0], 8); // 8-bit greyscale
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(16, 0), Buffer.alloc(16, 255)]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: 16 }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("authenticated owner configures TCP, submits a signed diagnostic and cannot substitute another branch", async ({
  browser,
}) => {
  if (
    process.env.SERAMET_E2E !== "true" ||
    process.env.CI !== "true" ||
    process.env.SERAMET_E2E_BASE_URL
  )
    throw new Error("Disposable loopback-only printing acceptance required");
  const fixture = JSON.parse(readFileSync(resolve(".seramet/e2e-fixture.json"), "utf8"));
  if (!/^e2e-[a-f0-9-]+$/.test(fixture.tenantId) || !process.env.SERAMET_PRINT_SIGNING_KEY)
    throw new Error("Disposable printer fixture required");
  const dataDir = await mkdtemp(join(tmpdir(), "seramet-print-browser-"));
  const chunks: Buffer[] = [];
  const tcp = createServer((socket) => socket.on("data", (bytes) => chunks.push(bytes)));
  const token = randomBytes(32).toString("hex");
  const bridgeId = randomUUID();
  const bridge = await createBridge(
    {
      bridgeId,
      tenantId: fixture.tenantId,
      branchId: fixture.firstBranchId,
      signingKey: createHmac("sha256", process.env.SERAMET_PRINT_SIGNING_KEY!)
        .update(
          JSON.stringify(["seramet-print-v1", fixture.tenantId, fixture.firstBranchId, bridgeId]),
        )
        .digest("hex"),
      token,
      dataDir,
      allowedOrigins: ["http://127.0.0.1:4173"],
      authorizationEndpoint: "http://127.0.0.1:4173/api/seramet/printing/consume",
    },
    { localTest: true },
  );
  const context = await browser.newContext();
  try {
    await new Promise<void>((done) => tcp.listen(0, "127.0.0.1", done));
    await new Promise<void>((done) => bridge.server.listen(0, "127.0.0.1", done));
    await context.route("**/api/seramet/**", (route) =>
      route.continue({
        headers: {
          ...route.request().headers(),
          authorization: `Bearer ${fixture.managerAccessToken}`,
          "x-seramet-tenant-id": fixture.tenantId,
          "x-seramet-branch-id": fixture.firstBranchId,
        },
      }),
    );
    const page = await context.newPage();
    await page.goto("/login");
    await page.evaluate((fixture) => {
      sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
      localStorage.setItem("seramet.session.tenant-id", fixture.tenantId);
      localStorage.setItem("seramet.session.user-id", fixture.userId);
      localStorage.setItem(
        "seramet.session.branch-scope.v2",
        JSON.stringify({ type: "BRANCH", branchId: fixture.firstBranchId }),
      );
    }, fixture);
    await page.goto("/seramet-printers");
    const section = (name: string) =>
      page.getByRole("group", { name: "Printing" }).getByRole("button", { name, exact: true });
    await section("Receipts and fonts").click();
    await page.getByText("More: social accounts and templates", { exact: true }).click();
    // Exercise the draft without changing the print setup used by the diagnostic below.
    const designer = page
      .locator("details")
      .filter({ has: page.locator("summary", { hasText: "Print template designer" }) })
      .last();
    await designer.locator("summary").click();
    await designer.getByRole("button", { name: "+ Row", exact: true }).click();
    await designer.getByLabel("Row 1 cell 1 text").fill("Welcome");
    await designer.getByText("+ Cell", { exact: true }).click();
    await designer.getByLabel("Row 1 cell 2 text").fill("back");
    await designer.getByText("Merge right", { exact: true }).click();
    await designer.getByText("+ Cell", { exact: true }).click();
    await designer.getByLabel("Row 1 cell 2 field").selectOption("Reference");
    await designer.getByLabel("Borders").check();
    await designer.getByLabel("Preview paper").selectOption("58mm");
    await expect(designer.locator("canvas")).toHaveAttribute("width", "384");
    await designer.getByLabel("Text mode").check();
    await expect(designer.locator("pre")).toContainText("Welcome back");
    await expect(designer.locator("pre")).toContainText("DEMO-01");
    await designer.getByLabel("Document", { exact: true }).selectOption("BAR_TICKET");
    await expect(designer.locator("pre")).not.toContainText("Welcome");
    await designer.getByLabel("Document", { exact: true }).selectOption("RECEIPT");
    await designer.getByText("Remove row", { exact: true }).click();
    await designer.locator("summary").click();
    await section("Printers").click();
    await page.getByRole("button", { name: "Add printer", exact: true }).click();
    await page.getByLabel("Name", { exact: true }).fill("Disposable TCP printer");
    if (!(await page.getByLabel("Print bridge ID").isVisible()))
      await page.getByText("More printer settings", { exact: true }).click();
    await page.getByLabel("Print bridge ID").fill(bridgeId);
    await page.getByRole("combobox", { name: "How it connects", exact: true }).selectOption("TCP");
    await page.getByLabel("Printer IP address", { exact: true }).fill("127.0.0.1");
    await page
      .getByLabel("Port", { exact: true })
      .fill(String((tcp.address() as { port: number }).port));
    await page.getByRole("button", { name: "Save printer", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("Printer saved");
    await page.getByText("Troubleshooting (for technicians)", { exact: true }).click();
    await page
      .getByLabel("Local bridge endpoint")
      .fill(`http://127.0.0.1:${bridge.server.address().port}`);
    await page.getByLabel("Local bridge token").fill(token);
    await page.getByLabel("Enable installed bridge").check();
    await page.getByRole("button", { name: "Save local connection", exact: true }).click();
    // Save a branch receipt logo; the test receipt must carry it to the printer.
    await section("Receipts and fonts").click();
    await page
      .locator("label", { hasText: /^Choose .* logo$/ })
      .last()
      .locator('input[type="file"]')
      .setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: logoPng() });
    await page.getByRole("button", { name: "Save logo", exact: true }).click();
    await expect(page.getByText(/now prints this logo/)).toBeVisible();
    await section("Printers").click();
    await page.getByRole("button", { name: "Test receipt", exact: true }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Sent to the printer. Check that it printed." }),
    ).toBeVisible();
    // The test receipt is the real receipt template under a diagnostic banner.
    await expect
      .poll(() => Buffer.concat(chunks).toString("ascii"))
      .toContain("PRINTER TEST - NOT A SALE");
    // ESC a 1 then GS v 0. The upload keeps the black left half; the server trims the
    // blank right half and prints the 16 x 16 square three times larger: 6 bytes (48 dots)
    // wide, 48 rows, all black.
    const printed = Buffer.concat(chunks);
    const logoAt = printed.indexOf(Buffer.from([27, 97, 1, 29, 118, 48, 0, 6, 0, 48, 0]));
    expect(logoAt).toBeGreaterThanOrEqual(0);
    expect([...printed.subarray(logoAt + 11, logoAt + 11 + 6 * 48)]).toEqual(
      Array(6 * 48).fill(255),
    );
    expect(logoAt).toBeLessThan(printed.indexOf(Buffer.from("PRINTER TEST - NOT A SALE")));
    expect(Buffer.concat(chunks).toString("ascii")).toContain("RECEIPT");
    await page.getByRole("button", { name: "Check print queue", exact: true }).click();
    await expect(
      page.getByRole("cell", { name: "Sent to printer", exact: true }).first(),
    ).toBeVisible();
    const denied = await page.evaluate(
      async ({ branchId }) => {
        const response = await fetch("/api/seramet/printing/printers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            branchId,
            name: "Forbidden branch target",
            bridgeId: crypto.randomUUID(),
            transport: "TCP",
            host: "127.0.0.1",
            roles: ["BILL"],
          }),
        });
        return response.status;
      },
      { branchId: fixture.secondBranchId },
    );
    expect(denied).toBe(403);
    await page.reload();
    await expect(
      page
        .getByRole("table", { name: "Your printers" })
        .getByRole("cell", { name: "Disposable TCP printer", exact: true }),
    ).toBeVisible();
    await mkdir(resolve(".seramet/printing-acceptance"), { recursive: true });
    await page.screenshot({
      path: resolve(".seramet/printing-acceptance/admin-desktop.png"),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await page.screenshot({
      path: resolve(".seramet/printing-acceptance/admin-mobile.png"),
      fullPage: true,
    });
    await page.getByRole("button", { name: "Disable", exact: true }).click();
    await expect(page.getByRole("button", { name: "Enable", exact: true })).toBeVisible();
  } finally {
    await context.close().catch(() => undefined);
    await bridge.close();
    await new Promise<void>((done) => tcp.close(() => done()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("kitchen display follows the saved branch mode without changing other kitchen navigation", async ({
  context,
  page,
}) => {
  if (
    process.env.SERAMET_E2E !== "true" ||
    process.env.CI !== "true" ||
    process.env.SERAMET_E2E_BASE_URL
  )
    throw new Error("Disposable loopback-only kitchen acceptance required");
  const fixture = JSON.parse(readFileSync(resolve(".seramet/e2e-fixture.json"), "utf8"));
  if (!/^e2e-[a-f0-9-]+$/.test(fixture.tenantId))
    throw new Error("Disposable kitchen fixture required");
  const branchId = fixture.firstBranchId;
  const headers = {
    authorization: `Bearer ${fixture.managerAccessToken}`,
    "x-seramet-tenant-id": fixture.tenantId,
    "x-seramet-branch-id": branchId,
  };
  const api = async (path: string) => {
    const response = await context.request.get(`/api/seramet/${path}`, { headers });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  await context.route("**/api/seramet/**", (route) =>
    route.continue({ headers: { ...route.request().headers(), ...headers } }),
  );
  await page.goto("/login");
  await page.evaluate((fixture) => {
    sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
    localStorage.setItem("seramet.session.tenant-id", fixture.tenantId);
    localStorage.setItem("seramet.session.user-id", fixture.userId);
    localStorage.setItem(
      "seramet.session.branch-scope.v2",
      JSON.stringify({ type: "BRANCH", branchId: fixture.firstBranchId }),
    );
  }, fixture);
  const { configuration } = await api("configuration");
  const originalMode = configuration.branches.find((item: { id: string }) => item.id === branchId)
    ?.metadata?.kitchenMode;
  const otherMode = configuration.branches.find(
    (item: { id: string }) => item.id === fixture.secondBranchId,
  )?.metadata?.kitchenMode;
  const setMode = async (kitchenMode: string) => {
    const response = await context.request.put("/api/seramet/printing/kitchen-mode", {
      headers,
      data: { branchId, kitchenMode },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };
  try {
    await setMode("PRINTER_ONLY");
    await page.goto("/seramet-printers?tab=kitchen");
    const mode = (name: string) => page.getByRole("radio", { name, exact: true });
    await expect(mode("Kitchen printers")).toBeChecked();
    const kitchenLink = page.locator('nav[aria-label="Main navigation"] a[href="/kitchen"]');
    await expect(kitchenLink).toHaveCount(0);
    const barLink = page.locator('nav[aria-label="Main navigation"] a[href="/bar"]');
    await expect(barLink.first()).toBeAttached();

    await mode("Kitchen screens").check();
    await expect(kitchenLink).toHaveCount(0);
    await page.getByRole("button", { name: "Save kitchen setup", exact: true }).click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
    await expect(kitchenLink.first()).toBeAttached();
    await page.goto("/kitchen");
    await expect(page.getByRole("heading", { name: "Kitchen display", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "NEW", exact: true })).toBeVisible();

    await page.goto("/seramet-printers?tab=kitchen");
    await mode("Kitchen screens and printers").check();
    await page.getByRole("button", { name: "Save kitchen setup", exact: true }).click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
    await expect(kitchenLink.first()).toBeAttached();

    await mode("The front printer (no kitchen printer)").check();
    await page.getByRole("button", { name: "Save kitchen setup", exact: true }).click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
    await expect(kitchenLink).toHaveCount(0);
    await page.goto("/kitchen");
    await expect(
      page.getByRole("heading", { name: "Kitchen display unavailable", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("article")).toHaveCount(0);

    const after = (await api("configuration")).configuration;
    expect(
      after.branches.find((item: { id: string }) => item.id === fixture.secondBranchId)?.metadata
        ?.kitchenMode,
    ).toBe(otherMode);
  } finally {
    await setMode(originalMode ?? "PRINTER_ONLY");
  }
});

test("two printers claiming the same station show a fix-it warning instead of breaking the page, and saving one asks first", async ({
  browser,
}) => {
  if (
    process.env.SERAMET_E2E !== "true" ||
    process.env.CI !== "true" ||
    process.env.SERAMET_E2E_BASE_URL
  )
    throw new Error("Disposable loopback-only printing acceptance required");
  const fixture = JSON.parse(readFileSync(resolve(".seramet/e2e-fixture.json"), "utf8"));
  if (!/^e2e-[a-f0-9-]+$/.test(fixture.tenantId))
    throw new Error("Disposable printer fixture required");
  const context = await browser.newContext();
  const ids = [randomUUID(), randomUUID()];
  await context.route("**/api/seramet/**", (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        authorization: `Bearer ${fixture.managerAccessToken}`,
        "x-seramet-tenant-id": fixture.tenantId,
        "x-seramet-branch-id": fixture.firstBranchId,
      },
    }),
  );
  const page = await context.newPage();
  const call = (method: string, path: string, body?: unknown) =>
    page.evaluate(
      async ({ method, path, body }) =>
        (
          await fetch(path, {
            method,
            headers: { "Content-Type": "application/json" },
            ...(body ? { body: JSON.stringify(body) } : {}),
          })
        ).status,
      { method, path, body },
    );
  try {
    await page.goto("/login");
    await page.evaluate((fixture) => {
      sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
      localStorage.setItem("seramet.session.tenant-id", fixture.tenantId);
      localStorage.setItem("seramet.session.user-id", fixture.userId);
      localStorage.setItem(
        "seramet.session.branch-scope.v2",
        JSON.stringify({ type: "BRANCH", branchId: fixture.firstBranchId }),
      );
    }, fixture);
    // The owner's reported setup: a dispatch and a cashier printer both set to print BAR.
    for (const [index, name] of ["DISPATCH", "CASHIER"].entries())
      expect(
        await call("POST", "/api/seramet/printing/printers", {
          id: ids[index],
          branchId: fixture.firstBranchId,
          name,
          bridgeId: randomUUID(),
          transport: "TCP",
          host: "127.0.0.1",
          roles: ["BAR"],
          stations: ["BAR"],
        }),
      ).toBe(201);
    await page.goto("/seramet-printers");
    // The two printers are named in the order the branch lists them, which is not fixed.
    await expect(page.getByRole("alert")).toContainText(
      /(DISPATCH and CASHIER|CASHIER and DISPATCH) are both set to print BAR tickets/,
    );
    // The page stays usable, so the conflict can be fixed where it is reported.
    await expect(page.getByRole("button", { name: "Add printer", exact: true })).toBeVisible();
    await expect(page.getByText("This page didn't load")).toHaveCount(0);
    // Saving a printer whose station another printer already prints warns first,
    // and still lets the owner save if they choose to.
    await page
      .getByRole("row", { name: /CASHIER/ })
      .getByRole("button", { name: "Edit printer" })
      .click();
    await page.getByRole("button", { name: "Save printer" }).click();
    const warning = page.getByRole("alert").filter({ hasText: "Another printer already prints" });
    await expect(warning).toContainText(/DISPATCH also prints .+ tickets/);
    await warning.getByRole("button", { name: "Go back" }).click();
    await expect(warning).toHaveCount(0);
    await page.getByRole("button", { name: "Save printer" }).click();
    await warning.getByRole("button", { name: "Save anyway" }).click();
    await expect(page.getByText("Printer saved.")).toBeVisible();
  } finally {
    for (const id of ids)
      await call("DELETE", `/api/seramet/printing/printers/${id}`).catch(() => undefined);
    await context.close().catch(() => undefined);
  }
});
