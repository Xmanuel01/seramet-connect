import { createHash, createPublicKey, verify } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/**
 * Signed updates (docs/hybrid/phase-5/UPDATES.md).
 *
 * Two independent signatures protect an update:
 * 1. The manifest (version, installer address, SHA-256, size) is signed with Seramet's Ed25519
 *    update key. The runtime holds only public keys (configuration `updates.trustedKeys`); the
 *    private key lives in the release pipeline's secret store and never in any distributed file.
 * 2. The installer itself carries an Authenticode signature from Seramet's code-signing
 *    certificate, which Windows checks too. The runtime starts an installer only when the
 *    manifest verifies, the download matches its SHA-256 and size, and Windows reports a valid
 *    Authenticode signature from the configured publisher. Without a configured publisher an
 *    update is downloaded and verified but never started.
 * A manifest can never move a till backwards (no downgrades) or skip a required stepping version,
 * and one published more than MANIFEST_MAX_AGE_MS ago is refused (no replay of an old manifest).
 */
export const updateManifestSchema = z
  .object({
    product: z.literal("seramet-runtime"),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    channel: z.enum(["stable", "pilot"]),
    publishedAt: z.string().datetime(),
    /** Installations older than this must first install it (a stepping release). */
    minimumVersion: z
      .string()
      .regex(/^\d+\.\d+\.\d+$/)
      .optional(),
    installer: z
      .object({
        url: z.string().url(),
        fileName: z.string().regex(/^[A-Za-z0-9._-]{5,120}\.exe$/),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        bytes: z.number().int().min(1).max(1_000_000_000),
      })
      .strict(),
  })
  .strict();
export type UpdateManifest = z.infer<typeof updateManifestSchema>;

export class UpdateError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * A signed manifest older than this is refused, so an old one cannot be replayed to hold a till
 * on its current version: the release pipeline signs a fresh manifest at least this often.
 */
export const MANIFEST_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function compareVersions(a: string, b: string) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** Verifies the manifest's Ed25519 signature over its exact bytes, then its content. */
export function verifyUpdateManifest(input: {
  manifestText: string;
  signatureBase64: string;
  trustedKeys: string[];
  currentVersion: string;
  channel: "stable" | "pilot";
  now?: number;
}) {
  if (!input.trustedKeys.length)
    throw new UpdateError("UPDATES_NOT_CONFIGURED", "No update signing key is configured");
  const signature = Buffer.from(input.signatureBase64.trim(), "base64");
  if (signature.length !== 64) throw new UpdateError("SIGNATURE_INVALID", "Malformed signature");
  const data = Buffer.from(input.manifestText, "utf8");
  const trusted = input.trustedKeys.some((pem) => {
    try {
      const key = createPublicKey(pem);
      return key.asymmetricKeyType === "ed25519" && verify(null, data, key, signature);
    } catch {
      return false;
    }
  });
  if (!trusted)
    throw new UpdateError("SIGNATURE_INVALID", "The update manifest is not signed by Seramet");
  let parsed: UpdateManifest;
  try {
    parsed = updateManifestSchema.parse(JSON.parse(input.manifestText));
  } catch {
    throw new UpdateError("MANIFEST_INVALID", "The update manifest is not valid");
  }
  if ((input.now ?? Date.now()) - Date.parse(parsed.publishedAt) > MANIFEST_MAX_AGE_MS)
    throw new UpdateError(
      "MANIFEST_STALE",
      `The update manifest was published ${parsed.publishedAt} and is too old to trust`,
    );
  if (parsed.channel !== input.channel)
    throw new UpdateError("WRONG_CHANNEL", "This update is for another release channel");
  if (new URL(parsed.installer.url).protocol !== "https:")
    throw new UpdateError("MANIFEST_INVALID", "The installer must be downloaded over HTTPS");
  const newer = compareVersions(parsed.version, input.currentVersion) > 0;
  if (
    newer &&
    parsed.minimumVersion &&
    compareVersions(input.currentVersion, parsed.minimumVersion) < 0
  )
    throw new UpdateError(
      "STEPPING_RELEASE_REQUIRED",
      `Install ${parsed.minimumVersion} before ${parsed.version}`,
    );
  return { manifest: parsed, newer };
}

