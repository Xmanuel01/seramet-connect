import { createHash, X509Certificate } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { Agent, request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { LOCAL_API_VERSION, type RuntimeConfig } from "@/local-runtime/config";
import { hardenServer } from "@/local-runtime/http-server";
import type { RuntimeLogger } from "@/local-runtime/logger";
import type { SecretStore } from "@/local-runtime/secret-store";
import { discoverHubs } from "@/local-runtime/lan/discovery";
import { PAIRING_CHECK_HEX } from "@/local-runtime/lan/certificate";
import { PAIRING_CODE_PATTERN, TERMINAL_CREDENTIAL_PATTERN } from "@/local-runtime/lan/terminals";

/**
 * A terminal: a till, supervisor PC, kitchen or bar screen, dispatch station or waiter device
 * that has no business database of its own (docs/hybrid/phase-5/LAN_ARCHITECTURE.md#terminals).
 *
 * It serves the same local API address the POS already uses (127.0.0.1:47821) and forwards each
 * call to the branch hub over TLS pinned to the hub's certificate, adding its device credential.
 * The hub is the only place a sale is decided, numbered and stored, so two tills can never give
 * out the same order number or both take the same payment. When the hub cannot be reached the
 * terminal says so (`HUB_UNREACHABLE`) instead of recording anything locally; the POS retries
 * with the same command key and the hub records the command at most once.
 */
export const TERMINAL_PAIRING_SECRET = "terminal-pairing";
const PREFIX = `/local/v${LOCAL_API_VERSION}/`;
const MAX_BODY = 64 * 1024;
const FORWARDED_HEADERS = [
  "authorization",
  "content-type",
  "idempotency-key",
  "x-seramet-branch-id",
  "accept",
  "last-event-id",
];

export type TerminalPairing = {
  credential: string;
  certificatePem: string;
  fingerprint: string;
  hubId: string;
  hubAddress: string;
  terminal: { id: string; name: string; terminalType: string; allowedWorkflows: string[] };
  pairedAt: string;
};

export type HubConnectionState =
  "NOT_PAIRED" | "CONNECTED" | "UNREACHABLE" | "IDENTITY_MISMATCH" | "REVOKED";

export class RelayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

const pemOf = (raw: Buffer) =>
  `-----BEGIN CERTIFICATE-----\n${raw
    .toString("base64")
    .replace(/(.{64})/g, "$1\n")
    .trimEnd()}\n-----END CERTIFICATE-----\n`;

function splitAddress(address: string) {
  const match = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(address);
  if (!match) throw new RelayError(400, "INVALID_HUB_ADDRESS", "Give the hub as host:port");
  return { host: match[1]!, port: Number(match[2]) };
}

/** Reads the certificate a host presents, without trusting it, to compare with a check value. */
export function peekCertificate(address: string, timeoutMs: number) {
  const { host, port } = splitAddress(address);
  return new Promise<{ pem: string; fingerprint: string }>((resolve, reject) => {
    const socket = tlsConnect({ host, port, rejectUnauthorized: false, timeout: timeoutMs });
    socket.once("secureConnect", () => {
      const raw = socket.getPeerCertificate(true)?.raw;
      socket.end();
      if (!raw)
        return reject(new RelayError(502, "HUB_IDENTITY_UNKNOWN", "The hub sent no certificate"));
      resolve({ pem: pemOf(raw), fingerprint: createHash("sha256").update(raw).digest("hex") });
    });
    socket.once("timeout", () => {
      socket.destroy();
      reject(new RelayError(503, "HUB_UNREACHABLE", "The branch hub did not answer", true));
    });
    socket.once("error", () =>
      reject(new RelayError(503, "HUB_UNREACHABLE", "The branch hub did not answer", true)),
    );
  });
}

export class HubConnection {
  state: HubConnectionState = "NOT_PAIRED";
  lastContactAt: string | null = null;
  lastErrorAt: string | null = null;
  lastError: string | null = null;
  consecutiveFailures = 0;
  readonly stats = { forwarded: 0, failed: 0, retried: 0, discoveries: 0 };
  private agent: Agent | null = null;
  private lastDiscoveryAt = 0;

  constructor(
    private readonly secrets: SecretStore,
    private readonly config: RuntimeConfig,
    private readonly logger: RuntimeLogger,
  ) {
    if (this.pairing()) this.state = "UNREACHABLE";
  }

  pairing(): TerminalPairing | null {
    const stored = this.secrets.get(TERMINAL_PAIRING_SECRET);
    if (!stored) return null;
    try {
      const pairing = JSON.parse(stored) as TerminalPairing;
      return TERMINAL_CREDENTIAL_PATTERN.test(pairing.credential) ? pairing : null;
    } catch {
      return null;
    }
  }

  private pinnedAgent(pairing: TerminalPairing) {
    if (this.agent) return this.agent;
    this.agent = new Agent({
      keepAlive: true,
      maxSockets: 16,
      ca: pairing.certificatePem,
      // Trust is the pinned certificate itself, not a name: the hub's address may change.
      checkServerIdentity: (_host, certificate) =>
        createHash("sha256").update(certificate.raw).digest("hex") === pairing.fingerprint
          ? undefined
          : new Error("The hub's certificate is not the one this device was paired with"),
      minVersion: "TLSv1.2",
    });
    return this.agent;
  }

  /** Pairs this device with the hub. The code is sent only to a hub matching the check value. */
  async pair(input: { pairingCode: string; fingerprintCheck: string; hubAddress?: string }) {
    const code = input.pairingCode.trim().toUpperCase();
    const check = input.fingerprintCheck
      .trim()
      .toLowerCase()
      .replace(/[^0-9a-f]/g, "");
    if (!PAIRING_CODE_PATTERN.test(code))
      throw new RelayError(400, "INVALID_PAIRING_CODE", "That pairing code is not valid");
    if (check.length !== PAIRING_CHECK_HEX)
      throw new RelayError(
        400,
        "INVALID_FINGERPRINT_CHECK",
        `Give the ${PAIRING_CHECK_HEX}-character hub check`,
      );
    if (this.pairing())
      throw new RelayError(409, "ALREADY_PAIRED", "This device is already paired with a hub");
    let address = input.hubAddress ?? this.config.terminal.hubAddress;
    if (!address) {
      const found = (
        await discoverHubs({
          port: this.config.terminal.discoveryPort,
          waitMs: this.config.terminal.discoveryWaitMs,
        })
      ).filter((answer) => check.startsWith(answer.fingerprintCheck));
      if (found.length !== 1)
        throw new RelayError(
          404,
          found.length ? "SEVERAL_HUBS_MATCH" : "HUB_NOT_FOUND",
          found.length
            ? "More than one hub matched; give the hub's address"
            : "No branch hub answered; give the hub's address",
        );
      address = found[0]!.address.includes(":")
        ? `[${found[0]!.address}]:${found[0]!.port}`
        : `${found[0]!.address}:${found[0]!.port}`;
    }
    const peeked = await peekCertificate(address, this.config.terminal.requestTimeoutMs);
    if (!peeked.fingerprint.startsWith(check))
      throw new RelayError(
        409,
        "HUB_IDENTITY_MISMATCH",
        "The hub at that address is not the one the code was made on",
      );
    const provisional: TerminalPairing = {
      credential: "",
      certificatePem: peeked.pem,
      fingerprint: peeked.fingerprint,
      hubId: "",
      hubAddress: address,
      terminal: { id: "", name: "", terminalType: "", allowedWorkflows: [] },
      pairedAt: new Date().toISOString(),
    };
    this.resetAgent();
    const response = await this.send(provisional, {
      method: "POST",
      path: `${PREFIX}lan/pair`,
      headers: { "content-type": "application/json" },
      body: Buffer.from(JSON.stringify({ code })),
      authenticate: false,
    });
    const body = await readJson(response);
    this.resetAgent();
    if (response.statusCode !== 200 || body["ok"] !== true)
      throw new RelayError(
        response.statusCode ?? 502,
        String(body["code"] ?? "PAIRING_FAILED"),
        String(body["message"] ?? "The hub refused the pairing"),
      );
    const hub = body["hub"] as { hubId: string; fingerprint: string };
    if (hub.fingerprint !== peeked.fingerprint)
      throw new RelayError(
        409,
        "HUB_IDENTITY_MISMATCH",
        "The hub's identity changed while pairing",
      );
    const terminal = body["terminal"] as TerminalPairing["terminal"];
    const pairing: TerminalPairing = {
      ...provisional,
      credential: String(body["credential"]),
      hubId: hub.hubId,
      terminal: {
        id: terminal.id,
        name: terminal.name,
        terminalType: terminal.terminalType,
        allowedWorkflows: terminal.allowedWorkflows,
      },
    };
    this.secrets.set(TERMINAL_PAIRING_SECRET, JSON.stringify(pairing));
    this.state = "CONNECTED";
    this.lastContactAt = new Date().toISOString();
    this.logger.info("terminal.paired", { hubId: pairing.hubId, terminalId: pairing.terminal.id });
    return { hubId: pairing.hubId, hubAddress: address, terminal: pairing.terminal };
  }

  /** Forgets the pairing on this device (the hub's record is revoked by a manager). */
  unpair() {
    this.secrets.set(TERMINAL_PAIRING_SECRET, "");
    this.resetAgent();
    this.state = "NOT_PAIRED";
  }

  private send(
    pairing: TerminalPairing,
    input: {
      method: string;
      path: string;
      headers: Record<string, string>;
      body?: Buffer;
      authenticate?: boolean;
    },
  ) {
    const { host, port } = splitAddress(pairing.hubAddress);
    return new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = httpsRequest(
        {
          host,
          port,
          method: input.method,
          path: input.path,
          agent: this.pinnedAgent(pairing),
          headers: {
            ...input.headers,
            host: pairing.hubAddress,
            ...(input.authenticate === false ? {} : { "x-seramet-terminal": pairing.credential }),
            ...(input.body ? { "content-length": String(input.body.length) } : {}),
          },
          timeout: this.config.terminal.requestTimeoutMs,
        },
        resolve,
      );
      outgoing.once("timeout", () => outgoing.destroy(new Error("timeout")));
      outgoing.once("error", (error) => {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        // A certificate other than the pinned one fails either the chain check (it was not
        // signed by the pinned certificate) or the fingerprint comparison.
        const mismatch =
          /not the one this device was paired with/.test(error.message) ||
          /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS_CERT/.test(code);
        reject(
          mismatch
            ? new RelayError(
                502,
                "HUB_IDENTITY_MISMATCH",
                "The hub's certificate changed; pair again",
              )
            : new RelayError(503, "HUB_UNREACHABLE", "The branch hub cannot be reached", true),
        );
      });
      outgoing.end(input.body);
    });
  }

  /** Looks for the paired hub at a new address (DHCP change), at most every 30 seconds. */
  private async relocate(pairing: TerminalPairing) {
    if (this.config.terminal.hubAddress) return false;
    if (Date.now() - this.lastDiscoveryAt < 30_000) return false;
    this.lastDiscoveryAt = Date.now();
    this.stats.discoveries++;
    const answers = await discoverHubs({
      port: this.config.terminal.discoveryPort,
      waitMs: this.config.terminal.discoveryWaitMs,
    });
    const match = answers.find(
      (answer) =>
        answer.hubId === pairing.hubId && pairing.fingerprint.startsWith(answer.fingerprintCheck),
    );
    if (!match) return false;
    const address = match.address.includes(":")
      ? `[${match.address}]:${match.port}`
      : `${match.address}:${match.port}`;
    if (address === pairing.hubAddress) return false;
    // The address is only a hint: the next request still has to present the pinned certificate.
    this.secrets.set(TERMINAL_PAIRING_SECRET, JSON.stringify({ ...pairing, hubAddress: address }));
    this.resetAgent();
    this.logger.info("terminal.hub_moved", { hubAddress: address });
    return true;
  }

  /** Sends a request to the hub, retrying once (after a fresh look for the hub) when allowed. */
  async forward(input: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body?: Buffer;
    retrySafe: boolean;
  }) {
    const pairing = this.pairing();
    if (!pairing)
      throw new RelayError(
        409,
        "TERMINAL_NOT_PAIRED",
        "Pair this device with the branch hub first",
      );
    try {
      const response = await this.send(pairing, input);
      this.markContact(response);
      this.stats.forwarded++;
      return response;
    } catch (error) {
      if (!(error instanceof RelayError) || error.code !== "HUB_UNREACHABLE") {
        this.markFailure(error as Error);
        throw error;
      }
      // Look for the hub at a new address either way, so the next attempt can reach it.
      await this.relocate(pairing).catch(() => false);
      if (!input.retrySafe) {
        this.markFailure(error);
        // The hub may have acted on it before the connection failed (a receipt already printed),
        // so the POS must not be told to send it again.
        throw new RelayError(error.status, error.code, error.message, false);
      }
      this.stats.retried++;
      try {
        const response = await this.send(this.pairing()!, input);
        this.markContact(response);
        this.stats.forwarded++;
        return response;
      } catch (again) {
        this.markFailure(again as Error);
        throw again;
      }
    }
  }

  private markContact(response: IncomingMessage) {
    this.consecutiveFailures = 0;
    this.lastContactAt = new Date().toISOString();
    this.state =
      response.statusCode === 403 && response.headers["x-seramet-terminal-state"] === "REVOKED"
        ? "REVOKED"
        : "CONNECTED";
  }

  private markFailure(error: Error) {
    this.stats.failed++;
    this.consecutiveFailures++;
    this.lastErrorAt = new Date().toISOString();
    this.lastError = error instanceof RelayError ? error.code : "HUB_ERROR";
    this.state =
      error instanceof RelayError && error.code === "HUB_IDENTITY_MISMATCH"
        ? "IDENTITY_MISMATCH"
        : "UNREACHABLE";
  }

  status() {
    const pairing = this.pairing();
    return {
      state: pairing ? this.state : "NOT_PAIRED",
      hubId: pairing?.hubId ?? null,
      hubAddress: pairing?.hubAddress ?? null,
      terminal: pairing?.terminal ?? null,
      lastContactAt: this.lastContactAt,
      lastErrorAt: this.lastErrorAt,
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
      statistics: { ...this.stats },
    };
  }

  close() {
    this.resetAgent();
  }

  private resetAgent() {
    this.agent?.destroy();
    this.agent = null;
  }
}

