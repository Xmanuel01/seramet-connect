/** branches.business_day_cutoff_minutes defaults to 240 (4:00 AM) in the schema. */
export const DEFAULT_BUSINESS_DAY_CUTOFF_MINUTES = 240;

/**
 * The branch's business-day cutoff in minutes after midnight. Every screen and service uses
 * this, so a branch record without the setting falls back to the same 4:00 AM the database
 * uses, never to midnight in one place and 4:00 AM in another.
 */
export function branchCutoffMinutes(
  branch: { metadata?: Record<string, unknown> | null } | null | undefined,
) {
  const value = Number(branch?.metadata?.["businessDayCutoffMinutes"]);
  return Number.isInteger(value) && value >= 0 && value < 1_440
    ? value
    : DEFAULT_BUSINESS_DAY_CUTOFF_MINUTES;
}
