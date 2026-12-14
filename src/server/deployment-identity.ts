/**
 * Cloudflare's version metadata binding reports which uploaded Worker version is answering the
 * request. `buildId` (the main-branch commit) says which source was built; the version id says
 * which upload of it is live, so a rollback or a dashboard redeploy is visible in health checks.
 */
export type WorkerVersionIdentity = { id: string; tag: string | null; timestamp: string | null };

export function readWorkerVersion(binding: unknown): WorkerVersionIdentity | null {
  if (!binding || typeof binding !== "object") return null;
  const metadata = binding as Record<string, unknown>;
  if (typeof metadata.id !== "string" || metadata.id.trim() === "") return null;
  return {
    id: metadata.id,
    tag: typeof metadata.tag === "string" && metadata.tag !== "" ? metadata.tag : null,
    timestamp: typeof metadata.timestamp === "string" ? metadata.timestamp : null,
  };
}
