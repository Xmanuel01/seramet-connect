import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeConfig } from "@/local-runtime/config";
import { LOCAL_RUNTIME_VERSION } from "@/local-runtime/config";
import type { RuntimeLogger } from "@/local-runtime/logger";
import type { RuntimePaths } from "@/local-runtime/paths";
import {
  compareVersions,
  downloadInstaller,
  startVerifiedInstaller,
  UpdateError,
  verifyUpdateManifest,
} from "@/local-runtime/updates";

export function updateChecksConfigured(config: RuntimeConfig) {
  return Boolean(config.updates.manifestUrl && config.updates.trustedKeys.length);
}

/** Fetches the signed manifest and verifies it. Null when updates are not configured. */
async function fetchVerifiedManifest(input: {
  config: RuntimeConfig;
  fetch: typeof fetch;
  currentVersion?: string;
  now?: number;
  signal?: AbortSignal;
}) {
  const { updates } = input.config;
  if (!updates.manifestUrl || !updateChecksConfigured(input.config)) return null;
  const init: RequestInit = {
    redirect: "follow",
    ...(input.signal ? { signal: input.signal } : {}),
  };
  const [manifest, signature] = await Promise.all([
    input.fetch(updates.manifestUrl, init),
    input.fetch(`${updates.manifestUrl}.sig`, init),
  ]);
  if (!manifest.ok || !signature.ok)
    throw new UpdateError("MANIFEST_UNAVAILABLE", "The update manifest could not be fetched");
  return verifyUpdateManifest({
    manifestText: await manifest.text(),
    signatureBase64: await signature.text(),
    trustedKeys: updates.trustedKeys,
    currentVersion: input.currentVersion ?? LOCAL_RUNTIME_VERSION,
    channel: updates.channel,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
}

/**
 * One update check (docs/hybrid/phase-5/UPDATES.md): two small HTTPS requests to the release
 * host (the manifest and its signature), never to Supabase or the Seramet Worker. Run by the
 * installer's optional daily task or by hand.
 */
export async function checkForUpdate(input: {
  config: RuntimeConfig;
  directory: string;
  apply: boolean;
  fetch: typeof fetch;
  currentVersion?: string;
}) {
  const { updates } = input.config;
  const verified = await fetchVerifiedManifest(input);
  if (!verified) return { status: "NOT_CONFIGURED" as const };
  if (!verified.newer)
    return {
      status: "UP_TO_DATE" as const,
      version: input.currentVersion ?? LOCAL_RUNTIME_VERSION,
    };
  const path = await downloadInstaller({
    manifest: verified.manifest,
    directory: input.directory,
    fetch: input.fetch,
  });
  if (!input.apply)
    return { status: "DOWNLOADED" as const, version: verified.manifest.version, path };
  await startVerifiedInstaller({ path, publisher: updates.publisher });
  return { status: "INSTALLING" as const, version: verified.manifest.version };
}

/**
 * What the last scheduled update check found, kept beside the downloads (`updates/status.json`)
 * so the service and an administrator's `status` command read the same answer. `checkedAt` is
 * the last attempt; `version` and `publishedAt` are from the last manifest that verified.
 */
export type UpdateStatus = {
  currentVersion: string;
  available: boolean;
  version: string | null;
  publishedAt: string | null;
  checkedAt: string;
  lastSuccessAt: string | null;
  error: { code: string; message: string } | null;
};

const STATUS_FILE = "status.json";
const CHECK_TIMEOUT_MS = 60_000;

export function updatesDirectory(paths: Pick<RuntimePaths, "root">) {
  return join(paths.root, "updates");
}

export function readUpdateStatus(directory: string): UpdateStatus | null {
  try {
    const parsed = JSON.parse(readFileSync(join(directory, STATUS_FILE), "utf8")) as UpdateStatus;
    return parsed && typeof parsed.checkedAt === "string" ? parsed : null;
  } catch {
    return null;
  }
}

export function writeUpdateStatus(directory: string, status: UpdateStatus) {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, STATUS_FILE);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(status, null, 2));
  renameSync(temporary, path);
}

