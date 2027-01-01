import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readPatterns, touches } from "./changed-paths.mjs";

const workflow = (name) =>
  readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");

test("matches files the way a workflow path filter does", () => {
  const patterns = ["src/**", "package*.json", "scripts/*offline-sales*", "playwright.config.ts"];
  for (const file of [
    "src/a.ts",
    "src/lib/deep/a.ts",
    "package-lock.json",
    "scripts/check-offline-sales.mjs",
    "playwright.config.ts",
  ])
    assert.equal(touches([file], patterns), true, file);
  for (const file of ["docs/src/a.md", "a/package.json", "playwrightXconfig.ts", "README.md"])
    assert.equal(touches([file], patterns), false, file);
  assert.equal(touches([], patterns), false);
  assert.throws(() => touches(["a"], []));
});

test("required checks always report, and run when the path check itself fails", () => {
  for (const [name, jobs] of [
    ["pos-postgres.yml", ["pos-concurrency"]],
    ["pilot-browser.yml", ["two-terminal", "mobile-all-pages", "offline-sales"]],
  ]) {
    const text = workflow(name);
    const triggers = text.split("\njobs:\n")[0];
    assert.match(triggers, /\n {2}pull_request:\n/);
    assert.ok(!/\n {4}paths(-ignore)?:/.test(triggers), `${name} starts on every pull request`);
    const listed = text.split("PATHS: |\n")[1].split(/\n {0,9}\S/)[0];
    assert.ok(readPatterns(listed).includes(`.github/workflows/${name}`));
    assert.ok(readPatterns(listed).includes("scripts/changed-paths.mjs"));
    for (const job of jobs) {
      const head = text.split(`\n  ${job}:\n`)[1].split("\n    steps:")[0];
      assert.match(head, /\n? {4}needs: changes\n/);
      assert.ok(
        head.includes("    if: ${{ always() && needs.changes.outputs.run != 'false' }}"),
        `${job} is skipped only when the path check says so`,
      );
    }
  }
});
