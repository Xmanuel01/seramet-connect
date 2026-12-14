import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { resolve, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

// Fixed, disposable fixture suites only. No URLs, migrations, providers or load suites.
export const suites = [
  "src/server/pass-5-production-foundation.test.ts",
  "src/payments/daily-closing.test.ts",
  "src/payments/daily-closing-repository.test.ts",
  "src/server/daily-closing-report.test.ts",
  "src/lib/financial-lifecycle.test.ts",
  "src/lib/financial-reporting.test.ts",
  "src/lib/business-date.test.ts",
  "src/lib/seramet-flows.test.ts",
  "src/lib/invoice-split.test.ts",
  "src/lib/pos-workflow.test.ts",
  "src/lib/command-rebase.test.ts",
  "src/lib/pos-connectivity.test.ts",
  "src/lib/pos-sync-status.test.ts",
  "src/lib/tenant-scope-guards.test.ts",
  "src/payments/cash-count.test.ts",
  "src/payments/pass-4-payments.test.ts",
  "src/payments/settlement-service.test.ts",
  "src/payments/split-settlement.test.ts",
  "src/payments/refund-eligibility.test.ts",
  "src/payments/invoice-components.test.ts",
  "src/payments/pos-invoice-components.test.ts",
  "src/finance/financial-ledger-service.test.ts",
  "src/finance/finance-business-date.test.ts",
  "src/finance/finance-period-state.test.ts",
  "src/finance/statements.test.ts",
  "src/finance/money-flow.test.ts",
  "src/server/finance-api.test.ts",
  "src/server/manual-payment-settlement.test.ts",
  "src/server/database/pos-invoice-ledger.test.ts",
  "src/server/database/postgres-transaction-isolation.test.ts",
  "src/server/database/authoritative-snapshot-read.test.ts",
];
export const fourteenHoursMs = 14 * 60 * 60 * 1000;

export function options(args) {
  assert(
    args.every((arg) => arg === "--endurance" || /^--duration-seconds=\d+$/.test(arg)),
    "Unknown argument",
  );
  assert(new Set(args.map((arg) => arg.split("=")[0])).size === args.length, "Repeated argument");
  const endurance = args.includes("--endurance");
  const duration = args.find((arg) => arg.startsWith("--duration-seconds="));
  assert(!duration || endurance, "Duration requires explicit --endurance");
  const durationMs = endurance
    ? duration
      ? Number(duration.split("=")[1]) * 1000
      : fourteenHoursMs
    : 0;
  assert(
    Number.isSafeInteger(durationMs) && durationMs >= 0 && durationMs <= fourteenHoursMs,
    "Invalid duration",
  );
  assert(!endurance || durationMs >= 1000, "Endurance duration must be positive");
  return { endurance, durationMs };
}

export function isolatedEnvironment(env) {
  const result = { CI: "true", NODE_ENV: "test", SERAMET_ENVIRONMENT: "test" };
  for (const [key, value] of Object.entries(env)) {
    if (
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$/i.test(
        key,
      )
    ) {
      result[key] = value;
    }
  }
  return result;
}

export function counts(report, expected = suites) {
  assert.equal(report.success, true, "Test process did not succeed");
  const results = report.testResults;
  assert(Array.isArray(results) && results.length === expected.length, "Missing test files");
  assert.deepEqual(
    results.map((item) => relative(process.cwd(), item.name).replaceAll("\\", "/")).sort(),
    [...expected].sort(),
    "Unexpected test selection",
  );
  const assertions = results.flatMap((item) => {
    assert.equal(item.status, "passed", "Suite failed");
    assert(item.assertionResults.length > 0, "Empty suite");
    return item.assertionResults;
  });
  assert(
    assertions.every((item) => item.status === "passed"),
    "Failed, skipped or todo assertion",
  );
  assert.equal(report.numFailedTests, 0);
  assert.equal(report.numPendingTests, 0);
  assert.equal(report.numTodoTests ?? 0, 0);
  assert.equal(report.numTotalTests, assertions.length);
  assert.equal(report.numPassedTests, assertions.length);
  assert.equal(report.numFailedTestSuites, 0);
  return { files: results.length, passed: assertions.length, failed: 0, skipped: 0, todo: 0 };
}

function identity() {
  const git = (args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const hash = createHash("sha256");
  const files = git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter((file) => /\.(?:[cm]?[jt]sx?|json|sql)$/.test(file))
    .sort();
  for (const file of files) hash.update(file).update("\0").update(readFileSync(file)).update("\0");
  return {
    commit: git(["rev-parse", "HEAD"]),
    sourceSha256: hash.digest("hex"),
    dirty: Boolean(git(["status", "--porcelain"])),
    node: process.version,
  };
}

async function cycle(directory) {
  const reportPath = resolve(directory, "latest-vitest.json");
  if (existsSync(reportPath)) unlinkSync(reportPath);
  const started = performance.now();
  let output = "";
  const exitCode = await new Promise((done, fail) => {
    const child = spawn(
      process.execPath,
      [
        resolve("node_modules/vitest/vitest.mjs"),
        "run",
        ...suites,
        "--maxWorkers=1",
        "--reporter=json",
        `--outputFile=${reportPath}`,
      ],
      {
        env: isolatedEnvironment(process.env),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const capture = (chunk) => {
      output = (output + chunk.toString()).slice(-32768);
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    // Allow a slow local machine, but never leave a hung child running forever.
    const deadline = setTimeout(() => child.kill(), 20 * 60 * 1000);
    child.once("error", (error) => {
      clearTimeout(deadline);
      fail(error);
    });
    child.once("close", (code) => {
      clearTimeout(deadline);
      done(code);
    });
  });
  writeFileSync(resolve(directory, "latest-output.log"), output);
  assert.equal(
    exitCode,
    0,
    "Integrity suite failed or exceeded its 20-minute deadline; inspect latest-output.log",
  );
  return {
    ...counts(JSON.parse(readFileSync(reportPath, "utf8"))),
    elapsedMs: Math.round(performance.now() - started),
  };
}

export async function main(args = process.argv.slice(2)) {
  const config = options(args);
  for (const file of [".env", ".env.local", ".env.test", ".env.test.local"]) {
    assert(!existsSync(file), "Run in a clean worktree without dotenv files");
  }
  assert(
    existsSync("node_modules/vitest/vitest.mjs"),
    "Dependencies must already be available; this runner never installs them",
  );
  const source = identity();
  const directory = resolve(
    ".seramet/prp-integrity",
    new Date().toISOString().replaceAll(/[:.]/g, "-"),
  );
  mkdirSync(directory, { recursive: true });
  const started = performance.now();
  const summary = {
    ...source,
    mode: config.endurance ? "paced-disposable-regression-endurance" : "disposable-validation",
    startedAt: new Date().toISOString(),
    requestedDurationMs: config.durationMs,
    status: "RUNNING",
    cycles: 0,
    assertionExecutions: 0,
    elapsedMs: 0,
    regression14hCompleted: false,
    runtimeEnduranceCertified: false,
    database: "fresh in-memory SQLite fixtures per test; PostgreSQL adapter mocked",
  };
  const persist = () =>
    writeFileSync(resolve(directory, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  persist();
  console.log(`Evidence: ${directory}`);
  try {
    do {
      if (summary.cycles > 0)
        await sleep(
          Math.min(60000, Math.max(0, config.durationMs - (performance.now() - started))),
        );
      const result = await cycle(directory);
      const current = identity();
      assert.equal(current.commit, source.commit, "Candidate commit changed during validation");
      assert.equal(
        current.sourceSha256,
        source.sourceSha256,
        "Candidate source changed during validation",
      );
      summary.cycles += 1;
      summary.assertionExecutions += result.passed;
      summary.elapsedMs = Math.round(performance.now() - started);
      summary.lastCycle = result;
      appendFileSync(
        resolve(directory, "cycles.jsonl"),
        JSON.stringify({ cycle: summary.cycles, at: new Date().toISOString(), ...result }) + "\n",
      );
      persist();
      console.log(
        `Cycle ${summary.cycles}: ${result.passed} passed, elapsed ${summary.elapsedMs}ms`,
      );
    } while (config.endurance && performance.now() - started < config.durationMs);
    summary.status = "PASS";
    summary.regression14hCompleted =
      config.durationMs === fourteenHoursMs && summary.elapsedMs >= fourteenHoursMs;
  } catch (error) {
    summary.status = "FAIL";
    throw error;
  } finally {
    summary.elapsedMs = Math.round(performance.now() - started);
    summary.finishedAt = new Date().toISOString();
    persist();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
