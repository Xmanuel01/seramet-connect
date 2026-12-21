import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { platform } from "node:os";
import { join } from "node:path";

/**
 * Local secrets (installation credential, backup key, session pepper).
 *
 * Windows: each secret is sealed with DPAPI (`ProtectedData`) through the built-in PowerShell, so
 * the file on disk is useless on another machine. Phase 5 uses the LocalMachine scope: the
 * service (LOCAL SERVICE) and an administrator's command line on the same PC (pairing codes,
 * enrolment, key export) must read the same secrets, and with CurrentUser scope each could only
 * read its own. Access between accounts is controlled by the data folder's ACL (LOCAL SERVICE,
 * SYSTEM and Administrators only; set by the installer). Secrets sealed by the Phase 3 scripts
 * with CurrentUser scope are still read. Other platforms (development, CI) store the secret in an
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
  "[Convert]::FromBase64String($in),$null,'LocalMachine'))";
// LocalMachine first (Phase 5), then CurrentUser for secrets sealed by the Phase 3 scripts. The
// answer is "<scope>:<base64>", so a CurrentUser secret can be sealed again machine-wide.
const UNPROTECT =
  "Add-Type -AssemblyName System.Security; $in=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); " +
  "try { $out=[Security.Cryptography.ProtectedData]::Unprotect($in,$null,'LocalMachine'); $scope='M' } " +
  "catch { $out=[Security.Cryptography.ProtectedData]::Unprotect($in,$null,'CurrentUser'); $scope='U' }; " +
  "$scope + ':' + [Convert]::ToBase64String($out)";

export function createSecretStore(
  directory: string,
  options: { protection?: SecretProtection } = {},
): SecretStore {
  const protection = options.protection ?? (platform() === "win32" ? "dpapi" : "file-permissions");
  const file = (name: string) => {
    if (!SECRET_NAME.test(name)) throw new Error("Invalid secret name");
    return join(directory, `${name}.${protection === "dpapi" ? "dpapi" : "secret"}`);
  };
  // DPAPI goes through PowerShell (hundreds of milliseconds); a secret already read in this
  // process is kept in memory, keyed by the sealed file's content so a change on disk is seen.
  const cache = new Map<string, { sealed: string; value: string }>();
  const store: SecretStore = {
    protection,
    get(name) {
      const path = file(name);
      if (!existsSync(path)) return null;
      const stored = readFileSync(path, "utf8").trim();
      if (protection === "file-permissions") return stored;
      const cached = cache.get(name);
      if (cached && cached.sealed === stored) return cached.value;
      const answer = powershell(UNPROTECT, stored);
      const separator = answer.indexOf(":");
      const scope = separator > 0 ? answer.slice(0, separator) : "M";
      const value = Buffer.from(answer.slice(separator + 1), "base64").toString("utf8");
      cache.set(name, { sealed: stored, value });
      // Sealed for one account (the Phase 3 scripts, as LOCAL SERVICE): seal it again machine-wide
      // so an administrator's command line (export-backup-key, enrol) can read it too.
      if (scope === "U") {
        try {
          store.set(name, value);
        } catch {
          // Still readable by this account; the next read tries again.
        }
      }
      return value;
    },
    set(name, value) {
      const path = file(name);
      if (protection === "file-permissions") return atomicWrite(path, value);
      const sealed = powershell(PROTECT, Buffer.from(value, "utf8").toString("base64"));
      atomicWrite(path, sealed);
      cache.set(name, { sealed, value });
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
