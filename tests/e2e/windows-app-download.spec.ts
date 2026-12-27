import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures";

const fixture = JSON.parse(readFileSync(".seramet/e2e-fixture.json", "utf8")) as {
  tenantId: string;
  firstBranchId: string;
  trustedAccessToken: string;
};

test("the foot of the navigation offers the Windows app and says what it can't do yet", async ({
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
  await expect(dialog.getByText("It can't take sales offline yet.")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Download for Windows" })).toHaveAttribute(
    "href",
    /\/windows-runtime-v[\d.]+\/SerametSetup-[\d.]+-UNSIGNED\.exe$/,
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
  await dialog.getByRole("button", { name: "Check again" }).click();
  await expect(dialog.getByText(/isn't allowed to connect a PC yet/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("not-allowed.png") });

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
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Collapse navigation" }).click();
  await expect(button).toBeInViewport();
});