/** Downloads the installer to `directory`, checking size and SHA-256 before it is kept. */
export async function downloadInstaller(input: {
  manifest: UpdateManifest;
  directory: string;
  fetch: typeof fetch;
}) {
  mkdirSync(input.directory, { recursive: true });
  const target = join(input.directory, input.manifest.installer.fileName);
  if (existsSync(target) && sha256File(target) === input.manifest.installer.sha256) return target;
  const partial = `${target}.partial`;
  const response = await input.fetch(input.manifest.installer.url, { redirect: "follow" });
  if (!response.ok || !response.body)
    throw new UpdateError("DOWNLOAD_FAILED", `The download failed (${response.status})`);
  const hash = createHash("sha256");
  let bytes = 0;
  const file = createWriteStream(partial);
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.length;
      if (bytes > input.manifest.installer.bytes)
        throw new UpdateError("DOWNLOAD_TOO_LARGE", "The download is larger than announced");
      hash.update(chunk);
      if (!file.write(chunk))
        await new Promise<void>((resolve) => file.once("drain", () => resolve()));
    }
  } finally {
    await new Promise<void>((resolve) => file.end(() => resolve()));
  }
  if (
    bytes !== input.manifest.installer.bytes ||
    hash.digest("hex") !== input.manifest.installer.sha256
  ) {
    rmSync(partial, { force: true });
    throw new UpdateError("DOWNLOAD_CORRUPT", "The download does not match the signed manifest");
  }
  renameSync(partial, target);
  return target;
}

function sha256File(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Windows' own Authenticode check of the downloaded installer. */
export function authenticodeStatus(path: string) {
  return new Promise<{ status: string; subject: string | null }>((resolve) => {
    if (process.platform !== "win32") return resolve({ status: "NotWindows", subject: null });
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        // Windows PowerShell's own module path (a PowerShell 7 path breaks its Security module).
        '$env:PSModulePath = "$env:ProgramFiles\\WindowsPowerShell\\Modules;$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\Modules"; ' +
          "$s = Get-AuthenticodeSignature -LiteralPath $env:SERAMET_UPDATE_FILE; " +
          "[Console]::Out.Write((@{status=[string]$s.Status; subject=$s.SignerCertificate.Subject} | ConvertTo-Json -Compress))",
      ],
      { env: { ...process.env, SERAMET_UPDATE_FILE: path }, timeout: 60_000 },
      (error, stdout) => {
        if (error) return resolve({ status: "CheckFailed", subject: null });
        try {
          const parsed = JSON.parse(stdout) as { status: string; subject: string | null };
          resolve({ status: parsed.status, subject: parsed.subject ?? null });
        } catch {
          resolve({ status: "CheckFailed", subject: null });
        }
      },
    );
  });
}

/**
 * Starts the verified installer silently. Finding this installation, it takes its upgrade path:
 * it stops this service, upgrades and restarts it.
 */
export async function startVerifiedInstaller(input: {
  path: string;
  publisher: string | undefined;
}) {
  if (!input.publisher)
    throw new UpdateError(
      "PUBLISHER_NOT_CONFIGURED",
      "Automatic installation needs a configured publisher",
    );
  const signature = await authenticodeStatus(input.path);
  if (signature.status !== "Valid" || signature.subject !== input.publisher)
    throw new UpdateError(
      "AUTHENTICODE_INVALID",
      `The installer's Windows signature is ${signature.status}${signature.subject ? ` (${signature.subject})` : ""}`,
    );
  const child = spawn(input.path, ["/S"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  // A missing or blocked file is reported through 'error', not thrown by spawn: without a
  // listener it would crash the process, and the caller would be told the update started.
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", (error) =>
      reject(
        new UpdateError(
          "INSTALLER_START_FAILED",
          `The installer could not be started: ${error.message}`,
        ),
      ),
    );
  });
  child.unref();
  return { started: true };
}
