import { commandRecordsCheck } from "@/server/database/command-records";

/**
 * Runs something without the tests' own second look at each command (verify-command-records.ts),
 * which reads the database too. Only for tests that count the app's reads.
 */
export async function pauseCommandCheck<T>(run: () => Promise<T>): Promise<T> {
  const paused = { ...commandRecordsCheck };
  delete commandRecordsCheck.verify;
  delete commandRecordsCheck.verifyChanges;
  delete commandRecordsCheck.verifyRead;
  try {
    return await run();
  } finally {
    Object.assign(commandRecordsCheck, paused);
  }
}
