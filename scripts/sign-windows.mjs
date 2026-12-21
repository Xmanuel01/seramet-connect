// Authenticode signing for Seramet's Windows executables (docs/hybrid/phase-5/CODE_SIGNING.md).
//
// Signs only with a real code-signing certificate supplied by the release environment; it never
// creates or uses a temporary, self-signed or test identity. Two supported sources:
//   SERAMET_SIGNING=pfx    SERAMET_SIGN_PFX_BASE64 (the .pfx, base64) + SERAMET_SIGN_PFX_PASSWORD
//   SERAMET_SIGNING=azure  Azure Trusted Signing through signtool's dlib:
//                          SERAMET_SIGN_AZURE_DLIB (path to Azure.CodeSigning.Dlib.dll) and
//                          SERAMET_SIGN_AZURE_METADATA (path to its metadata.json); credentials
//                          come from the standard AZURE_* environment variables.
// Every signature is timestamped (RFC 3161) and verified with `signtool verify /pa` afterwards.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TIMESTAMP = process.env.SERAMET_SIGN_TIMESTAMP_URL ?? "http://timestamp.digicert.com";

export function signingConfigured() {
  const mode = process.env.SERAMET_SIGNING;
  if (mode === "pfx") return Boolean(process.env.SERAMET_SIGN_PFX_BASE64);
  if (mode === "azure")
    return Boolean(process.env.SERAMET_SIGN_AZURE_DLIB && process.env.SERAMET_SIGN_AZURE_METADATA);
  return false;
}

function signtool() {
  const kits = "C:\\Program Files (x86)\\Windows Kits\\10\\bin";
  if (process.env.SERAMET_SIGNTOOL) return process.env.SERAMET_SIGNTOOL;
  if (existsSync(kits)) {
    const found = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `(Get-ChildItem -Path '${kits}' -Recurse -Filter signtool.exe | Where-Object { $_.FullName -match 'x64' } | Sort-Object FullName -Descending | Select-Object -First 1).FullName`,
      ],
      { encoding: "utf8" },
    ).trim();
    if (found) return found;
  }
  return "signtool.exe";
}

export function signFiles(paths) {
  if (process.platform !== "win32") throw new Error("Sign on Windows.");
  if (!signingConfigured()) throw new Error("No signing certificate is configured.");
  const tool = signtool();
  const scratch = mkdtempSync(join(tmpdir(), "seramet-sign-"));
  try {
    const common = [
      "sign",
      "/fd",
      "sha256",
      "/tr",
      TIMESTAMP,
      "/td",
      "sha256",
      "/d",
      "Seramet POS Runtime",
    ];
    let identity;
    if (process.env.SERAMET_SIGNING === "pfx") {
      const pfx = join(scratch, "signing.pfx");
      writeFileSync(pfx, Buffer.from(process.env.SERAMET_SIGN_PFX_BASE64, "base64"));
      identity = [
        "/f",
        pfx,
        ...(process.env.SERAMET_SIGN_PFX_PASSWORD
          ? ["/p", process.env.SERAMET_SIGN_PFX_PASSWORD]
          : []),
      ];
    } else {
      identity = [
        "/dlib",
        process.env.SERAMET_SIGN_AZURE_DLIB,
        "/dmdf",
        process.env.SERAMET_SIGN_AZURE_METADATA,
      ];
    }
    for (const path of paths) {
      try {
        execFileSync(tool, [...common, ...identity, path], {
          stdio: ["ignore", "inherit", "inherit"],
        });
      } catch (error) {
        // execFileSync's error repeats the whole command line, which holds the PFX password.
        throw new Error(`signtool could not sign ${path} (exit ${error.status ?? "unknown"})`);
      }
      execFileSync(tool, ["verify", "/pa", "/v", path], {
        stdio: ["ignore", "inherit", "inherit"],
      });
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
