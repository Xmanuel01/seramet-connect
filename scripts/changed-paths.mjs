// Says whether a pull request touches any of a workflow's paths, so a required check can always
// report: the heavy job is skipped when nothing relevant changed, instead of never starting.
// Reads PATHS (one pattern per line, ** and *), writes run=true|false to GITHUB_OUTPUT.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const toRegExp = (pattern) =>
  new RegExp(
    `^${pattern
      .split(/(\*\*|\*)/)
      .map((part) =>
        part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("")}$`,
  );

export const readPatterns = (text) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

export function touches(files, patterns) {
  if (!patterns.length) throw new Error("No paths were given");
  const tests = patterns.map(toRegExp);
  return files.some((file) => tests.some((test) => test.test(file)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const patterns = readPatterns(process.env.PATHS ?? "");
  // A pull request is checked out as its merge with the base, so the first parent is the base.
  // -z keeps unusual file names as they are; --no-renames lists both ends of a moved file.
  const files =
    process.env.GITHUB_EVENT_NAME === "pull_request"
      ? execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"], {
          encoding: "utf8",
        })
          .split("\0")
          .filter(Boolean)
      : undefined;
  const run = files === undefined || touches(files, patterns);
  appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\n`);
  console.log(`${files?.length ?? "all"} changed files; run=${run}`);
}
