import { z } from "zod";
import { remoteResultDetailSchema } from "@/hybrid/remote-commands";
import { SYNC_PROTOCOL_VERSION } from "@/hybrid/sync-protocol";

/**
 * Local-to-cloud command ingestion, sync protocol v1 (docs/hybrid/phase-4/EVENT_INGESTION_SPECIFICATION.md).
 *
 * The till uploads the commands it committed, in its own commit order. The cloud does not import
 * the till's records: it re-runs each command through the same business rules, under the same
 * clock and identifier context, with the person re-authorised from the cloud's own staff data,
 * and only then compares the outcome with what the till recorded. Numbers here are technical
 * safety and resource bounds, not restaurant business configuration.
 */
export const ingestionLimits = {
  /** Commands per upload request. */
  maxCommandsPerBatch: 50,
  /** Whole request body. */
  maxBodyBytes: 512 * 1024,
  /** One command's payload. */
  maxPayloadBytes: 64 * 1024,
  /** Fingerprinted record changes reported for one command. */
  maxChangesPerCommand: 300,
  /**
   * How far a till's clock may run ahead of the cloud's when it commits. A command dated
   * further in the future is held for review: its business date cannot be trusted.
   */
  clockAheadToleranceMs: 10 * 60_000,
  /** Payment references per upload. */
  maxPaymentReferencesPerBatch: 100,
  /** Device inbox items per page. */
  maxInboxPage: 100,
} as const;

/** Upload requests per minute per installation (separate from pull polling). */
export const ingestionRateLimit = { bucket: "hybrid-ingest-device", limit: 60, windowSeconds: 60 };

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const iso = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)), "ISO instant");
const entityType = z.string().regex(/^(state|payments):[A-Za-z]{2,64}$/);
const entityId = z.string().min(1).max(200);

export const fingerprintedChangeSchema = z
  .object({
    entityType,
    entityId,
    fingerprint: sha256.nullable(),
    created: z.boolean(),
  })
  .strict();

export const localCommandSubmissionSchema = z
  .object({
    commandId: z.string().uuid(),
    /** The installation's upload numbering: 1, 2, 3... in its commit order, never reused. */
    uploadSequence: z.number().int().positive().max(2_147_483_647),
    idempotencyKey: z.string().regex(/^[A-Za-z0-9:_-]{8,200}$/),
    authorityEpoch: z.number().int().positive(),
    fencingToken: z.string().uuid(),
    action: z.string().regex(/^[A-Za-z]{2,100}$/),
    actorId: z.string().min(1).max(200),
    payload: z.unknown(),
    payloadHash: sha256,
    clockAt: iso,
    committedAt: iso,
    changes: z.array(fingerprintedChangeSchema).max(ingestionLimits.maxChangesPerCommand),
    /**
     * Restore count of the till when it committed the command (0 before any restore). The cloud
     * derives the record namespace from the device id and this number, so a till can only ever
     * name namespaces of its own enrollment.
     */
    namespaceEpoch: z.number().int().min(0).max(1_000).default(0),
  })
  .strict();
export type LocalCommandSubmission = z.infer<typeof localCommandSubmissionSchema>;

export const commandBatchSchema = z
  .object({
    protocolVersion: z.literal(SYNC_PROTOCOL_VERSION),
    /** Commands the installation still holds after this batch (for visibility while offline). */
    pendingAfterBatch: z.number().int().nonnegative().max(10_000_000),
    commands: z.array(localCommandSubmissionSchema).min(1).max(ingestionLimits.maxCommandsPerBatch),
  })
  .strict();

/**
 * A command the till forwards while online for a record the cloud owns (for example a
 * marketplace order): it is applied in the cloud first and reaches the till as an event.
 */
export const delegatedCommandSchema = z
  .object({
    protocolVersion: z.literal(SYNC_PROTOCOL_VERSION),
    commandId: z.string().uuid(),
    idempotencyKey: z.string().regex(/^[A-Za-z0-9:_-]{8,200}$/),
    authorityEpoch: z.number().int().positive(),
    fencingToken: z.string().uuid(),
    action: z.string().regex(/^[A-Za-z]{2,100}$/),
    actorId: z.string().min(1).max(200),
    payload: z.unknown(),
    payloadHash: sha256,
  })
  .strict();

