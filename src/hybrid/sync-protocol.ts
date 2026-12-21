import { z } from "zod";

/**
 * Cloud synchronisation protocol v1 (docs/hybrid/phase-2/SYNC_API.md). Pure rules shared by
 * the cloud API and, later, the local installation. Numbers here are technical safety and
 * resource bounds, not restaurant business configuration.
 */
export const SYNC_PROTOCOL_VERSION = 1;
export const SUPPORTED_SYNC_PROTOCOL_VERSIONS: readonly number[] = [1];

export const syncLimits = {
  /** Events per page: default and hard maximum. */
  defaultPageSize: 200,
  maxPageSize: 500,
  /** A page stops early once its serialized events pass this size. */
  maxPageBytes: 256 * 1024,
  /** Failure reports accepted per acknowledgement. */
  maxFailuresPerAck: 50,
  /** Attempts before a failing event is quarantined for a person to review. */
  maxEventAttempts: 5,
  /** Request bodies are small JSON documents. */
  maxBodyBytes: 32 * 1024,
} as const;

/** Device requests per minute (pull, ack, status). Generous for adaptive polling. */
export const deviceRateLimit = { bucket: "hybrid-sync-device", limit: 120, windowSeconds: 60 };
/** Administrative requests per minute per user. */
export const adminRateLimit = { bucket: "hybrid-sync-admin", limit: 30, windowSeconds: 60 };

const boundedInteger = (fallback: number, minimum: number, maximum: number, raw?: string) => {
  const value = raw === undefined || raw.trim() === "" ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) return fallback;
  return value;
};

export type SyncRuntimePolicy = {
  /** Acknowledged events are kept at least this long, for controlled replay. */
  minRetentionHours: number;
  /** No event is kept longer than this; an installation offline longer must resynchronise. */
  maxRetentionDays: number;
  /** Lifetime of an installation credential before it must be rotated. */
  credentialDays: number;
};

/** Environment overrides are bounded; an invalid value falls back to the documented default. */
export function syncRuntimePolicy(env: {
  HYBRID_SYNC_MIN_RETENTION_HOURS?: string;
  HYBRID_SYNC_MAX_RETENTION_DAYS?: string;
  HYBRID_SYNC_CREDENTIAL_DAYS?: string;
}): SyncRuntimePolicy {
  return {
    minRetentionHours: boundedInteger(72, 1, 24 * 30, env.HYBRID_SYNC_MIN_RETENTION_HOURS),
    maxRetentionDays: boundedInteger(30, 1, 365, env.HYBRID_SYNC_MAX_RETENTION_DAYS),
    credentialDays: boundedInteger(90, 1, 365, env.HYBRID_SYNC_CREDENTIAL_DAYS),
  };
}

type CursorExpired = { kind: "expired"; oldestRetained: number | null };
export type CursorState = { kind: "ok" } | { kind: "ahead" } | CursorExpired;

/**
 * Whether a consumer that has applied every event up to `after` can continue from there.
 * `oldestRetained` is the lowest position still stored (null when none is). The consumer is
 * behind the retained history when positions after `after` were pruned before it read them.
 */
export function classifyCursor(input: {
  after: number;
  head: number;
  oldestRetained: number | null;
}): CursorState {
  if (input.after > input.head) return { kind: "ahead" };
  if (input.after === input.head) return { kind: "ok" };
  if (input.oldestRetained === null || input.oldestRetained > input.after + 1)
    return { kind: "expired", oldestRetained: input.oldestRetained };
  return { kind: "ok" };
}

/**
 * Exponential backoff with full jitter, capped. Used for scheduling a failed event's retry and
 * documented for installation network retries. `random` is injectable for deterministic tests.
 */
export function retryDelayMs(
  attempt: number,
  options: { baseMs?: number; capMs?: number; random?: () => number } = {},
) {
  const base = options.baseMs ?? 1_000;
  const cap = options.capMs ?? 15 * 60_000;
  const random = options.random ?? Math.random;
  const exponent = Math.min(Math.max(attempt - 1, 0), 30);
  const ceiling = Math.min(cap, base * 2 ** exponent);
  return Math.floor(ceiling / 2 + random() * (ceiling / 2));
}

