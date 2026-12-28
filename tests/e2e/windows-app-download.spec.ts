import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8")) as {
  tenantId: string;
  firstBranchId: string;
  trustedAccessToken: string;
};

test("the foot of the navigation connects this PC and turns offline sales on and off", async ({
  context,
  page,
}, testInfo) => {
  await context.route("**/api/seramet/**", (route) =>
    route.continue({
      headers: {
        ...route.request().headers(),
        authorization: `Bearer ${fixture.trustedAccessToken}`,
        "x-seramet-tenant-id": fixture.tenantId,
        "x-seramet-branch-id": fixture.firstBranchId,
      },
    }),
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/login?account=1");
  await page.evaluate(({ tenantId, firstBranchId }) => {
    sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
    localStorage.setItem("seramet.session.tenant-id", tenantId);
    localStorage.setItem(
      "seramet.session.branch-scope.v2",
      JSON.stringify({ type: "BRANCH", branchId: firstBranchId }),
    );
  }, fixture);
  await page.goto("/");
  const button = page.getByRole("button", { name: "Download Windows app" });
  await expect(button).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("nav.png") });
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Seramet for Windows" });
  await expect(
    dialog.getByText(/Selling needs the internet unless offline sales are turned on/),
  ).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Download for Windows" })).toHaveAttribute(
    "href",
    /\/windows-runtime-v[\d.]+\/Seramet-[\d.]+\.exe$/,
  );
  // No app on this machine: nothing to connect yet.
  await expect(dialog.getByText("The Seramet app isn't answering on this computer.")).toBeVisible();

  // The app is installed, but the branch isn't allowed yet (the seeded branch's real answer).
  let steps = "NOT_STARTED";
  let installation = "NOT_ENROLLED";
  await context.route("http://127.0.0.1:47821/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("installation/onboard")) {
      installation = "READY";
      steps = "PASSED";
    }
    await route.fulfill({
      headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" },
      json: path.endsWith("/health")
        ? { ok: true, service: "seramet-local-runtime", installation }
        : {
            ok: true,
            scope: { tenantId: fixture.tenantId, branchId: fixture.firstBranchId },
            onboarding: {
              eligibleForActivation: steps === "PASSED",
              steps: ["ENROLLED", "DATA_DOWNLOADED", "PRINTERS", "READINESS"].map((step) => ({
                step,
                status: steps,
                detail: "",
              })),
            },
          },
    });
  });
  // The branch must be activated with the code emailed to the restaurant. No email leaves this
  // test; the real codes are covered by branch-pc-setup.integration.test.ts.
  let codeSent = false;
  let activated = false;
  await context.route("**/api/seramet/branches/activation**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/send")) codeSent = true;
    if (path.endsWith("/confirm")) {
      if (route.request().postDataJSON().code !== "ABCD-2345")
        return route.fulfill({
          status: 400,
          json: { ok: false, message: "That code isn't right. Check the email and try again." },
        });
      activated = true;
    }
    return route.fulfill({
      json: {
        ok: true,
        branchId: fixture.firstBranchId,
        activated,
        onboarded: true,
        email: "o****@example.test",
        codeSentTo: codeSent && !activated ? "o****@example.test" : null,
      },
    });
  });
  await dialog.getByRole("button", { name: "Check again" }).click();
  await dialog.getByRole("button", { name: "Email me the code" }).click();
  await expect(dialog.getByText("Enter the code we emailed to o****@example.test.")).toBeVisible();
  await dialog.getByLabel("Activation code").fill("WRONG-1");
  await dialog.getByRole("button", { name: /^Activate/ }).click();
  await expect(dialog.getByRole("alert")).toHaveText(/That code isn't right/);
  await page.screenshot({ path: testInfo.outputPath("activate.png") });
  await dialog.getByLabel("Activation code").fill("ABCD-2345");
  await dialog.getByRole("button", { name: /^Activate/ }).click();
  await expect(dialog.getByLabel("Name for this PC")).toBeVisible();

  // Allowed: name it and connect. The real app and cloud are covered by
  // src/local-runtime/branch-pc-setup.integration.test.ts; this checks the screen.
  await context.route("**/api/seramet/hybrid/status", (route) =>
    route.fulfill({
      json: {
        scope: { tenantId: fixture.tenantId, branchId: fixture.firstBranchId, deviceId: "till-1" },
        capabilities: [{ capability: "cloud-sync", effective: true }],
      },
    }),
  );
  let connected = false;
  await context.route("**/api/seramet/hybrid/sync/v1/devices", (route) => {
    if (route.request().method() === "POST") {
      connected = true;
      return route.fulfill({ status: 201, json: { ok: true, credential: "ssd1.test" } });
    }
    const device = {
      id: "pc-1",
      branchId: fixture.firstBranchId,
      hardwareDeviceId: "till-1",
      status: "ACTIVE",
      lastSeenAt: null,
    };
    return route.fulfill({ json: { ok: true, devices: connected ? [device] : [] } });
  });
  // The real switch is covered by scripts/test-offline-sales-browser.ts.
  let approved = false;
  let state = "OFF";
  let heldForReview = 0;
  await context.route("**/api/seramet/branches/offline-sales", (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { action: string; forced?: boolean };
      state = body.action === "on" ? "ON" : body.forced ? "OFF" : "STOPPING";
      if (body.forced) heldForReview = 2;
    }
    return route.fulfill({ json: { ok: true, approved, state, pcId: "pc-1", heldForReview } });
  });
  await page.keyboard.press("Escape");
  await button.click();
  await dialog.getByLabel("Name for this PC").fill("Front desk");
  await page.screenshot({ path: testInfo.outputPath("connect.png") });
  await dialog.getByRole("button", { name: /^Connect to/ }).click();
  await expect(
    dialog.getByText("This PC is set up and its copy passed every check."),
  ).toBeVisible();
  await expect(dialog.getByText("This PC, not seen yet")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("connected.png") });

  // Not approved: it says so and offers nothing to press.
  const sales = dialog.getByRole("region", { name: "Offline sales" });
  await expect(sales.getByText(/hasn't approved offline sales/)).toBeVisible();
  await expect(sales.getByRole("button")).toHaveCount(0);
  approved = true;
  await page.keyboard.press("Escape");
  await button.click();
  await sales.getByRole("button", { name: "Turn on offline sales" }).click();
  await expect(sales.getByText(/^On\./)).toBeVisible();
  // The PC the branch sells through can't be disconnected by accident.
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  await dialog
    .getByRole("button", { name: /^Yes|^Disconnect/ })
    .first()
    .click();
  await expect(dialog.getByText(/Turn off offline sales first/)).toBeVisible();
  await sales.getByRole("button", { name: "Turn off offline sales" }).click();
  await sales.getByRole("button", { name: "Yes, go back to selling online" }).click();
  await expect(sales.getByText(/Sending the last sales/)).toBeVisible();
  await sales.getByRole("button", { name: "The PC is broken or lost" }).click();
  await sales.getByRole("button", { name: "Stop without that PC" }).click();
  await expect(sales.getByRole("alert")).toHaveText(/2 sales from the PC need a manager's review/);
  await page.screenshot({ path: testInfo.outputPath("offline-sales.png") });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Collapse navigation" }).click();
  await expect(button).toBeInViewport();
});
