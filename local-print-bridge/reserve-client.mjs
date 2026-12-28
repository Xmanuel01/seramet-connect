import http from "node:http";
import https from "node:https";

const IDLE_MS = 5 * 60_000;

/**
 * Asks Seramet to release each print, over one connection that stays open between slips. A new
 * secure connection costs several trips to the server, on a slow line most of the wait.
 */
export function createReserveClient(endpoint, { timeoutMs = 10_000 } = {}) {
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
          if (size > 65_536) return response.destroy(new Error("RESPONSE_TOO_LARGE"));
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
    async reserve(authorization) {
      const body = JSON.stringify({ authorization });
      const signal = AbortSignal.timeout(timeoutMs);
      let answer;
      try {
        answer = await send(endpoint, "POST", body, signal);
      } catch (error) {
        // An idle connection may have been closed at the other end. Asking again is safe: Seramet
        // releases a print once, so if the first request did arrive this one is refused.
        if (!error.reusedSocket || signal.aborted) throw error;
        answer = await send(endpoint, "POST", body, signal);
      }
      let reserved = false;
      try {
        reserved = answer.status === 200 && JSON.parse(answer.text).reserved === true;
      } catch {
        reserved = false;
      }
      if (!reserved) throw new Error("DELIVERY_REQUIRES_RECONCILIATION");
    },
    /** Opens the connection ahead of a print the till is about to send. */
    warm() {
      if (Date.now() - lastUsed < IDLE_MS / 5) return;
      lastUsed = Date.now();
      const url = new URL("/api/seramet/health/live", endpoint);
      send(url, "GET", undefined, AbortSignal.timeout(timeoutMs)).catch(() => {
        lastUsed = 0;
      });
    },
    close() {
      agent.destroy();
    },
  };
}
