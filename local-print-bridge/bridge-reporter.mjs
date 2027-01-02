import { createHmac } from "node:crypto";

export function signBridgeReport(
  config,
  version,
  events,
  now = Date.now(),
  pull = false,
  offset = 0,
) {
  const payload = JSON.stringify({
    tenantId: config.tenantId,
    branchId: config.branchId,
    bridgeId: config.bridgeId,
    version,
    sentAt: now,
    ...(pull ? { pull: true, offset } : {}),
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
 * its exact IDs. Use the configured heartbeat interval; batch and back off on outages.
 */
export function createBridgeReporter(
  config,
  version,
  store,
  report,
  { receive = undefined, heartbeatMs = 300_000, flushMs = 2_000, maxBackoffMs = 300_000 } = {},
) {
  let offset = 0;
  let urgent = false;
  let more = false;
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
      urgent = false;
      running = flush().finally(() => {
        running = undefined;
        schedule(
          backoff ||
            (urgent ? 200 : more ? 210 : store.pendingReports().length ? flushMs : heartbeatMs),
        );
      });
    }, delay);
    timer.unref?.();
  };
  const flush = async () => {
    try {
      const events = store.pendingReports();
      const response = await report(
        signBridgeReport(config, version, events, Date.now(), Boolean(receive), offset),
      );
      offset = Number.isSafeInteger(response?.nextOffset) ? response.nextOffset : 0;
      more = offset > 0;
      if (!Array.isArray(response?.accepted)) throw new Error("INVALID_REPORT_ACK");
      const expected = new Set(events.map((e) => e.id));
      store.ackReports(response.accepted.filter((id) => expected.has(id)));
      if (receive && Array.isArray(response.work) && response.work.length) {
        for (const entry of response.work) receive(entry);
        more = true;
      }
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
    wake() {
      if (stopped || backoff || urgent) return;
      urgent = true;
      if (running) return;
      if (timer) clearTimeout(timer);
      timer = undefined;
      offset = 0;
      // Give the originating till a brief head start on a multi-station claim.
      schedule(200);
    },
    async close() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}

// The socket carries a wake signal only. Signed pulls and copy reservations stay authoritative.
export function watchPrintWake(config, version, wake, Socket = globalThis.WebSocket) {
  let stopped = false,
    socket,
    retry,
    heartbeat,
    failures = 0;
  function connect() {
    if (stopped) return;
    const url = new URL("/api/seramet/printing/wake", config.authorizationEndpoint);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const payload = signBridgeReport(config, version, []).payload;
    url.searchParams.set("payload", payload);
    url.searchParams.set(
      "signature",
      createHmac("sha256", config.signingKey)
        .update("seramet-print-wake-v1:" + payload)
        .digest("hex"),
    );
    function reconnect() {
      clearInterval(heartbeat);
      if (stopped || retry) return;
      retry = setTimeout(
        () => {
          retry = undefined;
          connect();
        },
        Math.min(60000, 2000 * 2 ** Math.min(5, failures++)),
      );
      retry.unref?.();
    }
    try {
      socket = new Socket(url);
      let alive = true;
      socket.onmessage = ({ data }) => {
        alive = true;
        if (data === "print") {
          failures = 0;
          wake();
        }
      };
      socket.onerror = () => socket.close();
      socket.onclose = reconnect;
      heartbeat = setInterval(() => {
        if (!alive || socket.readyState !== 1) {
          socket.close();
          return;
        }
        alive = false;
        socket.send("ping");
      }, 20000);
      heartbeat.unref?.();
    } catch {
      reconnect();
    }
  }
  connect();
  return () => {
    stopped = true;
    clearInterval(heartbeat);
    clearTimeout(retry);
    socket?.close();
  };
}
