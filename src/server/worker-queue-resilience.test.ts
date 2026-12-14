import { describe, expect, it, vi } from "vitest";
import type { SerametEnv } from "@/lib/seramet-auth";
import type { DurableQueueMessage } from "@/server/environment";
import { handleWorkerQueue, type SerametWorkerMessage } from "@/server/workers";

/**
 * Production audit 2026-12-13 (queue retry and dead-letter handling): a database outage must not
 * turn one failing message into a failed batch. Each message is retried on its own, with backoff,
 * and the Cloudflare queue's max_retries then moves a message that never succeeds to the DLQ.
 */
function message(jobId: string, attempts = 1) {
  const ack = vi.fn();
  const retry = vi.fn();
  const queued: DurableQueueMessage<SerametWorkerMessage> = {
    id: `message-${jobId}`,
    timestamp: new Date(),
    body: {
      kind: "worker-job",
      tenantId: "tenant-a",
      jobId,
      correlationId: `correlation-${jobId}`,
    },
    attempts,
    ack,
    retry,
  };
  return { queued, ack, retry };
}

describe("durable queue failure handling", () => {
  it("retries each message with backoff when even the failure record cannot be written", async () => {
    const unavailable = {
      prepare: vi.fn(() => {
        throw new Error("database unavailable");
      }),
    } as unknown as NonNullable<SerametEnv["SERAMET_DB"]>;
    const first = message("job-1", 1);
    const second = message("job-2", 4);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const plain = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await expect(
        handleWorkerQueue({ queue: "disposable", messages: [first.queued, second.queued] }, {
          SERAMET_DB: unavailable,
          SERAMET_ENVIRONMENT: "test",
        } as SerametEnv),
      ).resolves.toBeUndefined();
    } finally {
      log.mockRestore();
      info.mockRestore();
      warn.mockRestore();
      plain.mockRestore();
    }
    expect(first.ack).not.toHaveBeenCalled();
    expect(second.ack).not.toHaveBeenCalled();
    expect(first.retry).toHaveBeenCalledTimes(1);
    expect(second.retry).toHaveBeenCalledTimes(1);
    const firstDelay = first.retry.mock.calls[0]?.[0]?.delaySeconds as number;
    const secondDelay = second.retry.mock.calls[0]?.[0]?.delaySeconds as number;
    // Backoff grows with the queue's delivery count and stays within the 15-minute ceiling.
    expect(firstDelay).toBeGreaterThanOrEqual(5);
    expect(secondDelay).toBeGreaterThan(firstDelay);
    expect(secondDelay).toBeLessThanOrEqual(900);
  });
});
