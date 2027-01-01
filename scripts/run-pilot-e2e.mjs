import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const env = {
  ...process.env,
  CI: "true",
  SERAMET_E2E: "true",
  SERAMET_IDENTITY_PROVIDER: "internal",
  SERAMET_JWT_SECRET: "seramet-e2e-disposable-jwt-secret",
  SERAMET_JWT_ISSUER: "seramet-e2e",
  SERAMET_JWT_AUDIENCE: "seramet-e2e-browser",
  SERAMET_PRINT_SIGNING_KEY: randomBytes(32).toString("hex"),
};
run(["exec", "vite-node", "scripts/seed-pilot-e2e.ts"], env);
const focused = process.argv.slice(2);
// Offline sales end to end: the built app and branch service, not the dev server.
if (focused.length === 1 && focused[0] === "offline-sales") {
  run(["exec", "vite-node", "scripts/seed-offline-sales.ts"], env);
  run(["exec", "vite-node", "scripts/test-offline-sales-browser.ts"], env);
  process.exit();
}
const operational = "tests/e2e/printing-operational.spec.ts";
const audit = "tests/e2e/site-lifecycle-audit.spec.ts";
const auditCorrections = "tests/e2e/audit-corrections.spec.ts";
const guestReview = "tests/e2e/guest-order-review.spec.ts";
const categoryAcceptance = "tests/e2e/category-workflows.spec.ts";
const activatedStaff = ["tests/e2e/cashier-channels.spec.ts", "tests/e2e/chef-kds.spec.ts"];
const allowed = new Set([
  "tests/e2e/mobile-all-pages.spec.ts",
  "tests/e2e/page-controls.spec.ts",
  "tests/e2e/menu-images.spec.ts",
  "tests/e2e/front-of-house.spec.ts",
  "tests/e2e/invoice-split.spec.ts",
  "tests/e2e/pos-dispatch-recovery.spec.ts",
  "tests/e2e/accounting-reporting.spec.ts",
  "tests/e2e/finance-live.spec.ts",
  "tests/e2e/daily-closing.spec.ts",
  "tests/e2e/pilot-two-terminal.spec.ts",
  "tests/e2e/menu-import-pipeline.spec.ts",
  "tests/e2e/settings-setup-auth.spec.ts",
  "tests/e2e/attendance-geofence.spec.ts",
  "tests/e2e/attendance-design.spec.ts",
  "tests/e2e/staff-pilot.spec.ts",
  "tests/e2e/store-issues.spec.ts",
  "tests/e2e/printing-admin.spec.ts",
  "tests/e2e/pos-stability.spec.ts",
  "tests/e2e/pos-startup.spec.ts",
  "tests/e2e/channel-rider-delivery.spec.ts",
  "tests/e2e/marketplace-policy.spec.ts",
  "tests/e2e/windows-app-download.spec.ts",
  "tests/e2e/change-password.spec.ts",
  "tests/e2e/pos-phone-navigation.spec.ts",
  "tests/e2e/pos-delivery-customer.spec.ts",
  "tests/e2e/item-counts.spec.ts",
  "tests/e2e/busy-till.spec.ts",
  "tests/e2e/loading-figures.spec.ts",
  "tests/e2e/simpler-pages.spec.ts",
  "tests/e2e/employee-extra-permissions.spec.ts",
]);
// Needs a branch with no open drawer (the start-of-shift prompt), so it runs on a fresh seed.
const tillCash = "tests/e2e/till-cash.spec.ts";
// Leaves app sales on the day, which other suites' closing totals would count.
const dayCloseHandover = "tests/e2e/day-close-handover.spec.ts";
// Leaves an app order and its invoice, which other suites would count.
const appOrderAlert = "tests/e2e/app-order-alert.spec.ts";
// Needs today still open: a sale made after an earlier suite closes the day counts tomorrow.
const dashboardSales = "tests/e2e/dashboard-sales.spec.ts";
if (
  focused.some(
    (suite) =>
      !allowed.has(suite) &&
      suite !== audit &&
      suite !== auditCorrections &&
      suite !== categoryAcceptance &&
      suite !== guestReview &&
      !activatedStaff.includes(suite) &&
      suite !== operational &&
      suite !== tillCash &&
      suite !== dayCloseHandover &&
      suite !== appOrderAlert &&
      suite !== dashboardSales &&
      suite !== "tests/e2e/pos-session-soak.spec.ts",
  )
)
  throw new Error("Unknown local pilot acceptance suite");
if (
  focused.includes(operational) ||
  focused.includes(audit) ||
  focused.includes(auditCorrections) ||
  focused.includes(categoryAcceptance) ||
  focused.includes(guestReview)
) {
  env.SERAMET_BRIDGE_MODE = "local-test";
  run(["exec", "vite-node", "scripts/seed-printing-operational.ts"], env);
}
if (focused.includes(categoryAcceptance) || focused.includes(guestReview))
  run(["exec", "vite-node", "scripts/seed-category-acceptance.ts"], env);
if (focused.length) run(["exec", "playwright", "test", ...focused], env);
else {
  // GitHub runs the mobile suite in a separate parallel job on the same candidate.
  // Local/default validation still includes every suite.
  const suites =
    process.env.SERAMET_E2E_MOBILE_SEPARATE === "true" && process.env.GITHUB_ACTIONS === "true"
      ? [...allowed].filter((suite) => suite !== "tests/e2e/mobile-all-pages.spec.ts")
      : [...allowed];
  run(["exec", "playwright", "test", ...suites], env);
  // Activation changes branch-wide routing. Keep missing-route baseline tests isolated.
  run(["exec", "vite-node", "scripts/seed-pilot-e2e.ts"], env);
  run(["exec", "playwright", "test", ...activatedStaff], env);
  run(["exec", "vite-node", "scripts/seed-pilot-e2e.ts"], env);
  run(["exec", "playwright", "test", tillCash], env);
  run(["exec", "vite-node", "scripts/seed-pilot-e2e.ts"], env);
  run(["exec", "playwright", "test", dayCloseHandover], env);
  run(["exec", "vite-node", "scripts/seed-pilot-e2e.ts"], env);
  run(["exec", "playwright", "test", appOrderAlert], env);
  run(["exec", "vite-node", "scripts/seed-pilot-e2e.ts"], env);
  run(["exec", "playwright", "test", dashboardSales], env);
}

function run(args, environment) {
  const result = spawnSync(npm, args, {
    cwd: process.cwd(),
    env: environment,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
