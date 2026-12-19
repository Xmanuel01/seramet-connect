import { chmodSync, mkdirSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join, resolve } from "node:path";

/**
 * Protected application data directories. On Windows the service runs as a dedicated account
 * and keeps its data under %ProgramData%\Seramet\Runtime, whose ACL the installer restricts to
 * that account, Administrators and SYSTEM (docs/hybrid/phase-3/WINDOWS_SERVICE.md). Elsewhere
 * (development, tests, CI) it uses ~/.seramet-runtime with owner-only permissions.
 */
export type RuntimePaths = {
  root: string;
  database: string;
  backups: string;
  logs: string;
  lock: string;
  secrets: string;
  spool: string;
};

export function defaultDataDirectory() {
  if (platform() === "win32") {
    const programData = process.env["ProgramData"] ?? "C:\\ProgramData";
    return join(programData, "Seramet", "Runtime");
  }
  return join(homedir(), ".seramet-runtime");
}

export function resolveRuntimePaths(dataDirectory?: string): RuntimePaths {
  const root = resolve(dataDirectory ?? defaultDataDirectory());
  return {
    root,
    database: join(root, "data", "seramet-local.sqlite"),
    backups: join(root, "backups"),
    logs: join(root, "logs"),
    lock: join(root, "runtime.lock"),
    secrets: join(root, "secrets"),
    spool: join(root, "spool"),
  };
}

/** Creates the directories owner-only (0700). Windows ACLs are set by the installer script. */
export function ensureRuntimeDirectories(paths: RuntimePaths) {
  for (const directory of [
    paths.root,
    join(paths.root, "data"),
    paths.backups,
    paths.logs,
    paths.secrets,
    paths.spool,
  ]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (platform() !== "win32") chmodSync(directory, 0o700);
  }
}
