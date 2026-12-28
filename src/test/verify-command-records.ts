import { afterEach } from "vitest";
import { commandRecordsCheck } from "@/server/database/command-records";

/**
 * In every test, a till command that ran on a selection of the restaurant's records is run again
 * on all of them, and both must change exactly the same records in the same way.
 */
const differences: string[] = [];

// Timing runs of the full-day simulation switch it off: it does every command's work twice more.
if (process.env["SERAMET_SKIP_COMMAND_CHECK"] !== "1")
  commandRecordsCheck.verify = ({ action, selective, complete, returned, expected }) => {
    if (JSON.stringify(selective) === JSON.stringify(complete)) {
      const at = returned.findIndex((record, index) => record !== expected[index]);
      if (at >= 0 || returned.length !== expected.length)
        differences.push(
          `${action} returned another state at ${at}: ${returned[at]?.slice(0, 300)}\n  instead of ${expected[at]?.slice(0, 300)}`,
        );
      return;
    }
    const only = (left: string[], right: string[]) =>
      left.filter((change) => !right.includes(change)).map((change) => change.slice(0, 600));
    differences.push(
      `${action}\n  on selected records: ${only(selective, complete).join("\n    ")}\n  on all records: ${only(complete, selective).join("\n    ")}`,
    );
  };

afterEach(() => {
  const found = differences.splice(0);
  if (found.length)
    throw new Error(`A command gave a different result on selected records:\n${found.join("\n")}`);
});
