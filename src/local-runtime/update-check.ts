import type { RuntimeConfig } from "@/local-runtime/config";
import { LOCAL_RUNTIME_VERSION } from "@/local-runtime/config";
import {
  downloadInstaller,
  startVerifiedInstaller,
  UpdateError,
  verifyUpdateManifest,
} from "@/local-runtime/updates";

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
  if (!updates.manifestUrl || !updates.trustedKeys.length)
    return { status: "NOT_CONFIGURED" as const };
  const [manifest, signature] = await Promise.all([
    input.fetch(updates.manifestUrl, { redirect: "follow" }),
    input.fetch(`${updates.manifestUrl}.sig`, { redirect: "follow" }),
  ]);
  if (!manifest.ok || !signature.ok)
    throw new UpdateError("MANIFEST_UNAVAILABLE", "The update manifest could not be fetched");
  const verified = verifyUpdateManifest({
    manifestText: await manifest.text(),
    signatureBase64: await signature.text(),
    trustedKeys: updates.trustedKeys,
    currentVersion: input.currentVersion ?? LOCAL_RUNTIME_VERSION,
    channel: updates.channel,
  });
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
