import { test, expect } from "./fixtures";
import { readFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";

test.use({ launchOptions: { executablePath: process.env.SERAMET_TEST_BROWSER } });

test("dark logo upload and saved-logo correction require explicit approval", async ({ page }) => {
  if (
    process.env.SERAMET_E2E !== "true" ||
    process.env.CI !== "true" ||
    process.env.SERAMET_E2E_BASE_URL
  )
    throw new Error("Disposable loopback-only acceptance required");
  const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8"));
  if (!/^e2e-[a-f0-9-]+$/.test(fixture.tenantId)) throw new Error("Disposable tenant required");
  // The settings page requires an established printing profile. This disabled
  // local fixture configures one without contacting a bridge or sending a job.
  const hardware = await page.request.post("/api/seramet/printing/printers", {
    headers: {
      authorization: `Bearer ${fixture.managerAccessToken}`,
      "x-seramet-tenant-id": fixture.tenantId,
      "x-seramet-branch-id": fixture.firstBranchId,
      origin: "http://127.0.0.1:4173",
    },
    data: {
      branchId: fixture.firstBranchId,
      name: "Disposable disabled logo test printer",
      bridgeId: `disposable-${randomUUID()}`,
      transport: "TCP",
      host: "127.0.0.1",
      port: 9100,
      roles: ["KITCHEN"],
      stations: ["MAIN"],
      enabled: false,
      kitchenMode: "KDS_ONLY",
    },
  });
  expect(hardware.ok(), await hardware.text()).toBe(true);
  await page.route("**/api/seramet/**", (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        authorization: `Bearer ${fixture.managerAccessToken}`,
        "x-seramet-tenant-id": fixture.tenantId,
        "x-seramet-branch-id": fixture.firstBranchId,
      },
    }),
  );
  await page.goto("/login");
  await page.evaluate((f) => {
    sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
    localStorage.setItem("seramet.session.tenant-id", f.tenantId);
    localStorage.setItem("seramet.session.user-id", f.userId);
    localStorage.setItem(
      "seramet.session.branch-scope.v2",
      JSON.stringify({ type: "BRANCH", branchId: f.firstBranchId }),
    );
  }, fixture);
  await page.goto("/seramet-printers?tab=receipts");
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 80;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#181818";
    ctx.fillRect(0, 0, 160, 80);
    ctx.fillStyle = "white";
    ctx.font = "bold 24px sans-serif";
    ctx.fillText("LOGO", 40, 48);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  await page
    .locator("label", { hasText: /^Choose .* logo$/ })
    .last()
    .locator('input[type="file"]')
    .setInputFiles({
      name: "dark-logo.png",
      mimeType: "image/png",
      buffer: Buffer.from(png, "base64"),
    });
  const preview = page.getByAltText("New logo in black and white");
  await expect(preview).toBeVisible();
  const pixel = async () =>
    preview.evaluate(async (element) => {
      const image = element as HTMLImageElement;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      return {
        corner: data[0],
        hasInk: data.some((value, index) => index % 4 === 0 && value === 0),
      };
    });
  expect(await pixel()).toEqual({ corner: 255, hasInk: true });
  await page.getByRole("button", { name: "Save logo", exact: true }).click();
  await expect(page.getByText(/now prints this logo/)).toBeVisible();
  const readSaved = () =>
    page.evaluate(
      async () => (await (await fetch("/api/seramet/printing/receipt-logo")).json()).branch,
    );
  const corrected = await readSaved();
  expect(Buffer.from(corrected.data, "base64")[0]).toBe(0);
  await page.getByRole("button", { name: "Invert colours", exact: true }).click();
  expect((await pixel()).corner).toBe(0);
  expect((await readSaved()).data).toBe(corrected.data);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(preview).not.toBeVisible();
  expect((await readSaved()).data).toBe(corrected.data);
  // Emulate the old stored negative image, then repair it through the same UI.
  await page.getByRole("button", { name: "Invert colours", exact: true }).click();
  await page.getByRole("button", { name: "Save logo", exact: true }).click();
  await expect(preview).not.toBeVisible();
  expect(Buffer.from((await readSaved()).data, "base64")[0]).toBe(255);
  await page.getByRole("button", { name: "Invert colours", exact: true }).click();
  expect(await pixel()).toEqual({ corner: 255, hasInk: true });
  mkdirSync(".seramet/logo-acceptance", { recursive: true });
  await page.screenshot({ path: ".seramet/logo-acceptance/desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: ".seramet/logo-acceptance/mobile.png", fullPage: true });
  await page.getByRole("button", { name: "Save logo", exact: true }).click();
  await expect(preview).not.toBeVisible();
  await page.reload();
  expect((await readSaved()).data).toBe(corrected.data);
  await page.getByRole("button", { name: "Edit logo size & ink", exact: true }).click();
  await page.getByLabel("Logo print size").selectOption("compact");
  await page.getByLabel("Logo ink strength").selectOption("enhanced");
  await page.getByLabel("Preview paper").selectOption("58mm");
  expect((await readSaved()).printOptions).toEqual({ size: "standard", ink: "balanced" });
  await page.getByRole("button", { name: "Save logo", exact: true }).click();
  await expect(preview).not.toBeVisible();
  await page.reload();
  const tuned = await readSaved();
  expect(tuned.data).toBe(corrected.data);
  expect(tuned.printOptions).toEqual({ size: "compact", ink: "enhanced" });
});
