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
  // Declared here so the finally block can remove the imported certificate.
  let thumbprint = null;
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
      // signtool would need the PFX password on its command line (/p), where any process on the
      // machine can read it. Import the certificate into the current user's store instead, with
      // the password passed through the environment, and sign by thumbprint.
      const pfx = join(scratch, "signing.pfx");
      writeFileSync(pfx, Buffer.from(process.env.SERAMET_SIGN_PFX_BASE64, "base64"));
      thumbprint = importPfx(pfx);
      identity = ["/sha1", thumbprint, "/s", "My"];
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
        // Keep the error short; the command line names the certificate and file only.
        throw new Error(`signtool could not sign ${path} (exit ${error.status ?? "unknown"})`);
      }
      execFileSync(tool, ["verify", "/pa", "/v", path], {
        stdio: ["ignore", "inherit", "inherit"],
      });
    }
  } finally {
    if (thumbprint) removeCertificate(thumbprint);
    rmSync(scratch, { recursive: true, force: true });
  }
}

function powershell(script, env = {}) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

/** Imports the PFX into Cert:\CurrentUser\My and returns its thumbprint. */
function importPfx(pfxPath) {
  const thumbprint = powershell(
    [
      "$ErrorActionPreference = 'Stop'",
      "$password = if ($env:SERAMET_SIGN_PFX_PASSWORD) { ConvertTo-SecureString -String $env:SERAMET_SIGN_PFX_PASSWORD -AsPlainText -Force } else { New-Object System.Security.SecureString }",
      "$cert = Import-PfxCertificate -FilePath $env:SERAMET_SIGN_PFX_PATH -CertStoreLocation Cert:\\CurrentUser\\My -Password $password",
      "($cert | Where-Object { $_.HasPrivateKey } | Select-Object -First 1).Thumbprint",
    ].join("; "),
    { SERAMET_SIGN_PFX_PATH: pfxPath },
  );
  if (!/^[0-9A-F]{40}$/i.test(thumbprint))
    throw new Error("The signing certificate could not be imported into the certificate store");
  return thumbprint;
}

/** Removes the imported certificate (and its private key) from the store again. */
function removeCertificate(thumbprint) {
  try {
    powershell(
      "Remove-Item -Path ('Cert:\\CurrentUser\\My\\' + $env:SERAMET_SIGN_THUMBPRINT) -DeleteKey -ErrorAction SilentlyContinue",
      { SERAMET_SIGN_THUMBPRINT: thumbprint },
    );
  } catch {
    // The runner is discarded after the job; a failed clean-up only leaves it until then.
  }
}
