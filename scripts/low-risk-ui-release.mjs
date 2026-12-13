import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript";

export const repo = "Xmanuel01/seramet-connect";
export const statusContext = "owner-approved-production-candidate";
export const standingDescription =
  "Standing owner policy: allowlisted UI change, current CI passed";
export const withdrawnDescription =
  "Standing authorization withdrawn: current checks or diff no longer qualify";
const actionsAppId = 15368;

// Deliberately narrow. Expand only through a manually approved policy PR.
// Navigation currently combines presentation and permission declarations;
// financial projections and shared payment components are not UI-only.
export const allowedPaths = new Set(["src/routes/index.tsx", "src/styles.css"]);

// Every check that a qualifying PR must produce at its current head. The core
// three come from Seramet CI. The browser and certification checks come from
// workflows whose path filters (src/**) always match the allowlisted paths, so
// their absence means they have not registered yet or were skipped: deny.
// The test suite pins these names to the workflow definitions.
export const requiredChecks = [
  "validate",
  "postgres-crm",
  "postgres-recovery-fixture",
  "two-terminal",
  "Workflow syntax, source policy, branch freshness, route/API manifest",
];

const jsxAttributes = new Set(["className", "title", "sub", "aria-label"]);
const literalValue = /^[\w\s#.%:/(),&-]+$/;

// A path alone is not enough: allow only replacements of literal presentation
// attributes or CSS custom-property values. Any executable/data change requires
// a fresh explicit owner approval, including a dashboard reporting change.
// This line check is only a first filter; TSX is also verified by the parser.
function presentationShape(filename, line) {
  if (filename === "src/styles.css") {
    const declaration = /^(\s*--[\w-]+:\s*)([\w#.% -]+)(;\s*)$/.exec(line);
    return declaration ? declaration[1] + "<value>" + declaration[3] : null;
  }
  const literal = /\b(className|title|sub|aria-label)="([\w\s#.%:/(),&-]+)"/g;
  const matches = [...line.matchAll(literal)];
  if (matches.length !== 1 || /url\s*\(/i.test(matches[0][2])) return null;
  return line.replace(literal, '$1="<value>"');
}

export function presentationOnly(file) {
  if (typeof file.patch !== "string" || !file.patch.startsWith("@@")) return false;
  let removed = [];
  let added = [];
  let count = 0;
  const flush = () => {
    if (!removed.length && !added.length) return true;
    if (removed.length !== added.length) return false;
    for (let i = 0; i < removed.length; i++) {
      const before = presentationShape(file.filename, removed[i]);
      const after = presentationShape(file.filename, added[i]);
      if (before === null || before !== after) return false;
    }
    count += added.length;
    removed = [];
    added = [];
    return true;
  };
  for (const line of file.patch.split("\n")) {
    if (line.startsWith("-")) removed.push(line.slice(1));
    else if (line.startsWith("+")) added.push(line.slice(1));
    else if (!flush()) return false;
  }
  return flush() && count > 0 && count === file.additions && count === file.deletions;
}

export function eligibleFiles(files, changedFiles) {
  return (
    Number.isSafeInteger(changedFiles) &&
    changedFiles > 0 &&
    files.length === changedFiles &&
    files.every(
      (file) =>
        file.status === "modified" &&
        !file.previous_filename &&
        allowedPaths.has(file.filename) &&
        presentationOnly(file),
    )
  );
}

// Parses TSX and masks only the values of string-literal initializers of
// allowed JSX attributes, as identified by the TypeScript parser. Lookalike
// text in JS strings, template literals, comments or JSX children stays
// unmasked, so changing it makes the masked sources differ. Returns null when
// the file does not parse cleanly (fail closed).
export function maskedJsx(source) {
  const file = ts.createSourceFile(
    "candidate.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  if (!Array.isArray(file.parseDiagnostics) || file.parseDiagnostics.length) return null;
  const spans = [];
  const visit = (node) => {
    if (
      ts.isJsxAttribute(node) &&
      jsxAttributes.has(node.name.getText(file)) &&
      node.initializer &&
      ts.isStringLiteral(node.initializer)
    ) {
      const raw = node.initializer.getText(file);
      const value = raw.slice(1, -1);
      if (raw.startsWith('"') && literalValue.test(value) && !/url\s*\(/i.test(value))
        spans.push([node.initializer.getStart(file), node.initializer.getEnd()]);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  let masked = "";
  let cursor = 0;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    masked += source.slice(cursor, start) + '"<value>"';
    cursor = end;
  }
  return masked + source.slice(cursor);
}

// Rebuilds the pre-change file from the head file and the PR patch, verifying
// every context and added line against the head. Returns null on any mismatch.
export function reconstructBase(head, patch) {
  const headLines = head.split("\n");
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const base = [];
  let cursor = 0;
  let hunk = null;
  for (const line of lines) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      if (hunk && (hunk.old !== 0 || hunk.new !== 0)) return null;
      hunk = { old: Number(header[2] ?? 1), new: Number(header[4] ?? 1) };
      const start = Number(header[3]) - 1;
      if (hunk.new === 0 || start < cursor || start > headLines.length) return null;
      base.push(...headLines.slice(cursor, start));
      cursor = start;
      continue;
    }
    if (!hunk) return null;
    const body = line.slice(1);
    if (line.startsWith(" ") || line.startsWith("+")) {
      if (headLines[cursor] !== body) return null;
      cursor++;
      hunk.new--;
      if (line.startsWith(" ")) {
        base.push(body);
        hunk.old--;
      }
    } else if (line.startsWith("-")) {
      base.push(body);
      hunk.old--;
    } else return null;
  }
  if (!hunk || hunk.old !== 0 || hunk.new !== 0) return null;
  base.push(...headLines.slice(cursor));
  return base.join("\n");
}

// heads: Map of filename -> full head-commit text for every TSX file.
export function eligibleSources(files, heads) {
  return files.every((file) => {
    if (file.filename === "src/styles.css") return true;
    if (!file.filename.endsWith(".tsx")) return false;
    const head = heads.get(file.filename);
    if (typeof head !== "string") return false;
    const base = reconstructBase(head, file.patch);
    if (base === null || base === head) return false;
    const before = maskedJsx(base);
    const after = maskedJsx(head);
    return before !== null && before === after;
  });
}

export function eligibleChecks(checks, sha) {
  const latest = new Map();
  for (const check of checks) {
    if (check.head_sha !== sha) continue;
    if (!latest.has(check.name) || latest.get(check.name).id < check.id)
      latest.set(check.name, check);
  }
  return (
    requiredChecks.every((name) => {
      const check = latest.get(name);
      return (
        check?.app?.id === actionsAppId &&
        check.status === "completed" &&
        check.conclusion === "success"
      );
    }) &&
    [...latest.values()].every(
      (check) =>
        check.status === "completed" &&
        ["success", "neutral", "skipped"].includes(check.conclusion),
    )
  );
}

const transient = (response) =>
  response.status === 429 ||
  response.status >= 500 ||
  (response.status === 403 &&
    (response.headers.get("retry-after") !== null ||
      response.headers.get("x-ratelimit-remaining") === "0"));

// GitHub REST client with bounded retries for rate limits, 5xx responses,
// network errors and per-request timeouts. Other failures are not retried.
export function createApi({
  token,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  maxAttempts = 4,
  baseDelayMs = 1000,
  maxDelayMs = 30000,
  requestTimeoutMs = 15000,
}) {
  const delay = (response, attempt) => {
    let ms = baseDelayMs * 2 ** (attempt - 1);
    const retryAfter = Number(response?.headers.get("retry-after"));
    const reset = Number(response?.headers.get("x-ratelimit-reset"));
    if (response?.headers.get("retry-after") && Number.isFinite(retryAfter)) ms = retryAfter * 1000;
    else if (response?.headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset))
      ms = reset * 1000 - now();
    return Math.min(Math.max(ms, 0), maxDelayMs);
  };
  return async (path, body) => {
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await fetchImpl(`https://api.github.com/repos/${repo}/${path}`, {
          method: body ? "POST" : "GET",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": "2022-11-28",
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
      } catch (error) {
        if (attempt >= maxAttempts)
          throw new Error(`GitHub API unreachable after ${attempt} attempts: ${error.message}`);
        await sleep(delay(null, attempt));
        continue;
      }
      if (response.ok) {
        if (response.headers.get("link")?.includes('rel="next"'))
          throw new Error("Incomplete API inventory");
        return response.json();
      }
      if (!transient(response) || attempt >= maxAttempts)
        throw new Error(`GitHub API failed: ${response.status} after ${attempt} attempt(s)`);
      await sleep(delay(response, attempt));
    }
  };
}

async function headContents(api, files, sha) {
  const heads = new Map();
  for (const file of files) {
    if (!file.filename.endsWith(".tsx")) continue;
    const blob = await api(`contents/${encodeURI(file.filename)}?ref=${sha}`);
    if (blob?.type !== "file" || blob.encoding !== "base64" || typeof blob.content !== "string")
      return null;
    heads.set(file.filename, Buffer.from(blob.content, "base64").toString("utf8"));
  }
  return heads;
}

// Full eligibility of the current head SHA. Every denial returns a reason.
export async function evaluate(api, sha) {
  const candidates = await api(`commits/${sha}/pulls?per_page=100`);
  const matches = candidates.filter(
    (pr) =>
      pr.state === "open" &&
      !pr.draft &&
      pr.base?.ref === "main" &&
      pr.base?.repo?.full_name === repo &&
      pr.head?.repo?.full_name === repo &&
      pr.head?.sha === sha &&
      pr.user?.login === "Xmanuel01",
  );
  if (matches.length !== 1) return { eligible: false, reason: "no single qualifying PR" };
  const number = matches[0].number;
  const pull = await api(`pulls/${number}`);
  const files = await api(`pulls/${number}/files?per_page=100`);
  if (!eligibleFiles(files, pull.changed_files))
    return { eligible: false, reason: "diff is not allowlisted presentation" };
  const heads = await headContents(api, files, sha);
  if (!heads || !eligibleSources(files, heads))
    return { eligible: false, reason: "parsed source change is not presentation-only" };
  const inventory = await api(`commits/${sha}/check-runs?per_page=100`);
  if (inventory.total_count !== inventory.check_runs.length)
    return { eligible: false, reason: "incomplete check inventory" };
  if (!eligibleChecks(inventory.check_runs, sha))
    return { eligible: false, reason: "required checks missing, pending or failing" };
  const current = await api(`pulls/${number}`);
  if (
    current.state !== "open" ||
    current.draft ||
    current.base?.ref !== "main" ||
    current.base?.sha !== pull.base?.sha ||
    current.head?.sha !== sha ||
    current.changed_files !== pull.changed_files
  )
    return { eligible: false, reason: "PR changed during evaluation" };
  return { eligible: true, number };
}

// Runs for every requested/completed watched workflow. Authorizes only after a
// successful completion with a fully eligible head. Any other outcome
// (failure, cancellation, rerun start, ineligible state, evaluation error)
// withdraws a success status previously issued by this standing policy. An
// explicit owner approval issued by solo-release-approval.mjs is never touched.
export async function run({ event, api, runUrl }) {
  const workflowRun = event.workflow_run;
  if (
    workflowRun?.event !== "pull_request" ||
    workflowRun.head_repository?.full_name !== repo ||
    !/^[a-f0-9]{40}$/.test(workflowRun.head_sha ?? "")
  )
    return { action: "ignored" };
  const sha = workflowRun.head_sha;
  const combined = await api(`commits/${sha}/status?per_page=100`);
  const latest = (combined.statuses ?? []).find((status) => status.context === statusContext);
  const standing = latest?.state === "success" && latest.description === standingDescription;
  const withdraw = async (reason) => {
    await api(`statuses/${sha}`, {
      state: "failure",
      context: statusContext,
      description: withdrawnDescription,
      target_url: runUrl,
    });
    return { action: "withdrawn", reason };
  };

  let verdict;
  try {
    verdict = await evaluate(api, sha);
  } catch (error) {
    if (standing) await withdraw(`evaluation error: ${error.message}`);
    throw error;
  }
  const triggerSucceeded = event.action === "completed" && workflowRun.conclusion === "success";
  if (verdict.eligible && triggerSucceeded) {
    if (latest?.state === "success") return { action: "unchanged" };
    // Do not claim a human reviewed the commit. This status records standing
    // owner policy authorization only. Main retains all other protections.
    await api(`statuses/${sha}`, {
      state: "success",
      context: statusContext,
      description: standingDescription,
      target_url: runUrl,
    });
    return { action: "authorized" };
  }
  const reason = verdict.eligible
    ? `watched workflow ${event.action}/${workflowRun.conclusion ?? "pending"}`
    : verdict.reason;
  if (standing) return withdraw(reason);
  return { action: "skipped", reason };
}

async function main() {
  if (process.env.GITHUB_REPOSITORY !== repo) throw new Error("Wrong repository");
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const result = await run({
    event,
    api: createApi({ token: process.env.GITHUB_TOKEN }),
    runUrl: `https://github.com/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`,
  });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
