import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { counts, fourteenHoursMs, isolatedEnvironment, options } from "./verify-prp-integrity.mjs";

test("validation is short by default; 14 hours requires explicit opt-in", () => {
  assert.deepEqual(options([]), { endurance: false, durationMs: 0 });
  assert.deepEqual(options(["--endurance"]), { endurance: true, durationMs: fourteenHoursMs });
  assert.deepEqual(options(["--endurance", "--duration-seconds=1"]), {
    endurance: true,
    durationMs: 1000,
  });
});
test("invalid, duplicate and remote-target arguments fail closed", () => {
  for (const args of [
    ["--duration-seconds=1"],
    ["--endurance", "--duration-seconds=0"],
    ["--endurance", "--duration-seconds=50401"],
    ["--endurance", "--duration-seconds=NaN"],
    ["--endurance", "--endurance"],
    ["--url=https://production.invalid"],
  ])
    assert.throws(() => options(args));
});
test("children receive no inherited credentials, database URLs or Node injection options", () => {
  assert.deepEqual(
    isolatedEnvironment({
      Path: "local-path",
      SystemRoot: "windows",
      TEMP: "temporary",
      SERAMET_POSTGRES_URL: "never-forward",
      PGPASSWORD: "never-forward",
      DATABASE_URL: "never-forward",
      NODE_OPTIONS: "--require=untrusted",
      SERAMET_TRANSACTIONAL_EMAIL_CONFIG: "never-forward",
      CI: "false",
      NODE_ENV: "production",
    }),
    {
      CI: "true",
      NODE_ENV: "test",
      SERAMET_ENVIRONMENT: "test",
      Path: "local-path",
      SystemRoot: "windows",
      TEMP: "temporary",
    },
  );
});
const file = "src/example.test.ts";
function report() {
  return {
    success: true,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTestSuites: 0,
    testResults: [
      { name: resolve(file), status: "passed", assertionResults: [{ status: "passed" }] },
    ],
  };
}
test("structured evidence requires exact suites and all assertions passed", () => {
  assert.deepEqual(counts(report(), [file]), {
    files: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    todo: 0,
  });
  for (const field of [
    "numFailedTests",
    "numPendingTests",
    "numTodoTests",
    "numFailedTestSuites",
  ]) {
    assert.throws(() => counts({ ...report(), [field]: 1 }, [file]));
  }
  assert.throws(() => counts({ ...report(), success: false }, [file]));
  assert.throws(() => counts({ ...report(), numPassedTests: 0 }, [file]));
  assert.throws(() => counts({ ...report(), testResults: [] }, [file]));
  assert.throws(() => counts(report(), ["src/other.test.ts"]));
});
test("empty, skipped and failed assertions cannot become certification evidence", () => {
  for (const assertions of [
    [],
    [{ status: "pending" }],
    [{ status: "failed" }],
    [{ status: "todo" }],
  ]) {
    const input = report();
    input.testResults[0].assertionResults = assertions;
    assert.throws(() => counts(input, [file]));
  }
});
