/**
 * Offline sales in a real browser (docs/hybrid/phase-6/OFFLINE_SALES_TRIAL.md): the built app with
 * its production pages, the built branch service as its own process, and a disposable
 * database. Sells online through the PC, cuts the internet, sells, restarts the browser and the
 * service, sells again, reconnects, hands back, and compares every sale in the cloud.
 *
 *   NITRO_PRESET=node-server npx vite build && node scripts/build-local-runtime.mjs
 *   node scripts/run-pilot-e2e.mjs offline-sales
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { Socket } from "node:net";
import { join, resolve } from "node:path";
import { chromium, expect, type BrowserContext, type Page } from "@playwright/test";
import { createLocalDevelopmentDatabase } from "../src/server/database/local-development-database";

if (process.env.SERAMET_E2E !== "true" || process.env.CI !== "true")
  throw new Error("Disposable local acceptance only");
const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8")) as {
  tenantId: string;
  userId: string;
  firstBranchId: string;
  trustedAccessToken: string;
  pin: string;
};
if (!/^e2e-[a-f0-9-]+$/.test(fixture.tenantId)) throw new Error("Disposable tenant required");

const APP_PORT = 4180;
const API_PORT = 4181;
const PAGES_PORT = 4182;
const HUB_PORT = 47_821;
const origin = `http://127.0.0.1:${APP_PORT}`;
const work = resolve(".seramet/offline-sales");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const step = (message: string) => console.log(`[offline-sales] ${message}`);

const db = createLocalDevelopmentDatabase();
const count = async (sql: string) =>
  Number(
    (await db.prepare(sql).bind(fixture.tenantId, fixture.firstBranchId).first<{ n: number }>())
      ?.n ?? 0,
  );

const children: ChildProcess[] = [];
function run(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["--no-warnings", ...args], {
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, ...env },
  });
  children.push(child);
  return child;
}
const answers = (url: string) =>
  expect(async () => {
    expect((await fetch(url, { signal: AbortSignal.timeout(2_000) })).ok).toBe(true);
  }).toPass({ timeout: 20_000, intervals: [200] });

const HUB_STATUS = `http://127.0.0.1:${HUB_PORT}/local/v1/health`;
const RECEIPTS = "SELECT COUNT(*) AS n FROM receipts WHERE tenant_id=? AND branch_id=?";

/** The pages as production serves them (security headers, build id), and the API beside them. */
async function startCloud() {
  const env = (port: number) => ({ NITRO_PORT: String(port), NITRO_HOST: "127.0.0.1" });
  run([".output/server/index.mjs"], {
    ...env(PAGES_PORT),
    SERAMET_ENVIRONMENT: "production",
    SERAMET_BUILD_ID: "a".repeat(40),
  });
  run(["scripts/offline-sales-cloud.mjs"], { ...env(API_PORT), SERAMET_PUBLIC_ORIGIN: origin });
  for (const port of [PAGES_PORT, API_PORT])
    await answers(`http://127.0.0.1:${port}/__seramet/build`);
}

