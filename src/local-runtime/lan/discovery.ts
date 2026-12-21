import { createSocket, type Socket } from "node:dgram";
import { randomBytes } from "node:crypto";
import { DISCOVERY_CHECK_HEX } from "@/local-runtime/lan/certificate";

/**
 * Finding the hub on the branch network (docs/hybrid/phase-5/LAN_ARCHITECTURE.md#discovery).
 *
 * A terminal broadcasts a one-line UDP question; hubs answer with their id, HTTPS port and the
 * first 12 hex digits of their certificate fingerprint. Discovery is only a convenience for
 * finding an address: it carries no secret, and nothing is trusted because of it. The terminal
 * then connects over TLS and accepts only the exact certificate it pinned at pairing (or, while
 * pairing, one matching the fingerprint check the manager read out).
 */
const QUESTION = "SERAMET-HUB-DISCOVER/1";

export type DiscoveryAnswer = {
  hubId: string;
  address: string;
  port: number;
  fingerprintCheck: string;
};

export function startDiscoveryResponder(input: {
  port: number;
  bindAddress?: string;
  answer: () => { hubId: string; port: number; fingerprint: string } | null;
  /** Answers per second, to keep a broadcast storm from costing the hub anything. */
  maxAnswersPerSecond?: number;
}) {
  const socket = createSocket({ type: "udp4", reuseAddr: true });
  let windowStart = 0;
  let answered = 0;
  const limit = input.maxAnswersPerSecond ?? 20;
  socket.on("message", (message, remote) => {
    const text = message.toString("utf8", 0, Math.min(message.length, 128));
    const match = /^SERAMET-HUB-DISCOVER\/1 ([A-Za-z0-9_-]{8,64})$/.exec(text);
    if (!match) return;
    const now = Date.now();
    if (now - windowStart >= 1_000) {
      windowStart = now;
      answered = 0;
    }
    if (++answered > limit) return;
    const hub = input.answer();
    if (!hub) return;
    const reply = Buffer.from(
      JSON.stringify({
        v: 1,
        nonce: match[1],
        hubId: hub.hubId,
        port: hub.port,
        fingerprintCheck: hub.fingerprint.slice(0, DISCOVERY_CHECK_HEX),
      }),
    );
    socket.send(reply, remote.port, remote.address);
  });
  return new Promise<{ port: number; close: () => Promise<void> }>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(input.port, input.bindAddress, () => {
      socket.off("error", reject);
      socket.on("error", () => undefined);
      resolve({
        port: socket.address().port,
        close: () => new Promise<void>((done) => socket.close(() => done())),
      });
    });
  });
}

/** Asks the network for hubs and returns the answers heard within `waitMs`. */
export async function discoverHubs(input: {
  port: number;
  waitMs: number;
  /** Where to send the question; the broadcast address by default. */
  targets?: string[];
}): Promise<DiscoveryAnswer[]> {
  const socket: Socket = createSocket({ type: "udp4", reuseAddr: true });
  const nonce = randomBytes(12).toString("base64url");
  const answers = new Map<string, DiscoveryAnswer>();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(0, () => resolve());
  });
  socket.setBroadcast(true);
  socket.on("message", (message, remote) => {
    try {
      const body = JSON.parse(message.toString("utf8", 0, Math.min(message.length, 512))) as Record<
        string,
        unknown
      >;
      if (
        body["v"] !== 1 ||
        body["nonce"] !== nonce ||
        typeof body["hubId"] !== "string" ||
        typeof body["port"] !== "number" ||
        typeof body["fingerprintCheck"] !== "string" ||
        !/^[0-9a-f]{12}$/.test(body["fingerprintCheck"])
      )
        return;
      answers.set(`${remote.address}:${body["port"]}`, {
        hubId: body["hubId"].slice(0, 64),
        address: remote.address,
        port: body["port"],
        fingerprintCheck: body["fingerprintCheck"],
      });
    } catch {
      // Not an answer; ignore.
    }
  });
  const question = Buffer.from(`${QUESTION} ${nonce}`);
  for (const target of input.targets ?? ["255.255.255.255"])
    socket.send(question, input.port, target);
  await new Promise((resolve) => setTimeout(resolve, input.waitMs));
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return [...answers.values()];
}
