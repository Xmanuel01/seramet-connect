import { createHmac } from "node:crypto";

export function signBridgeReport(config, version, events, now = Date.now()) {
  const payload = JSON.stringify({
    tenantId: config.tenantId,
    branchId: config.branchId,
    bridgeId: config.bridgeId,
    version,
    sentAt: now,
    events,
  });
  return {
    payload,
    signature: createHmac("sha256", config.signingKey)
      .update("seramet-bridge-report-v1:" + payload)
      .digest("hex"),
  };
}

/** Independent of the browser. Failed telemetry never blocks a print.
 * Keep the SQLite outbox until an authenticated server response acknowledges
 * its exact IDs. Heartbeat every five minutes; batch and back off on outages.
 */
export function createBridgeReporter(
  config,
  version,
  store,
  report,
  { heartbeatMs = 300_000, flushMs = 2_000, maxBackoffMs = 300_000 } = {},
) {
  let timer;
  let timerAt = 0;
  let running;
  let stopped = false;
  let backoff = 0;
  const schedule = (delay) => {
    if (stopped || running || timer) return;
    timerAt = Date.now() + delay;
    timer = setTimeout(() => {
      timer = undefined;
      running = flush().finally(() => {
        running = undefined;
        schedule(backoff || (store.pendingReports().length ? flushMs : heartbeatMs));
      });
    }, delay);
    timer.unref?.();
  };
  const flush = async () => {
    try {
      const events = store.pendingReports();
      const response = await report(signBridgeReport(config, version, events));
      if (!Array.isArray(response?.accepted)) throw new Error("INVALID_REPORT_ACK");
      const expected = new Set(events.map((e) => e.id));
      store.ackReports(response.accepted.filter((id) => expected.has(id)));
      backoff = events.some((e) => !response.accepted.includes(e.id))
        ? Math.min(maxBackoffMs, Math.max(15_000, backoff * 2))
        : 0;
    } catch {
      backoff = Math.min(maxBackoffMs, Math.max(15_000, backoff * 2));
    }
  };
  const notify = () => {
    if (stopped || running || backoff) return;
    // Continuous printing must not postpone a pending diagnostic batch forever.
    if (timer && timerAt <= Date.now() + flushMs) return;
    if (timer) clearTimeout(timer);
    timer = undefined;
    schedule(flushMs);
  };
  schedule(0);
  return {
    notify,
    async close() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