/** The internet between the restaurant and Seramet, which this test can cut. */
let internet = true;
const sockets = new Set<Socket>();
function startInternet(): Promise<Server> {
  const server = createServer((incoming, outgoing) => {
    if (!internet) return void incoming.socket.destroy();
    const headers = { ...incoming.headers };
    // The signed-in manager; the branch service sends its own credential.
    const api = incoming.url?.startsWith("/api/seramet") ?? false;
    if (api && !headers.authorization) {
      headers.authorization = `Bearer ${fixture.trustedAccessToken}`;
      headers["x-seramet-tenant-id"] = fixture.tenantId;
      headers["x-seramet-branch-id"] = fixture.firstBranchId;
    }
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port: api ? API_PORT : PAGES_PORT,
        path: incoming.url,
        method: incoming.method,
        headers,
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      },
    );
    upstream.on("error", () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  server.on("connection", (socket) => {
    if (!internet) return void socket.destroy();
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((done) => server.listen(APP_PORT, "127.0.0.1", () => done(server)));
}
function setInternet(on: boolean) {
  internet = on;
  if (!on) for (const socket of sockets) socket.destroy();
  step(on ? "internet back" : "internet cut");
}

/** The branch service, as its own process so a restart is a real one. */
let hub: ChildProcess;
const hubConfig = join(work, "config.json");
/**
 * The USB printer: Windows' own command is replaced by one that keeps what it is asked to print,
 * so everything up to Windows is real. The bytes a receipt printer gets are plain text and codes.
 */
const paper = join(work, "paper.bin");
const windows = join(work, "windows");
mkdirSync(windows, { recursive: true });
writeFileSync(paper, "");
writeFileSync(
  join(windows, "powershell.exe"),
  `#!/bin/sh
[ "$SERAMET_PRINTER_NAME" = "USB Receipt Printer" ] || exit 2
cat "$SERAMET_PRINT_FILE" >> "${paper}"
`,
  { mode: 0o755 },
);
const printed = () => readFileSync(paper, "latin1");
const times = (text: string, part: string) => text.split(part).length - 1;
async function startHub() {
  writeFileSync(
    hubConfig,
    JSON.stringify({
      environment: "test",
      port: HUB_PORT,
      cloudBaseUrl: origin,
      allowedOrigins: [origin],
      dataDirectory: join(work, "data"),
    }),
  );
  hub = run([".seramet/local-runtime/seramet-runtime.mjs", "run", "--config", hubConfig], {
    PATH: `${windows}:${process.env.PATH}`,
  });
  await answers(`http://127.0.0.1:${HUB_PORT}/local/v1/health`);
}
/** A power cut: no chance to tidy up. */
const killHub = () =>
  new Promise<void>((done) => {
    hub.once("exit", () => done());
    hub.kill("SIGKILL");
  });

let shots = 0;
const shot = (page: Page, name: string) =>
  page.screenshot({ path: join(work, `${String(++shots).padStart(2, "0")}-${name}.png`) });

const profile = join(work, "browser");
async function openBrowser(): Promise<{ context: BrowserContext; page: Page }> {
  const context = await chromium.launchPersistentContext(profile, {
    viewport: { width: 1366, height: 768 },
    // Only this computer exists: outside addresses fail at once instead of hanging the page.
    args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (error) => step(`page error: ${error.message}`));
  return { context, page };
}

/** What a full Seramet sign-in leaves in the tab; the stand-in internet adds the session. */
async function signIn(page: Page) {
  await page.goto(`${origin}/login?account=1`);
  await page.evaluate((f) => {
    sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
    sessionStorage.removeItem("seramet.session.hub-pin-sign-in");
    localStorage.setItem("seramet.session.tenant-id", f.tenantId);
    localStorage.setItem("seramet.session.user-id", f.userId);
    localStorage.setItem(
      "seramet.session.branch-scope.v2",
      JSON.stringify({ type: "BRANCH", branchId: f.firstBranchId }),
    );
  }, fixture);
}

async function hubPin(page: Page, within = 60_000) {
  const dialog = page.getByRole("dialog", { name: "Sign in to the branch hub" });
  await expect(dialog).toBeVisible({ timeout: within });
  await dialog.getByLabel("PIN").fill(fixture.pin);
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog).toBeHidden();
}

/** One cash sale the way a cashier makes it: order, bill, settle. Returns the order number. */
const sold: string[] = [];
async function sell(page: Page, when: string) {
  await page.goto(`${origin}/pos`);
  await page.getByPlaceholder("Search dishes or scan barcode").fill("Pilot meal");
  await page.getByRole("button", { name: "Add Pilot meal to order" }).click();
  await page.getByRole("button", { name: "Place Order", exact: true }).click();
  await page.getByRole("button", { name: /^Orders\s+\d/ }).click();
  const order = page.getByRole("button", { name: /^\S*ORD\S*/ }).first();
  const id = /\S*ORD\S*/.exec((await order.innerText()) || "")![0];
  await order.click();
  await page.getByRole("button", { name: /^Bill / }).click();
  const before = printed().length;
  await page.getByRole("button", { name: "Print bill", exact: true }).click();
  await expect.poll(() => printed().slice(before)).toContain("INV #BILL-");
  await page.goto(`${origin}/invoices`);
  const settle = page.getByRole("button", { name: "Settle", exact: true }).first();
  await settle.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Cash", exact: true }).click();
  await dialog.getByRole("button", { name: "Settle invoice", exact: true }).click();
  await expect(page.getByText("Settlement recorded", { exact: true })).toBeVisible();
  await shot(page, `${when}-settled`);
  await page.getByRole("button", { name: "Print receipt", exact: true }).click();
  await expect(page.getByTestId("document-preview")).toContainText("Pilot meal", {
    ignoreCase: true,
  });
  await page.getByRole("button", { name: "Print", exact: true }).click();
  // On paper: the bill, then the receipt for the money taken.
  await expect
    .poll(() =>
      /RECEIPT[\s\S]*CASH[\s\S]*Recorded on the local till/i.test(printed().slice(before)),
    )
    .toBe(true);
  expect(times(printed().slice(before), "1,000")).toBeGreaterThan(1);
  sold.push(id);
  step(`sold ${id} (${when})`);
}

// Nothing this test started outlives it, however it ends.
process.on("exit", () => children.forEach((child) => child.kill("SIGKILL")));
process.on("SIGTERM", () => process.exit(1));

let context: BrowserContext | undefined;
let page!: Page;
try {
  await startCloud();
  await startInternet();
  await startHub();
  step("app, internet and branch service running");

  ({ context, page } = await openBrowser());
  await signIn(page);
  await page.goto(`${origin}/`);
  await page.getByRole("button", { name: /Windows app/ }).click();
  const app = page.getByRole("dialog", { name: "Seramet for Windows" });
  await shot(page, "windows-app");
  await app.getByLabel("Name for this PC").fill("Front desk");
  await app.getByRole("button", { name: /^Connect to/ }).click();
  await expect(app.getByText("its copy passed every check")).toBeVisible({ timeout: 90_000 });
  await shot(page, "connected");
  // Past the app's own check, 3 seconds after it starts, which can otherwise hide the gap below.
  await page.waitForTimeout(4_000);
  await app.getByRole("button", { name: "Turn on offline sales" }).click();
  await expect(app.getByRole("status")).toContainText("Moving sales to this PC");
  // The till has to ask for the PIN once the PC has taken over, not at its next connection check,
  // which took 44 to 55 seconds (KI-453-SWITCH-ON-NOT-NOTICED).
  // Not through the dialog: the PIN box may already cover it.
  await expect(page.getByText(/sells through this PC/)).toBeAttached({ timeout: 60_000 });
  const switchedOn = Date.now();
  await hubPin(page, 10_000);
  step(`PIN asked and accepted ${Date.now() - switchedOn} ms after switching on`);
  await shot(page, "on");
  step("offline sales on");
  await page.goto(`${origin}/pos`);
  await expect(page.getByLabel("Connection: Branch hub", { exact: true })).toBeVisible();
  const shift = page.getByRole("dialog", { name: "Start your shift" });
  await shift.getByLabel("Cash counted in the drawer").fill("500");
  await shift.getByRole("button", { name: "Open drawer" }).click();
  await expect(shift).toBeHidden();
  await sell(page, "online");

  // The till saves its selling pages in the background, also those nobody opened yet.
  await expect
    .poll(
      () => page.evaluate(async () => Boolean(await caches.match(`${location.origin}/receipts`))),
      { timeout: 20_000 },
    )
    .toBe(true);
  setInternet(false);
  await page.goto(`${origin}/receipts`);
  await expect(page.getByRole("heading", { name: "Receipts" }).first()).toBeVisible();
  await sell(page, "offline");

  // The power goes: the browser and the service both stop, and start without internet.
  await context.close();
  await killHub();
  await startHub();
  ({ context, page } = await openBrowser());
  await page.goto(`${origin}/pos`);
  await expect(page.getByText("No internet: selling through the branch hub")).toBeVisible();
  await shot(page, "after-restart");
  await page.getByLabel("PIN").fill(fixture.pin);
  await page.getByRole("button", { name: "Open the POS" }).click();
  await expect(page.getByLabel(/internet down/)).toBeVisible();
  await sell(page, "after-restart");
  expect(await count(RECEIPTS)).toBeLessThan(3);

  setInternet(true);
  await expect.poll(() => count(RECEIPTS), { timeout: 30_000 }).toBe(3);
  await expect
    .poll(async () => (await (await fetch(HUB_STATUS)).json()).installation, { timeout: 5_000 })
    .toBe("READY");

  // Hand back: the PC sends the last of it and the branch sells online again. After a restart
  // the tab holds only a PIN check, so the manager signs in to Seramet again first.
  await signIn(page);
  await page.goto(`${origin}/`);
  await page.getByRole("button", { name: /Windows app/ }).click();
  const after = page.getByRole("dialog", { name: "Seramet for Windows" });
  await after.getByRole("button", { name: "Turn off offline sales" }).click();
  await after.getByRole("button", { name: "Yes, go back to selling online" }).click();
  await expect(after.getByRole("button", { name: "Turn on offline sales" })).toBeVisible({
    timeout: 25_000,
  });
  await shot(page, "off");
  await page.goto(`${origin}/pos`);
  await expect(page.getByLabel("Connection: Online")).toBeVisible();

  // Every sale and shilling, once each, in Seramet's own records.
  const rows = async (sql: string) =>
    (await db.prepare(sql).bind(fixture.tenantId).all<Record<string, unknown>>()).results ?? [];
  const orders = await rows("SELECT id, status FROM orders WHERE tenant_id=? ORDER BY id");
  expect(orders.map((row) => row["id"])).toEqual([...sold].sort());
  expect(
    await rows(
      "SELECT COUNT(*) AS n, SUM(amount_minor) AS paid FROM payment_transactions WHERE tenant_id=?",
    ),
  ).toMatchObject([{ n: 3, paid: 300_000 }]);
  expect(
    await rows("SELECT id FROM hybrid_sync_conflicts WHERE tenant_id=? AND status='OPEN'"),
  ).toEqual([]);
  // Paper: one kitchen ticket, one bill and one receipt a sale, nothing twice.
  writeFileSync(join(work, "paper.txt"), printed().replace(/[^\n\x20-\x7e]/g, ""));
  for (const part of ["END OF KITCHEN ORDER", "INV #BILL-", "RCPT #RC-"])
    expect(times(printed(), part), part).toBe(3);
  step(`PASSED: ${sold.length} sales, Ksh 3,000, each once`);
} catch (error) {
  if (context) await shot(page, "failed").catch(() => undefined);
  if (context)
    step(
      `at ${page.url()}\n${await page
        .locator("body")
        .innerText()
        .catch(() => "")}`,
    );
  console.error(error);
  process.exitCode = 1;
} finally {
  await context?.close().catch(() => undefined);
  process.exit();
}
