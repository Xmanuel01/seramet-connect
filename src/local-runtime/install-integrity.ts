import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";

/**
 * Checks an installed runtime against the BUILD.json written at build time (docs/hybrid/
 * phase-5/WINDOWS_INSTALLER.md#integrity). The installer runs it after copying files, and a
 * manager can run it to see whether any file was changed or damaged since installation.
 */
export function verifyInstallation(directory: string) {
  const manifestPath = join(directory, "BUILD.json");
  if (!existsSync(manifestPath))
    return { ok: false, problems: ["BUILD.json is missing"], checked: 0 };
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    version?: string;
    files?: Array<{ path: string; sha256: string; bytes: number }>;
  };
  const problems: string[] = [];
  let checked = 0;
  for (const file of manifest.files ?? []) {
    const relative = normalize(file.path);
    if (relative.startsWith("..") || relative.includes(":")) {
      problems.push(`${file.path}: invalid path`);
      continue;
    }
    const path = join(directory, relative);
    if (!existsSync(path)) {
      problems.push(`${file.path}: missing`);
      continue;
    }
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (digest !== file.sha256) problems.push(`${file.path}: changed`);
    checked++;
  }
  return { ok: problems.length === 0, version: manifest.version ?? null, checked, problems };
}
