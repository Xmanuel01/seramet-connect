import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Deliberately narrow. Expand only through a manually approved policy PR.
// Navigation currently combines presentation and permission declarations;
// financial projections and shared payment components are not UI-only.
export const allowedPaths = new Set(["src/routes/index.tsx", "src/styles.css"]);
const core = ["validate", "postgres-crm", "postgres-recovery-fixture"];

export function eligibleFiles(files, changedFiles) {
  return (
    Number.isSafeInteger(changedFiles) &&
    changedFiles > 0 &&
    files.length === changedFiles &&
    files.every(
      (file) =>
        file.status === "modified" &&
        !file.previous_filename &&
        allowedPaths.has(file.filename),
    )
  );
}

export function eligibleChecks(checks, sha) {
  const latest = new Map();
  for (const check of checks) {
    if (check.head_sha !== sha) continue;
    if (!latest.has(check.name) || latest.get(check.name).id < check.id)
      latest.set(check.name, check);
  }
  return (
    core.every((name) => {
      const check = latest.get(name);
      return (
        check?.app?.id === 15368 &&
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

async function main() {
  const repo = "Xmanuel01/seramet-connect";
  if (process.env.GITHUB_REPOSITORY !== repo) throw new Error("Wrong repository");
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const run = event.workflow_run;
  if (
    run?.event !== "pull_request" ||
    run.conclusion !== "success" ||
    run.head_repository?.full_name !== repo ||
    !/^[a-f0-9]{40}$/.test(run.head_sha ?? "")
  )
    return;
  const sha = run.head_sha;
  const api = async (path, body) => {
    const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`GitHub API failed: ${response.status}`);
    if (response.headers.get("link")?.includes('rel="next"'))
      throw new Error("Incomplete API inventory");
    return response.json();
  };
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
  if (matches.length !== 1) return;
  const number = matches[0].number;
  const pull = await api(`pulls/${number}`);
  const files = await api(`pulls/${number}/files?per_page=100`);
  if (!eligibleFiles(files, pull.changed_files)) return;
  const inventory = await api(`commits/${sha}/check-runs?per_page=100`);
  if (inventory.total_count !== inventory.check_runs.length) return;
  if (!eligibleChecks(inventory.check_runs, sha)) return;
  const current = await api(`pulls/${number}`);
  if (
    current.state !== "open" ||
    current.draft ||
    current.base?.ref !== "main" ||
    current.base?.sha !== pull.base?.sha ||
    current.head?.sha !== sha ||
    current.changed_files !== pull.changed_files
  )
    return;

  // Do not claim a human reviewed the commit. This status records standing
  // owner policy authorization only. Main retains all other protections.
  await api(`statuses/${sha}`, {
    state: "success",
    context: "owner-approved-production-candidate",
    description: "Standing owner policy: allowlisted UI change, current CI passed",
    target_url: `https://github.com/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`,
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
