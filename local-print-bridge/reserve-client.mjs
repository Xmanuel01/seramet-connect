import http from "node:http";
import https from "node:https";

const IDLE_MS = 5 * 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const unavailable = (cause, diagnosticCode = "RELEASE_UNAVAILABLE") =>
  Object.assign(new Error("RELEASE_UNAVAILABLE"), { cause, diagnosticCode });

/**
 * Asks Seramet to release each print, over one connection that stays open between slips. A new
 * secure connection costs several trips to the server, on a slow line most of the wait.
 */
export function createReserveClient(
  endpoint,
  { timeoutMs = 8_000, releaseBudgetMs = 15_000, retryDelays = [300, 1_000, 2_500] } = {},
) {
  const transport = endpoint.protocol === "http:" ? http : https;
  const agent = new transport.Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2 });
  let lastUsed = 0;

  const send = (url, method, body, signal) =>
    new Promise((resolve, reject) => {
      const request = transport.request(url, {
        method,
        agent,
        signal,
        headers: body
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
          : {},
      });
      request.on("error", (error) =>
        reject(Object.assign(error, { reusedSocket: request.reusedSocket })),
      );
      request.on("response", (response) => {
        const chunks = [];
        let size = 0;
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > (url.pathname.endsWith("/bridge-report") ? 950_000 : 65_536))
            return response.destroy(new Error("RESPONSE_TOO_LARGE"));
          chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          lastUsed = Date.now();
          resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString("utf8") });
        });
      });
      request.end(body);
    });

  return {
    /**
     * Resolves once Seramet releases the slip. A clear refusal throws
     * DELIVERY_REQUIRES_RECONCILIATION: the slip was released before, perhaps to another PC, so
     * it may be on paper. No answer at all (the line dropped, a timeout, a server error) throws
     * RELEASE_UNAVAILABLE: nothing was sent to the printer.
     *
     * Asking again is always safe: Seramet releases a slip once, so if an earlier request did
     * arrive, a later one is refused and the slip is not printed twice.
     */
    async reserve(authorization) {
      const body = JSON.stringify({ authorization });
      const deadline = Date.now() + releaseBudgetMs;
      for (let attempt = 0; ; attempt += 1) {
        const signal = AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, deadline - Date.now())));
        let answer;
        try {
          answer = await send(endpoint, "POST", body, signal);
        } catch (error) {
          // An idle connection closed at the other end fails at once: ask again straight away.
          const wait = error.reusedSocket && attempt === 0 ? 0 : retryDelays[attempt];
          if (wait === undefined || Date.now() + wait >= deadline)
            throw unavailable(
              error,
              error?.name === "AbortError" || error?.name === "TimeoutError"
                ? "RELEASE_TIMEOUT"
                : "RELEASE_NETWORK_ERROR",
            );
          await sleep(wait);
          continue;
        }
        if (answer.status >= 500 || answer.status === 429) {
          const wait = retryDelays[attempt];
          if (wait === undefined || Date.now() + wait >= deadline)
            throw unavailable(undefined, `RELEASE_HTTP_${answer.status}`);
          await sleep(wait);
          continue;
        }
        let reserved = false;
        let diagnosticCode =
          answer.status === 200 ? "RELEASE_INVALID_RESPONSE" : `RELEASE_HTTP_${answer.status}`;
        try {
          const parsed = JSON.parse(answer.text);
          reserved = answer.status === 200 && parsed.reserved === true;
          if (
            answer.status !== 200 &&
            typeof parsed.code === "string" &&
            /^RELEASE_[A-Z0-9_]{1,65}$/.test(parsed.code)
          )
            diagnosticCode = parsed.code;
        } catch {
          reserved = false;
        }
        if (!reserved)
          throw Object.assign(new Error("DELIVERY_REQUIRES_RECONCILIATION"), { diagnosticCode });
        return;
      }
    },
    async report(envelope) {
      const url = new URL("/api/seramet/printing/bridge-report", endpoint);
      const answer = await send(
        url,
        "POST",
        JSON.stringify(envelope),
        AbortSignal.timeout(timeoutMs),
      );
      if (answer.status !== 200) throw new Error("BRIDGE_REPORT_UNAVAILABLE");
      return JSON.parse(answer.text);
    },
    /** Opens the connection ahead of a print the till is about to send. */
    warm() {
      if (Date.now() - lastUsed < IDLE_MS / 5) return;
      lastUsed = Date.now();
      const url = new URL("/api/seramet/health/live", endpoint);
      return send(url, "GET", undefined, AbortSignal.timeout(timeoutMs)).catch(() => {
        lastUsed = 0;
      });
    },
    close() {
      agent.destroy();
    },
  };
}
