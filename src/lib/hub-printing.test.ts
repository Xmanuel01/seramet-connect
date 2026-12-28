import { expect, it, vi } from "vitest";
import type { HubClient } from "@/lib/hybrid-hub-client";
import { followHubPrint, printDocumentOnHub } from "@/lib/hub-printing";

const scope = { tenantId: "t", branchId: "b", userId: "u" };
const fast = { waitMs: 60, everyMs: 5 };
const job = (id: string, status: string, last_error: string | null = null) => ({
  id,
  source_id: "BILL-1",
  status,
  last_error,
});
const client = (...answers: object[]) => {
  const request = vi.fn(async () => (answers.length > 1 ? answers.shift() : answers[0]));
  return { hub: { request } as unknown as HubClient, request };
};

it("asks for the record, never its text, and waits for its own print jobs", async () => {
  const { hub, request } = client(
    { jobIds: ["j1"] },
    { jobs: [job("other", "SENT"), job("j1", "PRINTING")] },
    { jobs: [job("j1", "SENT")] },
  );
  const input = { documentType: "BILL", recordId: "BILL-1" };
  expect((await printDocumentOnHub(hub, scope, input, fast)).accepted).toBe(true);
  expect(request).toHaveBeenNthCalledWith(1, scope, "POST", "print/document", input);
  expect(request).toHaveBeenCalledTimes(3);
});

it.each([
  ["FAILED", /Didn't reach the printer/],
  ["UNCERTAIN", /may not have printed/],
])("says so when a print is %s", async (status, message) => {
  const { hub } = client({ jobs: [job("j1", status)] });
  const outcome = await followHubPrint(hub, scope, () => true, fast);
  expect(outcome).toMatchObject({ accepted: false, message: expect.stringMatching(message) });
});

it("stops waiting while the PC is still trying", async () => {
  const { hub } = client({ jobs: [job("j1", "PENDING", "RAW_SPOOL_UNAVAILABLE")] });
  expect((await followHubPrint(hub, scope, () => true, fast)).message).toMatch(/yet/);
});