/** Outcome of one uploaded command. Only ACCEPTED and DUPLICATE carry cloud business effects. */
export const commandOutcomes = [
  /** Replayed and committed now; business effects exist exactly once. */
  "ACCEPTED",
  /** Already committed by an earlier upload; nothing was done again. */
  "DUPLICATE",
  /** Not committed; kept with its payload for review (conflict opened). Never discarded. */
  "QUARANTINED",
  /** Not attempted: it depends on a quarantined command. Kept for review with it. */
  "BLOCKED",
] as const;
export type CommandOutcome = (typeof commandOutcomes)[number];

/** Why a batch stopped early. The till retries from `nextSequence` later. */
export const retryableBatchStops = [
  "OUT_OF_ORDER",
  "CONCURRENT_CHANGE",
  "STORAGE_UNAVAILABLE",
  "AUTHORITY_NOT_YET_KNOWN",
] as const;
export type RetryableBatchStop = (typeof retryableBatchStops)[number];

export type CommandResult = {
  uploadSequence: number;
  commandId: string;
  outcome: CommandOutcome;
  conflictId?: string;
  conflictType?: string;
  cloudRevision?: number;
};

/** The canonical hash the till and the cloud both compute over a command's body. */
export function commandHashInput(action: string, payload: unknown) {
  return JSON.stringify({ action, payload: payload ?? null });
}

/** Cloud idempotency key for an installation's command: scoped so no other writer can collide. */
export function cloudIdempotencyKey(deviceId: string, localKey: string) {
  return `hybrid:${deviceId}:${localKey}`.slice(0, 255);
}

export const paymentReferenceUploadSchema = z
  .object({
    protocolVersion: z.literal(SYNC_PROTOCOL_VERSION),
    references: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            invoiceId: entityId,
            paymentMethodId: entityId,
            category: z.string().regex(/^[A-Z_]{2,40}$/),
            reference: z.string().regex(/^[A-Z0-9-]{6,40}$/),
            amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
            currency: z.string().regex(/^[A-Z]{3}$/),
            recordedBy: z.string().min(1).max(200),
            recordedAt: iso,
            authorityEpoch: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .min(1)
      .max(ingestionLimits.maxPaymentReferencesPerBatch),
  })
  .strict();

export const releaseAuthoritySchema = z
  .object({
    epoch: z.number().int().positive(),
    fencingToken: z.string().uuid(),
    /** The last upload sequence the installation assigned under this epoch. */
    finalUploadSequence: z.number().int().nonnegative(),
    reason: z.string().trim().min(3).max(300),
  })
  .strict();

export const grantAuthoritySchema = z
  .object({
    deviceId: z.string().min(1).max(200),
    reason: z.string().trim().min(8).max(300),
    expectedEpoch: z.number().int().nonnegative(),
  })
  .strict();

export const revokeAuthoritySchema = z
  .object({
    reason: z.string().trim().min(8).max(300),
    expectedEpoch: z.number().int().positive(),
    /**
     * The till cannot be reached, and the manager accepts that any sale it records after this
     * point goes to review instead of being accepted automatically.
     */
    forced: z.boolean(),
  })
  .strict();

export const resolveConflictSchema = z
  .object({
    action: z.enum(["RETRY", "DISMISS"]),
    reason: z.string().trim().min(8).max(500),
  })
  .strict();

export const inboxAckSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            result: z.enum(["APPLIED", "FAILED"]),
            code: z
              .string()
              .regex(/^[A-Z0-9_]{2,64}$/)
              .optional(),
            /** Phase 5: what a remote management command found or did (bounded, flat). */
            detail: remoteResultDetailSchema.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(ingestionLimits.maxInboxPage),
  })
  .strict();

export const authorityConfirmSchema = z
  .object({ epoch: z.number().int().positive(), fencingToken: z.string().uuid() })
  .strict();

export const paymentDecisionSchema = z
  .object({ decision: z.enum(["VERIFY", "REJECT"]), reason: z.string().trim().min(8).max(500) })
  .strict();
