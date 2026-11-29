import assert from "node:assert/strict";
import { test } from "node:test";
import { eligibleChecks, eligibleFiles } from "./low-risk-ui-release.mjs";

const view = {
  filename: "src/routes/index.tsx",
  status: "modified",
  additions: 1,
  deletions: 1,
  patch: '@@ -1 +1 @@\n-<PanelHead title="Old label" />\n+<PanelHead title="New label" />',
};

test("literal UI changes are eligible, executable or out-of-scope changes are not", () => {
  assert.equal(eligibleFiles([view], 1), true);
  assert.equal(eligibleFiles([view], 2), false);
  assert.equal(eligibleFiles([{ ...view, filename: "src/lib/dashboard-financials.ts" }], 1), false);
  assert.equal(eligibleFiles([{ ...view, filename: ".github/workflows/ci.yml" }], 1), false);
  assert.equal(eligibleFiles([{ ...view, status: "renamed" }], 1), false);
  assert.equal(eligibleFiles([{ ...view, patch: undefined }], 1), false);
  assert.equal(
    eligibleFiles(
      [
        {
          ...view,
          patch:
            '@@ -1 +1 @@\n-<PanelHead title="Old" />\n+<PanelHead title="New" onClick={mutate} />',
        },
      ],
      1,
    ),
    false,
  );
  assert.equal(
    eligibleFiles(
      [
        {
          ...view,
          patch:
            '@@ -1 +1 @@\n-<div className="p-2" />\n+<div className="bg-[url(https://example.com)]" />',
        },
      ],
      1,
    ),
    false,
  );
  assert.equal(
    eligibleFiles(
      [
        {
          ...view,
          filename: "src/styles.css",
          patch: "@@ -1 +1 @@\n-  --radius: 4px;\n+  --radius: 6px;",
        },
      ],
      1,
    ),
    true,
  );
});

test("only current successful core checks and completed non-failing checks qualify", () => {
  const sha = "a".repeat(40);
  const checks = ["validate", "postgres-crm", "postgres-recovery-fixture"].map((name, id) => ({
    name,
    id,
    head_sha: sha,
    app: { id: 15368 },
    status: "completed",
    conclusion: "success",
  }));
  assert.equal(eligibleChecks(checks, sha), true);
  assert.equal(eligibleChecks(checks, "b".repeat(40)), false);
  assert.equal(eligibleChecks(checks.slice(1), sha), false);
  assert.equal(eligibleChecks([{ ...checks[0], app: { id: 1 } }, ...checks.slice(1)], sha), false);
  assert.equal(
    eligibleChecks([...checks, { ...checks[0], id: 9, status: "in_progress" }], sha),
    false,
  );
  assert.equal(
    eligibleChecks(
      [...checks, { ...checks[0], id: 10, name: "review", conclusion: "failure" }],
      sha,
    ),
    false,
  );
});