/**
 * Checks the signed manifest only: never downloads or installs. Never throws; a failure is
 * returned as `error`, keeping what the last successful check found while it is still newer
 * than this version.
 */
export async function checkUpdateAvailability(input: {
  config: RuntimeConfig;
  fetch: typeof fetch;
  currentVersion?: string;
  previous?: UpdateStatus | null;
  now?: () => Date;
}): Promise<UpdateStatus> {
  const currentVersion = input.currentVersion ?? LOCAL_RUNTIME_VERSION;
  const at = (input.now ?? (() => new Date()))();
  const checkedAt = at.toISOString();
  try {
    const verified = await fetchVerifiedManifest({
      config: input.config,
      fetch: input.fetch,
      currentVersion,
      now: at.getTime(),
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!verified)
      throw new UpdateError("UPDATES_NOT_CONFIGURED", "No update manifest is configured");
    return {
      currentVersion,
      available: verified.newer,
      version: verified.manifest.version,
      publishedAt: verified.manifest.publishedAt,
      checkedAt,
      lastSuccessAt: checkedAt,
      error: null,
    };
  } catch (error) {
    const previous = input.previous ?? null;
    const keep = Boolean(
      previous?.available &&
      previous.version &&
      compareVersions(previous.version, currentVersion) > 0,
    );
    return {
      currentVersion,
      available: keep,
      version: keep ? previous!.version : null,
      publishedAt: keep ? previous!.publishedAt : null,
      checkedAt,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      error: {
        code: (error as { code?: string }).code ?? "UPDATE_CHECK_FAILED",
        message: String((error as Error)?.message ?? error).slice(0, 300),
      },
    };
  }
}

/**
 * The service's daily update check: shortly after start-up (with jitter), then every
 * `updates.checkHours` (with up to 30 minutes of jitter, so a fleet does not call the release
 * host at once). It only reads the signed manifest and records the answer for managers
 * (diagnostics `update`); downloading and installing stay a person's `check-update` command.
 * Nothing runs when no manifest is configured. A failure is logged and recorded, and the next
 * check is at the usual time; it never stops the service.
 */
export function startUpdateWatcher(input: {
  config: RuntimeConfig;
  directory: string;
  logger: RuntimeLogger;
  fetch: typeof fetch;
  currentVersion?: string;
  firstDelayMs?: number;
  random?: () => number;
  now?: () => Date;
}) {
  if (!updateChecksConfigured(input.config)) return null;
  const random = input.random ?? Math.random;
  const intervalMs = input.config.updates.checkHours * 3_600_000;
  const jitterMs = Math.min(30 * 60_000, intervalMs / 10);
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<UpdateStatus | null> | undefined;
  const check = async (): Promise<UpdateStatus | null> => {
    try {
      const status = await checkUpdateAvailability({
        config: input.config,
        fetch: input.fetch,
        previous: readUpdateStatus(input.directory),
        ...(input.currentVersion ? { currentVersion: input.currentVersion } : {}),
        ...(input.now ? { now: input.now } : {}),
      });
      writeUpdateStatus(input.directory, status);
      if (status.error)
        input.logger.warn("update.check_failed", {
          code: status.error.code,
          message: status.error.message,
        });
      else
        input.logger.info("update.checked", {
          available: status.available,
          version: status.version,
          publishedAt: status.publishedAt,
        });
      return status;
    } catch (error) {
      input.logger.error("update.check_failed", { message: (error as Error).message });
      return null;
    }
  };
  const checkNow = () => {
    running ??= check().finally(() => {
      running = undefined;
    });
    return running;
  };
  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      void checkNow().then(() => schedule(intervalMs + Math.floor(random() * jitterMs)));
    }, delayMs);
    timer.unref?.();
  };
  schedule(input.firstDelayMs ?? 60_000 + Math.floor(random() * 9 * 60_000));
  return {
    checkNow,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
