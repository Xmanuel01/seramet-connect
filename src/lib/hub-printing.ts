import type { HubClient, HubScope } from "@/lib/hybrid-hub-client";

/**
 * Printing while the branch sells through its own PC (docs/hybrid/phase-6/POS_HUB_ROUTING.md).
 * That PC holds the sale and prints it, with or without internet; the cloud can't approve a
 * print for a sale it may not have yet. The screen asks for a record and follows its outcome.
 */
type HubPrintJob = { id: string; source_id: string; status: string; last_error: string | null };
export type HubPrintOutcome = { accepted: boolean; message: string };

const FINISHED = new Set(["SENT", "FAILED", "UNCERTAIN"]);

function outcomeOf(jobs: HubPrintJob[]): HubPrintOutcome {
  if (jobs.every((job) => job.status === "SENT"))
    return { accepted: true, message: "Sent to the printer. Check that it printed." };
  if (jobs.some((job) => job.status === "UNCERTAIN"))
    return {
      accepted: false,
      message: "This may not have printed. Check the printer before printing again.",
    };
  return {
    accepted: false,
    message: "Didn't reach the printer. Check it's switched on and connected.",
  };
}

/** Waits for the PC to finish the matching print jobs; it keeps trying after this gives up. */
export async function followHubPrint(
  client: HubClient,
  scope: HubScope,
  matches: (job: HubPrintJob) => boolean,
  options: { waitMs?: number; everyMs?: number } = {},
): Promise<HubPrintOutcome> {
  const until = Date.now() + (options.waitMs ?? 45_000);
  let tried = false;
  while (Date.now() < until) {
    const { jobs } = await client.request<{ jobs: HubPrintJob[] }>(scope, "GET", "print/jobs");
    const mine = jobs.filter(matches);
    if (mine.length && mine.every((job) => FINISHED.has(job.status))) return outcomeOf(mine);
    tried ||= mine.some((job) => job.last_error);
    await new Promise((resolve) => setTimeout(resolve, options.everyMs ?? 500));
  }
  return {
    accepted: false,
    message: tried
      ? "Didn't reach the printer yet. Check it's switched on and connected."
      : "No answer from the printer yet. Check whether it printed before trying again.",
  };
}

export async function printDocumentOnHub(
  client: HubClient,
  scope: HubScope,
  input: { documentType: string; recordId: string; reprintReason?: string },
  options?: { waitMs?: number; everyMs?: number },
): Promise<HubPrintOutcome> {
  const { jobIds } = await client.request<{ jobIds: string[] }>(
    scope,
    "POST",
    "print/document",
    input,
  );
  return followHubPrint(client, scope, (job) => jobIds.includes(job.id), options);
}
