import type { IntegrationOutbox } from "@/integrations/runtime/models";

export type AvailabilityOutcome = {
  connectionId: string;
  status: IntegrationOutbox["status"] | "REJECTED" | "UNKNOWN";
  message?: string;
};

export function validActionKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

// Keep the original clock as well as the keys. Recomputing absolute times on a retry
// would turn the same button press into a different schedule.
export function manualAttempt(
  previous: ManualAttempt | undefined,
  intent: unknown,
  count = 1,
): ManualAttempt {
  const signature = JSON.stringify(intent);
  if (previous?.signature === signature) return previous;
  return {
    signature,
    now: new Date(),
    keys: Array.from({ length: count }, () => crypto.randomUUID()),
  };
}

export type ManualAttempt = { signature: string; now: Date; keys: string[] };

export function describeAvailability(
  targets: { id: string; displayName: string }[],
  outcomes: AvailabilityOutcome[] | undefined,
) {
  let retry = false;
  let acknowledged = 0;
  const details = targets.map((target) => {
    const result = outcomes?.find((row) => row.connectionId === target.id);
    const name = target.displayName;
    if (result && ["PENDING", "PROCESSING", "RETRY_PENDING", "PROCESSED"].includes(result.status))
      acknowledged++;
    switch (result?.status) {
      case "PENDING":
        return name + ": queued";
      case "PROCESSING":
        return name + ": processing";
      case "RETRY_PENDING":
        return name + ": provider retry pending";
      case "PROCESSED":
        return name + ": already processed";
      case "DEAD_LETTER":
        return name + ": delivery failed; check exceptions";
      case "REJECTED":
        retry = true;
        return name + ": " + (result.message ?? "rejected");
      default:
        retry = true;
        return name + ": queue status unknown; retry the same action";
    }
  });
  return { details: details.join("; "), retry, acknowledged };
}