/**
 * How long an installation should wait before its next pull. More pages waiting: at once.
 * Events just received: the base interval. Nothing new: back off with every idle poll up to
 * the cap, so an idle branch costs a handful of requests an hour instead of one a second.
 */
export function adaptivePollDelayMs(input: {
  hasMore: boolean;
  received: number;
  idlePolls: number;
}) {
  if (input.hasMore) return 0;
  const base = 5_000;
  if (input.received > 0) return base;
  return Math.min(5 * 60_000, base * 2 ** Math.min(Math.max(input.idlePolls, 0), 6));
}

/**
 * The highest position whose events may be pruned for one restaurant. Events after the
 * slowest active installation's checkpoint, and events named by unresolved failures, are kept;
 * age limits are applied by the caller.
 */
export function retentionFloor(input: {
  head: number;
  activeCheckpoints: readonly number[];
  oldestUnresolvedFailure: number | null;
}) {
  const consumed = input.activeCheckpoints.length
    ? Math.min(...input.activeCheckpoints)
    : input.head;
  const failureBound =
    input.oldestUnresolvedFailure === null ? consumed : input.oldestUnresolvedFailure - 1;
  return Math.max(0, Math.min(consumed, failureBound, input.head));
}

/** What a failure report does to its stored record: retry later, or quarantine. */
export function scheduleFailure(input: {
  previousAttempts: number;
  now: Date;
  random?: () => number;
}) {
  const attempts = input.previousAttempts + 1;
  if (attempts >= syncLimits.maxEventAttempts)
    return { attempts, status: "QUARANTINED" as const, nextRetryAt: null };
  return {
    attempts,
    status: "RETRYING" as const,
    nextRetryAt: new Date(
      input.now.getTime() + retryDelayMs(attempts, input.random ? { random: input.random } : {}),
    ).toISOString(),
  };
}

const sequence = z.number().int().nonnegative().max(2_147_483_647);
const errorCode = z
  .string()
  .regex(/^[A-Z0-9_]{2,64}$/, "Use an upper-case error code; no free text or customer data");

export const acknowledgementSchema = z
  .object({
    checkpoint: sequence,
    failures: z
      .array(z.object({ sequence: sequence.min(1), code: errorCode }).strict())
      .max(syncLimits.maxFailuresPerAck)
      .default([]),
    resolved: z.array(sequence.min(1)).max(syncLimits.maxFailuresPerAck).default([]),
  })
  .strict();

export const replaySchema = z.object({ fromSequence: sequence.min(1) }).strict();

export const registrationSchema = z
  .object({
    hardwareDeviceId: z.string().min(1).max(200),
    registrationKey: z.string().min(16).max(200),
    protocolVersion: z.number().int().positive(),
    appVersion: z.string().max(64).optional(),
  })
  .strict();

export const revocationSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

export const resolveFailuresSchema = z
  .object({ sequences: z.array(sequence.min(1)).min(1).max(syncLimits.maxFailuresPerAck) })
  .strict();

/**
 * Contract only (Phase 4+): the envelope a local installation will submit for a command it
 * committed offline. No endpoint accepts it in Phase 2; offline financial writes stay
 * disabled until the conflict-resolution and local transaction phases are certified.
 */
export const localCommandEnvelopeSchema = z
  .object({
    commandId: z.string().uuid(),
    deviceId: z.string().min(1).max(200),
    localSequence: z.number().int().positive(),
    protocolVersion: z.literal(SYNC_PROTOCOL_VERSION),
    authorityEpoch: z.number().int().nonnegative(),
    expectedRevision: z.number().int().nonnegative(),
    action: z.string().min(1).max(100),
    payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
    committedLocallyAt: z.string(),
  })
  .strict();
export type LocalCommandEnvelope = z.infer<typeof localCommandEnvelopeSchema>;
