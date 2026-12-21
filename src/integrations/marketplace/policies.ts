import { z } from "zod";

// Operational scheduling horizon, not a tenant-specific business rule.
export const MAX_MARKETPLACE_DURATION_MINUTES = 7 * 24 * 60;
export type AvailabilityDuration = "MANUAL" | "TODAY" | `${number}`;
export const durationSchema = z.union([
  z.enum(["MANUAL", "TODAY"]),
  z
    .string()
    .regex(/^\d+$/)
    .refine((value) => {
      const minutes = Number(value);
      return (
        Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MARKETPLACE_DURATION_MINUTES
      );
    }, "Duration must be 1 to 10080 whole minutes"),
]);

export const marketplacePolicySchema = z
  .object({
    defaultPrepMinutes: z.number().int().min(1).max(240),
    maximumPrepMinutes: z.number().int().min(1).max(480),
    slaWarningMinutes: z.number().int().min(1).max(240),
    defaultPauseDuration: durationSchema,
    defaultPauseDelayMinutes: z.number().int().min(0).max(MAX_MARKETPLACE_DURATION_MINUTES),
    defaultUnavailableDuration: durationSchema,
    unmappedItemPolicy: z
      .enum(["MANAGER_REVIEW", "AUTO_REJECT", "USE_EXTERNAL_DESCRIPTION"])
      .optional(),
    uberOrderApi: z.enum(["EATS_POS", "DELIVERY"]).optional(),
  })
  .strict()
  .refine((value) => value.defaultPrepMinutes <= value.maximumPrepMinutes, {
    message: "Default preparation time cannot exceed the maximum",
  });
export type MarketplacePolicy = z.infer<typeof marketplacePolicySchema>;

export function policyDuration(
  value: unknown,
  fallback: AvailabilityDuration,
): AvailabilityDuration {
  const parsed = durationSchema.safeParse(value);
  return parsed.success ? (parsed.data as AvailabilityDuration) : fallback;
}

export function pauseStart(delay: string, now: Date): Date {
  if (
    !/^\d+$/.test(delay) ||
    !Number.isInteger(Number(delay)) ||
    Number(delay) > MAX_MARKETPLACE_DURATION_MINUTES
  )
    throw new Error("Pause delay must be 0 to 10080 whole minutes");
  return new Date(now.getTime() + Number(delay) * 60_000);
}