async function readJson(response: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += (chunk as Buffer).length;
    if (size > 1024 * 1024)
      throw new RelayError(502, "HUB_RESPONSE_TOO_LARGE", "Hub reply too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function send(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string>,
) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  response.end(text);
}

async function readBody(request: IncomingMessage) {
  if (request.method !== "POST") return undefined;
  const type = String(request.headers["content-type"] ?? "");
  if (!type.toLowerCase().startsWith("application/json"))
    throw new RelayError(415, "JSON_REQUIRED", "Send JSON");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new RelayError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function pickHeaders(headers: IncomingHttpHeaders) {
  const picked: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const value = headers[name];
    if (typeof value === "string") picked[name] = value;
  }
  return picked;
}

export type TerminalRelay = {
  server: Server;
  port: number;
  connection: HubConnection;
  close: () => Promise<void>;
};

/** Starts a terminal's loopback API. Same address, origin and host rules as the hub's own. */
export async function startTerminalRelay(input: {
  config: RuntimeConfig;
  secrets: SecretStore;
  logger: RuntimeLogger;
  /** Heartbeat timer off (tests). */
  background?: boolean;
}): Promise<TerminalRelay> {
  const { config } = input;
  const connection = new HubConnection(input.secrets, config, input.logger);
  const allowed = new Set(config.allowedOrigins.map((origin) => origin.replace(/\/$/, "")));
  const streams = new Set<IncomingMessage>();
  let port = config.port;
  const server = createServer(async (request, response) => {
    const origin =
      typeof request.headers.origin === "string" ? request.headers.origin.replace(/\/$/, "") : null;
    const own = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `http://[::1]:${port}`,
    ]);
    const originAllowed = origin === null || allowed.has(origin) || own.has(origin);
    const cors: Record<string, string> =
      origin && originAllowed
        ? { "access-control-allow-origin": origin, vary: "Origin" }
        : { vary: "Origin" };
    try {
      const host = String(request.headers.host ?? "");
      if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host))
        throw new RelayError(421, "HOST_NOT_ALLOWED", "Use the local address of this device");
      if (!originAllowed)
        throw new RelayError(
          403,
          "ORIGIN_NOT_ALLOWED",
          "This page may not use the device's local service",
        );
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          ...cors,
          "access-control-allow-methods": "GET, POST",
          "access-control-allow-headers":
            "authorization, content-type, idempotency-key, x-seramet-branch-id",
          "access-control-allow-private-network": "true",
          "access-control-max-age": "600",
        });
        response.end();
        return;
      }
      const url = new URL(request.url ?? "/", `http://${host}`);
      if (!url.pathname.startsWith(PREFIX)) throw new RelayError(404, "NOT_FOUND", "Not found");
      if (request.method === "POST" && origin === null && request.headers["sec-fetch-site"])
        throw new RelayError(403, "ORIGIN_REQUIRED", "Browser writes must send their origin");
      const route = `${request.method} ${url.pathname.slice(PREFIX.length)}`;
      if (route === "GET terminal/status")
        return send(response, 200, { ok: true, role: "terminal", ...connection.status() }, cors);
      if (route === "POST terminal/pair") {
        const body = await readBody(request);
        const parsed = JSON.parse(body?.toString("utf8") || "{}") as Record<string, unknown>;
        const result = await connection.pair({
          pairingCode: String(parsed["pairingCode"] ?? ""),
          fingerprintCheck: String(parsed["fingerprintCheck"] ?? ""),
          ...(typeof parsed["hubAddress"] === "string" ? { hubAddress: parsed["hubAddress"] } : {}),
        });
        return send(response, 200, { ok: true, ...result }, cors);
      }
      if (route.startsWith("POST installation/") || route.startsWith("POST lan/pair"))
        throw new RelayError(
          409,
          "TERMINAL_ROLE",
          "This device is a terminal; set up the hub instead",
        );
      const body = await readBody(request);
      const headers = pickHeaders(request.headers);
      // Only a transaction command carrying its key may be sent twice: the hub records it once.
      const retrySafe =
        request.method === "GET" ||
        (route === "POST transactions/mutate" &&
          Boolean(headers["idempotency-key"] || body?.includes('"idempotencyKey"')));
      const upstream = await connection.forward({
        method: request.method ?? "GET",
        path: url.pathname + url.search,
        headers,
        ...(body ? { body } : {}),
        retrySafe,
      });
      const passHeaders: Record<string, string> = { ...cors, "x-content-type-options": "nosniff" };
      for (const name of ["content-type", "cache-control", "content-length"]) {
        const value = upstream.headers[name];
        if (typeof value === "string") passHeaders[name] = value;
      }
      if (route === "GET events") {
        streams.add(upstream);
        response.writeHead(upstream.statusCode ?? 502, {
          ...passHeaders,
          connection: "keep-alive",
        });
        upstream.pipe(response);
        const end = () => {
          streams.delete(upstream);
          upstream.destroy();
          response.end();
        };
        request.on("close", end);
        upstream.on("close", end);
        return;
      }
      response.writeHead(upstream.statusCode ?? 502, passHeaders);
      upstream.pipe(response);
    } catch (error) {
      const relay =
        error instanceof RelayError
          ? error
          : error instanceof SyntaxError
            ? new RelayError(400, "INVALID_JSON", "Request body must be JSON")
            : new RelayError(500, "INTERNAL_ERROR", "This device could not complete the request");
      if (relay.status >= 500 && relay.code === "INTERNAL_ERROR")
        input.logger.error("terminal.failed", { message: (error as Error).message });
      send(
        response,
        relay.status,
        {
          ok: false,
          code: relay.code,
          message: relay.message,
          ...(relay.retryable ? { retryable: true } : {}),
        },
        cors,
      );
    }
  });
  hardenServer(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => resolve());
  });
  const address = server.address();
  port = typeof address === "object" && address ? address.port : config.port;
  let heartbeat: NodeJS.Timeout | undefined;
  if (input.background !== false) {
    // A light check of the hub over the branch network only, so the status shown is current.
    heartbeat = setInterval(() => {
      if (!connection.pairing()) return;
      void connection
        .forward({ method: "GET", path: `${PREFIX}health`, headers: {}, retrySafe: true })
        .then((response) => response.resume())
        .catch(() => undefined);
    }, config.terminal.heartbeatSeconds * 1_000);
    heartbeat.unref();
  }
  input.logger.info("terminal.started", { port, paired: Boolean(connection.pairing()) });
  return {
    server,
    port,
    connection,
    close: () =>
      new Promise<void>((resolve) => {
        if (heartbeat) clearInterval(heartbeat);
        for (const stream of streams) stream.destroy();
        streams.clear();
        connection.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** The certificate's fingerprint, for display ("aa bb cc ..."). */
export function fingerprintOfPem(pem: string) {
  return createHash("sha256").update(new X509Certificate(pem).raw).digest("hex");
}
