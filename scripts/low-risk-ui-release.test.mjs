import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  allowedPaths,
  createApi,
  eligibleChecks,
  eligibleFiles,
  eligibleSources,
  reconstructBase,
  repo,
  requiredChecks,
  run,
  standingDescription,
  statusContext,
  withdrawnDescription,
} from "./low-risk-ui-release.mjs";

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

test("only current successful required checks and completed non-failing checks qualify", () => {
  const sha = "a".repeat(40);
  const checks = requiredChecks.map((name, id) => ({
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

// --- Regression coverage for PR #277 review findings ---

const sha = "c".repeat(40);
const passingChecks = () =>
  requiredChecks.map((name, id) => ({
    name,
    id: id + 1,
    head_sha: sha,
    app: { id: 15368 },
    status: "completed",
    conclusion: "success",
  }));

test("every policy-required check must be present and successful, not just the core three", () => {
  assert.equal(eligibleChecks(passingChecks(), sha), true);
  for (const name of requiredChecks) {
    const without = passingChecks().filter((check) => check.name !== name);
    assert.equal(eligibleChecks(without, sha), false, `${name} missing must deny`);
    const pending = passingChecks().map((check) =>
      check.name === name ? { ...check, status: "queued", conclusion: null } : check,
    );
    assert.equal(eligibleChecks(pending, sha), false, `${name} pending must deny`);
    const skipped = passingChecks().map((check) =>
      check.name === name ? { ...check, conclusion: "skipped" } : check,
    );
    assert.equal(eligibleChecks(skipped, sha), false, `${name} skipped must deny`);
  }
  const core = passingChecks().slice(0, 3);
  assert.equal(eligibleChecks(core, sha), false, "core checks alone are not enough");
});

test("required check names stay pinned to workflows that always run for allowlisted paths", () => {
  const workflow = (name) =>
    readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
  const ci = workflow("ci.yml");
  for (const job of ["validate", "postgres-crm", "postgres-recovery-fixture"])
    assert.ok(ci.includes(`\n  ${job}:`), `${job} job exists`);
  assert.match(ci, /on:\n {2}pull_request:\n/);
  const browser = workflow("pilot-browser.yml");
  assert.ok(browser.includes("\n  two-terminal:\n"));
  assert.ok(!/\n {4}name:/.test(browser.split("\n  two-terminal:\n")[1].split("\n    steps:")[0]));
  const contract = workflow("seramet-certification-contract.yml");
  assert.ok(contract.includes(`\n    name: ${requiredChecks[4]}\n`));
  assert.ok(contract.includes('- "src/**"'));
  assert.match(browser, /PATHS: \|\n(?: {12}.*\n)* {12}src\/\*\*\n/);
  for (const path of allowedPaths) assert.ok(path.startsWith("src/"), `${path} is under src/**`);
  const gate = workflow("low-risk-ui-release.yml");
  for (const name of ["Seramet CI", "Verify Pilot Browser Workflows", "Seramet Certification"])
    assert.ok(gate.includes(`- ${name}`), `${name} is watched`);
});

const route = (attr) =>
  [
    "export function Route() {",
    "  const marker = 'title=\"old\"';",
    "  return (",
    "    <Panel",
    `      ${attr}`,
    '      className="p-5"',
    "    >",
    '      <PanelHead title="Sales" />',
    "    </Panel>",
    "  );",
    "}",
    "",
  ].join("\n");
const fileFor = (base, head) => {
  const a = base.split("\n");
  const b = head.split("\n");
  const i = a.findIndex((line, n) => line !== b[n]);
  return {
    filename: "src/routes/index.tsx",
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: `@@ -${i + 1},1 +${i + 1},1 @@\n-${a[i]}\n+${b[i]}`,
  };
};
const sourcesOk = (base, head) => {
  const file = fileFor(base, head);
  return eligibleFiles([file], 1) && eligibleSources([file], new Map([[file.filename, head]]));
};

test("parser accepts real JSX presentation attributes, including multi-line props", () => {
  assert.equal(sourcesOk(route('title="Old label"'), route('title="New label"')), true);
  const inline = route('title="x"').replace(
    '<PanelHead title="Sales" />',
    '<PanelHead title="Net sales" />',
  );
  assert.equal(sourcesOk(route('title="x"'), inline), true);
});

test("attribute-looking text in strings, templates, comments or JSX text is not approved", () => {
  const base = route('title="x"');
  const viaString = base.replace("'title=\"old\"'", "'title=\"new\"'");
  assert.equal(sourcesOk(base, viaString), false, "JS string literal");
  const template = (v) =>
    base.replace("  return (", `  const t = \`\ntitle="${v}"\n\`;\n  return (`);
  assert.equal(sourcesOk(template("a"), template("b")), false, "template literal line");
  const comment = (v) => base.replace("  return (", `  /*\n  title="${v}"\n  */\n  return (`);
  assert.equal(sourcesOk(comment("a"), comment("b")), false, "block comment line");
  const text = (v) => base.replace("      <PanelHead", `      title="${v}"\n      <PanelHead`);
  assert.equal(sourcesOk(text("a"), text("b")), false, "JSX child text");
  const expr = (v) => route(`title={"${v}"}`).replace(`title={"${v}"}`, `title={x ? "${v}" : y}`);
  assert.equal(sourcesOk(route('data-x="1"'), route('data-x="2"')), false, "unlisted attribute");
  assert.equal(sourcesOk(expr("a"), expr("b")), false, "expression container");
  assert.equal(sourcesOk(base, base.replace("export function", "export functio")), false);
});

test("patch reconstruction fails closed on a patch that does not match the head file", () => {
  const head = route('title="New"');
  const file = fileFor(route('title="Old"'), head);
  assert.equal(reconstructBase(head, file.patch), route('title="Old"'));
  assert.equal(eligibleSources([file], new Map([[file.filename, route('title="Other"')]])), false);
  assert.equal(eligibleSources([file], new Map()), false);
  assert.equal(reconstructBase(head, file.patch + "\n\\ No newline at end of file"), null);
});

const response = (status, body = {}, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  json: async () => body,
});
const scripted = (...steps) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const step = steps.shift();
    if (step instanceof Error) throw step;
    return step;
  };
  return { calls, fetchImpl };
};

test("transient API failures are retried with bounded backoff", async () => {
  const sleeps = [];
  const sleep = async (ms) => sleeps.push(ms);
  let s = scripted(
    response(503),
    response(429, {}, { "retry-after": "2" }),
    response(200, { ok: 1 }),
  );
  let api = createApi({ token: "t", fetchImpl: s.fetchImpl, sleep });
  assert.deepEqual(await api("x"), { ok: 1 });
  assert.deepEqual(sleeps, [1000, 2000]);

  sleeps.length = 0;
  s = scripted(
    response(403, {}, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "4000" }),
    new TypeError("socket hang up"),
    response(200, { ok: 2 }),
  );
  api = createApi({ token: "t", fetchImpl: s.fetchImpl, sleep, now: () => 3990_000 });
  assert.deepEqual(await api("x", { state: "success" }), { ok: 2 });
  assert.deepEqual(sleeps, [10000, 2000]);
  assert.equal(s.calls[2].init.method, "POST");

  sleeps.length = 0;
  s = scripted(response(500), response(502), response(503), response(504), response(200));
  api = createApi({ token: "t", fetchImpl: s.fetchImpl, sleep, maxDelayMs: 1500 });
  await assert.rejects(api("x"), /500|504.*after 4 attempt/);
  assert.equal(s.calls.length, 4, "bounded attempts");
  assert.ok(
    sleeps.every((ms) => ms <= 1500),
    "bounded delay",
  );

  for (const status of [401, 403, 404, 422]) {
    s = scripted(response(status), response(200));
    api = createApi({ token: "t", fetchImpl: s.fetchImpl, sleep });
    await assert.rejects(api("x"), new RegExp(String(status)));
    assert.equal(s.calls.length, 1, `${status} is not retried`);
  }
});

// Fake GitHub for end-to-end run() behaviour.
const head = route('title="New"');
const base = route('title="Old"');
const github = ({ checks = passingChecks(), status, draft = false } = {}) => {
  const posted = [];
  const pr = {
    number: 9,
    state: "open",
    draft,
    user: { login: "Xmanuel01" },
    base: { ref: "main", sha: "b".repeat(40), repo: { full_name: repo } },
    head: { sha, repo: { full_name: repo } },
    changed_files: 1,
  };
  const api = async (path, body) => {
    if (body) return posted.push(body);
    if (path.startsWith(`commits/${sha}/status?`)) return { statuses: status ? [status] : [] };
    if (path.startsWith(`commits/${sha}/pulls`)) return [pr];
    if (path === "pulls/9") return pr;
    if (path.startsWith("pulls/9/files")) return [fileFor(base, head)];
    if (path.startsWith("contents/"))
      return { type: "file", encoding: "base64", content: Buffer.from(head).toString("base64") };
    if (path.startsWith(`commits/${sha}/check-runs`))
      return { total_count: checks.length, check_runs: checks };
    throw new Error(`unexpected ${path}`);
  };
  return { api, posted };
};
const event = (action, conclusion) => ({
  action,
  workflow_run: {
    event: "pull_request",
    head_sha: sha,
    head_repository: { full_name: repo },
    conclusion,
  },
});
const standingStatus = {
  context: statusContext,
  state: "success",
  description: standingDescription,
};
const runUrl = "https://example.invalid/run";

test("a successful completion with every required check authorizes once", async () => {
  const gh = github();
  assert.equal(
    (await run({ event: event("completed", "success"), api: gh.api, runUrl })).action,
    "authorized",
  );
  assert.deepEqual(gh.posted, [
    {
      state: "success",
      context: statusContext,
      description: standingDescription,
      target_url: runUrl,
    },
  ]);
  const again = github({ status: standingStatus });
  assert.equal(
    (await run({ event: event("completed", "success"), api: again.api, runUrl })).action,
    "unchanged",
  );
  assert.equal(again.posted.length, 0);
});

test("a failed rerun withdraws a previously issued standing approval", async () => {
  const failed = passingChecks().map((c) =>
    c.name === "two-terminal" ? { ...c, id: 99, conclusion: "failure" } : c,
  );
  const gh = github({
    checks: [...passingChecks(), ...failed.filter((c) => c.id === 99)],
    status: standingStatus,
  });
  const result = await run({ event: event("completed", "failure"), api: gh.api, runUrl });
  assert.equal(result.action, "withdrawn");
  assert.deepEqual(gh.posted, [
    {
      state: "failure",
      context: statusContext,
      description: withdrawnDescription,
      target_url: runUrl,
    },
  ]);
});

test("a rerun starting, a cancelled run or a now-ineligible PR also withdraws", async () => {
  const inProgress = passingChecks().map((c) =>
    c.name === "validate" ? { ...c, id: 50, status: "in_progress", conclusion: null } : c,
  );
  let gh = github({
    checks: [...passingChecks(), inProgress.find((c) => c.id === 50)],
    status: standingStatus,
  });
  assert.equal(
    (await run({ event: event("requested", null), api: gh.api, runUrl })).action,
    "withdrawn",
  );
  // Even if checks still look green, a non-successful watched run never keeps approval.
  gh = github({ status: standingStatus });
  assert.equal(
    (await run({ event: event("completed", "cancelled"), api: gh.api, runUrl })).action,
    "withdrawn",
  );
  gh = github({ status: standingStatus, draft: true });
  assert.equal(
    (await run({ event: event("completed", "success"), api: gh.api, runUrl })).action,
    "withdrawn",
  );
  gh = github({ status: standingStatus });
  const broken = async (path, body) => {
    if (path.startsWith("check-runs") || path.includes("check-runs"))
      throw new Error("GitHub API failed: 502");
    return gh.api(path, body);
  };
  await assert.rejects(run({ event: event("completed", "success"), api: broken, runUrl }), /502/);
  assert.equal(gh.posted[0].state, "failure", "evaluation error withdraws before failing");
});

test("withdrawal never overrides an explicit owner approval or touches unrelated runs", async () => {
  const owner = {
    ...standingStatus,
    description: "Owner explicitly approved this tested commit for production promotion",
  };
  const gh = github({ status: owner });
  const result = await run({ event: event("completed", "failure"), api: gh.api, runUrl });
  assert.equal(result.action, "skipped");
  assert.equal(gh.posted.length, 0);
  const fork = github({ status: standingStatus });
  const forked = event("completed", "failure");
  forked.workflow_run.head_repository.full_name = "someone/fork";
  assert.equal((await run({ event: forked, api: fork.api, runUrl })).action, "ignored");
});

test("a later successful rerun restores authorization after a withdrawal", async () => {
  const gh = github({
    status: { context: statusContext, state: "failure", description: withdrawnDescription },
  });
  assert.equal(
    (await run({ event: event("completed", "success"), api: gh.api, runUrl })).action,
    "authorized",
  );
});

test("the gate workflow evaluates every conclusion and rerun start", () => {
  const gate = readFileSync(
    new URL("../.github/workflows/low-risk-ui-release.yml", import.meta.url),
    "utf8",
  );
  assert.match(gate, /types: \[requested, completed\]/);
  assert.doesNotMatch(gate, /workflow_run\.conclusion/);
  assert.doesNotMatch(gate, /cache:/, "privileged gate must not restore shared caches");
  assert.match(gate, /npm ci --ignore-scripts/);
});
