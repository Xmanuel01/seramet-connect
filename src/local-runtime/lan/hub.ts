import { createServer as createHttpsServer, type Server } from "node:https";
import { hostname, networkInterfaces } from "node:os";
import { randomUUID } from "node:crypto";
import type { RuntimeConfig } from "@/local-runtime/config";
import type { LocalApi } from "@/local-runtime/http-server";
import { hardenServer } from "@/local-runtime/http-server";
import type { RuntimeLogger } from "@/local-runtime/logger";
import type { SecretStore } from "@/local-runtime/secret-store";
import {
  createHubIdentity,
  identityMatches,
  type HubIdentity,
} from "@/local-runtime/lan/certificate";
import { startDiscoveryResponder } from "@/local-runtime/lan/discovery";

export const HUB_IDENTITY_SECRET = "hub-tls-identity";
export const HUB_ID_SECRET = "hub-id";

/** IPv4 and IPv6 addresses of this PC's network interfaces, loopback and link-local excluded. */
export function lanAddresses() {
  const addresses: string[] = [];
  for (const entries of Object.values(networkInterfaces()))
    for (const entry of entries ?? [])
      if (!entry.internal && !entry.address.startsWith("fe80")) addresses.push(entry.address);
  return addresses;
}

/**
 * The hub's certificate, made once and kept in the secret store. It is replaced only when it is
 * missing, damaged or expired; devices pinned to the old one must then be paired again (the hub
 * logs this), which is why the certificate is long-lived and never rotated silently.
 */
export function loadOrCreateHubIdentity(input: {
  secrets: SecretStore;
  config: RuntimeConfig;
  logger: RuntimeLogger;
  now?: Date;
}): HubIdentity & { created: boolean } {
  const now = input.now ?? new Date();
  const stored = input.secrets.get(HUB_IDENTITY_SECRET);
  if (stored) {
    try {
      const identity = JSON.parse(stored) as HubIdentity;
      if (identityMatches(identity) && Date.parse(identity.notAfter) > now.getTime())
        return { ...identity, created: false };
      input.logger.warn("lan.identity.replaced", {
        reason: Date.parse(identity.notAfter) <= now.getTime() ? "expired" : "mismatch",
      });
    } catch {
      input.logger.warn("lan.identity.replaced", { reason: "unreadable" });
    }
  }
  const host =
    hostname()
      .replace(/[^A-Za-z0-9.-]/g, "")
      .slice(0, 63) || "seramet-hub";
  const names = [...new Set([host, "localhost", ...(input.config.lan.advertisedAddresses ?? [])])];
  const identity = createHubIdentity({
    commonName: `Seramet branch hub ${host}`,
    dnsNames: names.filter((name) => !/^[0-9.:]+$/.test(name)),
    ipAddresses: [
      ...new Set([
        ...lanAddresses(),
        "127.0.0.1",
        ...names.filter((name) => /^[0-9.:]+$/.test(name)),
      ]),
    ],
    validDays: input.config.lan.certificateValidDays,
    now,
  });
  input.secrets.set(HUB_IDENTITY_SECRET, JSON.stringify(identity));
  input.logger.info("lan.identity.created", { fingerprint: identity.fingerprint });
  return { ...identity, created: true };
}

export function hubId(secrets: SecretStore) {
  const existing = secrets.get(HUB_ID_SECRET);
  if (existing) return existing;
  const id = randomUUID();
  secrets.set(HUB_ID_SECRET, id);
  return id;
}

export type HubLanServer = {
  server: Server;
  port: number;
  discoveryPort: number | null;
  close: () => Promise<void>;
};

/** The hub's HTTPS listener for branch devices, plus the discovery responder. */
export async function startHubLanServer(input: {
  api: LocalApi;
  config: RuntimeConfig;
  identity: HubIdentity;
  hubId: string;
  logger: RuntimeLogger;
}): Promise<HubLanServer> {
  const server = createHttpsServer(
    {
      key: input.identity.privateKeyPem,
      cert: input.identity.certificatePem,
      minVersion: "TLSv1.2",
    },
    (request, response) => input.api.handle(request, response, { kind: "lan" }),
  );
  hardenServer(server);
  // A device that opens connections and sends nothing must not hold sockets for long.
  server.setTimeout(120_000);
  server.on("tlsClientError", (error) =>
    input.logger.warn("lan.tls.rejected", { message: error.message.slice(0, 120) }),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(input.config.lan.port, input.config.lan.bindAddress, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : input.config.lan.port;
  let discovery: { port: number; close: () => Promise<void> } | null = null;
  if (input.config.lan.discovery.enabled)
    discovery = await startDiscoveryResponder({
      port: input.config.lan.discovery.port,
      answer: () => ({ hubId: input.hubId, port, fingerprint: input.identity.fingerprint }),
    });
  input.logger.info("lan.started", { port, discoveryPort: discovery?.port ?? null });
  return {
    server,
    port,
    discoveryPort: discovery?.port ?? null,
    close: async () => {
      await discovery?.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
