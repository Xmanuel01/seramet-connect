import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const policy = JSON.parse(
  readFileSync(new URL("../certification/main-branch-protection.json", import.meta.url), "utf8"),
);

test("automatic release input requires current core checks from GitHub Actions", () => {
  assert.equal(policy.required_status_checks.strict, true);
  assert.deepEqual(
    policy.required_status_checks.checks.filter((check) => check.app_id === 15368),
    [
      { context: "validate", app_id: 15368 },
      { context: "postgres-crm", app_id: 15368 },
      { context: "postgres-recovery-fixture", app_id: 15368 },
      { context: "pos-concurrency", app_id: 15368 },
      { context: "two-terminal", app_id: 15368 },
      { context: "mobile-all-pages", app_id: 15368 },
      { context: "offline-sales", app_id: 15368 },
    ],
  );
  const workflow = (name) =>
    readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
  const ci = workflow("ci.yml");
  // These two also start on every pull request (scripts/changed-paths.test.mjs).
  const mandatory = [ci, workflow("pos-postgres.yml"), workflow("pilot-browser.yml")];
  for (const { context } of policy.required_status_checks.checks.filter(
    (check) => check.app_id === 15368,
  )) {
    assert.ok(
      mandatory.some((text) => text.includes(`\n  ${context}:`)),
      `${context} must remain an existing mandatory CI job`,
    );
  }
  assert.equal(
    ci.includes("\n  owner-approved-production-candidate:"),
    false,
    "CI must not grant its own production-owner approval",
  );
});

test("approval cannot be reused after a new push or bypassed by administrators", () => {
  assert.equal(policy.enforce_admins, true);
  assert.equal(policy.required_pull_request_reviews.required_approving_review_count, 0);
  assert.equal(policy.required_pull_request_reviews.dismiss_stale_reviews, true);
  assert.equal(policy.required_pull_request_reviews.require_last_push_approval, false);
  assert.ok(
    policy.required_status_checks.checks.some(
      (check) => check.context === "owner-approved-production-candidate" && check.app_id === -1,
    ),
  );
  assert.equal(policy.required_conversation_resolution, true);
  assert.equal(policy.allow_force_pushes, false);
  assert.equal(policy.allow_deletions, false);
});
