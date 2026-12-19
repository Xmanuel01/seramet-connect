import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";

/**
 * One runtime per data directory. A second process on the same database would bypass the
 * in-process commit queue, so start-up takes an exclusive lock file first and refuses to run
 * if a live process holds it. A lock left by a process that no longer exists (crash, power loss)
 * is taken over and the takeover is reported to the caller for the recovery log.
 */
export class InstanceLockError extends Error {
  constructor(readonly holderPid: number) {
    super(`Another Seramet runtime (process ${holderPid}) is using this data directory`);
  }
}

function processAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type InstanceLock = { release: () => void; recoveredStalePid: number | null };

export function acquireInstanceLock(path: string): InstanceLock {
  let recoveredStalePid: number | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      closeSync(fd);
      let released = false;
      return {
        recoveredStalePid,
        release() {
          if (released) return;
          released = true;
          try {
            const holder = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
            if (holder.pid === process.pid) rmSync(path, { force: true });
          } catch {
            // Already removed.
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let pid = 0;
      try {
        pid = Number((JSON.parse(readFileSync(path, "utf8")) as { pid?: number }).pid);
      } catch {
        pid = 0;
      }
      if (pid && (pid === process.pid || processAlive(pid))) throw new InstanceLockError(pid);
      recoveredStalePid = pid || -1;
      rmSync(path, { force: true });
    }
  }
  throw new Error("Could not acquire the runtime lock");
}
