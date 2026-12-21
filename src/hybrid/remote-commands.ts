import { z } from "zod";

/**
 * Remote management commands (hybrid Phase 5, docs/hybrid/phase-5/REMOTE_MANAGEMENT.md).
 *
 * A manager asks a branch hub to do one bounded, auditable thing. Commands travel through the
 * Phase 4 device inbox (ordered, delivered at least once, applied at most once per inbox item,
 * acknowledged durably with a result). None of them records, edits or deletes a sale, payment or
 * stock movement: money and stock still change only through transaction commands.
 */
export const REMOTE_COMMAND_KINDS = [
  "REMOTE_SYNC_NOW",
  "REMOTE_BACKUP_NOW",
  "REMOTE_INTEGRITY_CHECK",
  "REMOTE_SUSPEND_LOCAL_SELLING",
  "REMOTE_REPORT_STATUS",
  "REMOTE_REVOKE_TERMINAL",
] as const;
export type RemoteCommandKind = (typeof REMOTE_COMMAND_KINDS)[number];

export const remoteCommandLimits = {
  /** A command older than this when it reaches the hub is refused, not run late. */
  defaultTtlMinutes: 60,
  maximumTtlMinutes: 24 * 60,
  /** Result details the hub may report, in bytes of JSON. */
  maximumDetailBytes: 4_096,
};

export const issueRemoteCommandSchema = z
  .object({
    deviceId: z.string().min(1).max(200),
    kind: z.enum(REMOTE_COMMAND_KINDS),
    reason: z.string().trim().min(5).max(300),
    ttlMinutes: z.number().int().min(1).max(remoteCommandLimits.maximumTtlMinutes).optional(),
    /** Only REMOTE_REVOKE_TERMINAL takes a target: the branch device to remove. */
    terminalId: z.string().uuid().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.kind === "REMOTE_REVOKE_TERMINAL" && !value.terminalId)
      context.addIssue({
        code: "custom",
        message: "Name the device to remove",
        path: ["terminalId"],
      });
    if (value.kind !== "REMOTE_REVOKE_TERMINAL" && value.terminalId)
      context.addIssue({
        code: "custom",
        message: "Only device removal takes a device",
        path: ["terminalId"],
      });
  });

/** Result detail a hub reports with its acknowledgement: small, flat, no free text from users. */
export const remoteResultDetailSchema = z
  .record(
    z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,40}$/),
    z.union([z.string().max(200), z.number(), z.boolean(), z.null()]),
  )
  .refine((value) => Object.keys(value).length <= 30, "Too many result fields")
  .refine(
    (value) => JSON.stringify(value).length <= remoteCommandLimits.maximumDetailBytes,
    "Result detail too large",
  );

export const isRemoteCommandKind = (kind: string): kind is RemoteCommandKind =>
  (REMOTE_COMMAND_KINDS as readonly string[]).includes(kind);
