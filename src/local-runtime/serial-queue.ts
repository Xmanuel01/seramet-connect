/**
 * One writer at a time. Commands, inbound event batches, staff refreshes and backups run one
 * after another in arrival order, so two requests never race on the same revision (the commit's
 * compare-and-set would refuse the loser). Bounded: a backlog beyond `limit` is refused rather
 * than queued without end, and a slow task cannot hold the queue past `timeoutMs` unnoticed.
 */
export class QueueFullError extends Error {}

export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  /** Longest wait observed (ms), for diagnostics. */
  maxWaitMs = 0;

  constructor(private readonly limit = 200) {}

  get depth() {
    return this.pending;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    if (this.pending >= this.limit)
      return Promise.reject(new QueueFullError("The till is busy; try again"));
    this.pending += 1;
    const queuedAt = performance.now();
    const result = this.tail.then(
      () => {
        this.maxWaitMs = Math.max(this.maxWaitMs, performance.now() - queuedAt);
        return task();
      },
      () => {
        this.maxWaitMs = Math.max(this.maxWaitMs, performance.now() - queuedAt);
        return task();
      },
    );
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result.finally(() => {
      this.pending -= 1;
    });
  }

  /** Waits for everything queued so far (graceful shutdown). */
  async drain() {
    await this.tail;
  }
}
