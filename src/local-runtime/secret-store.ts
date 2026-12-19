import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { platform } from "node:os";
import { join } from "node:path";

/**
 * Local secrets (installation credential, backup key, session pepper).
 *
 * Windows: each secret is sealed with DPAPI (`ProtectedData`, CurrentUser scope of the service
 * account) through the built-in PowerShell, so the file on disk is useless on another machine or
 * to another Windows account. Other platforms (development, CI) store the secret in an
 * owner-only (0600) file and report `protection: "file-permissions"`. Neither protects against
 * an administrator or malware running as the service account (docs/hybrid/phase-3/SECURITY.md).
 */
export type SecretProtection = "dpapi" | "file-permissions";

export interface SecretStore {
  readonly protection: SecretProtection;
  get(name: string): string | null;
  set(name: string, value: string): void;
  /** Returns the secret, creating a random 32-byte value (base64url) the first time. */
  getOrCreate(name: string): string;
}

const SECRET_NAME = /^[a-z0-9-]{1,64}$/;

function atomicWrite(path: string, content: string) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, path);
}

function powershell(script: string, input: string) {
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { input, encoding: "utf8", windowsHide: true, timeout: 15_000 },
  ).trim();
}

const PROTECT =
  "Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd().Trim(); " +
  "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect(" +
  "[Convert]::FromBase64String($in),$null,'CurrentUser'))";
const UNPROTECT =
  "Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd().Trim(); " +
  "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect(" +
  "[Convert]::FromBase64String($in),$null,'CurrentUser'))";

export function createSecretStore(
  directory: string,
  options: { protection?: SecretProtection } = {},
): SecretStore {
  const protection = options.protection ?? (platform() === "win32" ? "dpapi" : "file-permissions");
  const file = (name: string) => {
    if (!SECRET_NAME.test(name)) throw new Error("Invalid secret name");
    return join(directory, `${name}.${protection === "dpapi" ? "dpapi" : "secret"}`);
  };
  const store: SecretStore = {
    protection,
    get(name) {
      const path = file(name);
      if (!existsSync(path)) return null;
      const stored = readFileSync(path, "utf8").trim();
      if (protection === "file-permissions") return stored;
      return Buffer.from(powershell(UNPROTECT, stored), "base64").toString("utf8");
    },
    set(name, value) {
      const path = file(name);
      if (protection === "file-permissions") return atomicWrite(path, value);
      atomicWrite(path, powershell(PROTECT, Buffer.from(value, "utf8").toString("base64")));
    },
    getOrCreate(name) {
      const existing = store.get(name);
      if (existing) return existing;
      const value = randomBytes(32).toString("base64url");
      store.set(name, value);
      return value;
    },
  };
  return store;
}
