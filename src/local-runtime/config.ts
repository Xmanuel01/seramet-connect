import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { z } from "zod";

/**
 * Local runtime configuration (docs/hybrid/phase-3/WINDOWS_SERVICE.md#configuration).
 *
 * Nothing here is restaurant business policy: the restaurant, branch and installation come from
 * the cloud enrollment and bootstrap, never from this file. Values are technical bounds with
 * documented defaults; an installation overrides them in its protected configuration file.
 */
export const LOCAL_RUNTIME_VERSION = "0.5.0";
export const LOCAL_API_VERSION = 1;

const minutes = (fallback: number, max: number) =>
  z.number().int().min(1).max(max).default(fallback);

const lanDefaults = {
  enabled: false,
  bindAddress: "0.0.0.0",
  port: 47_823,
  discovery: { enabled: true, port: 47_824 },
  certificateValidDays: 825,
  pairingMinutes: 10,
  maximumPairingFailures: 5,
  lockoutMinutes: 15,
};

const terminalDefaults = {
  discoveryPort: 47_824,
  discoveryWaitMs: 1_500,
  requestTimeoutMs: 15_000,
  heartbeatSeconds: 60,
};

export const runtimeConfigSchema = z
  .object({
    /**
     * Phase 5 (docs/hybrid/phase-5/LAN_ARCHITECTURE.md). `hub`: this PC keeps the branch's one
     * local database (every Phase 3/4 installation is a hub). `terminal`: no business database;
     * this PC's POS screens reach the branch hub over the local network through the same local
     * API address.
     */
    role: z.enum(["hub", "terminal"]).default("hub"),
    /** Loopback only unless a later phase adds authenticated LAN access. */
    host: z.enum(["127.0.0.1", "::1"]).default("127.0.0.1"),
    /** 0 lets the operating system choose (tests); installations pin a port in their file. */
    port: z.number().int().min(0).max(65_535).default(47_821),
    /** Browser origins allowed to call the local API (the hosted POS and its staging host). */
    allowedOrigins: z.array(z.string().url()).max(10).default(["https://pos.seramet.co.ke"]),
    /** Cloud base URL for synchronisation, e.g. https://pos.seramet.co.ke. */
    cloudBaseUrl: z.string().url().optional(),
    /** Installation environment; local transaction authority can never be granted in production. */
    environment: z
      .enum(["development", "test", "certification", "production"])
      .default("production"),
    dataDirectory: z.string().min(1).optional(),
    migrationsDirectory: z.string().min(1).optional(),
    staticDirectory: z.string().min(1).optional(),
    auth: z
      .object({
        /** Signed-in session lifetime and idle limit (cashier sessions). */
        sessionHours: z.number().int().min(1).max(24).default(12),
        idleMinutes: minutes(30, 24 * 60),
        /** How long a cached staff permission may be used without a successful cloud refresh. */
        offlineAuthorisationHours: z
          .number()
          .int()
          .min(1)
          .max(24 * 7)
          .default(72),
        /** PIN attempts per person before a local lock, and its length. */
        maximumFailures: z.number().int().min(3).max(20).default(5),
        lockoutMinutes: minutes(15, 24 * 60),
      })
      .strict()
      .default({
        sessionHours: 12,
        idleMinutes: 30,
        offlineAuthorisationHours: 72,
        maximumFailures: 5,
        lockoutMinutes: 15,
      }),
    sync: z
      .object({
        enabled: z.boolean().default(true),
        /** Never poll faster than this, whatever the server suggests. */
        minimumPollMs: z.number().int().min(1_000).max(60_000).default(5_000),
        maximumPollMs: z.number().int().min(10_000).max(3_600_000).default(300_000),
        requestTimeoutMs: z.number().int().min(1_000).max(60_000).default(15_000),
        pageSize: z.number().int().min(1).max(500).default(200),
        /** Phase 4: wait this long after a commit before uploading, to batch a busy moment. */
        uploadDebounceMs: z.number().int().min(0).max(60_000).default(1_000),
        /** Phase 4: commands per upload request (the cloud accepts at most 50). */
        uploadBatchSize: z.number().int().min(1).max(50).default(50),
      })
      .strict()
      .default({
        enabled: true,
        minimumPollMs: 5_000,
        maximumPollMs: 300_000,
        requestTimeoutMs: 15_000,
        pageSize: 200,
        uploadDebounceMs: 1_000,
        uploadBatchSize: 50,
      }),
    backup: z
      .object({
        intervalMinutes: minutes(60, 24 * 60),
        retain: z.number().int().min(1).max(500).default(48),
        /** Optional second location (another disk or a synchronised folder) for disaster recovery. */
        mirrorDirectory: z.string().min(1).optional(),
        encrypt: z.boolean().default(true),
      })
      .strict()
      .default({ intervalMinutes: 60, retain: 48, encrypt: true }),
    printing: z
      .object({
        enabled: z.boolean().default(true),
        maxAttempts: z.number().int().min(1).max(20).default(5),
      })
      .strict()
      .default({ enabled: true, maxAttempts: 5 }),
    logging: z
      .object({
        maxFileBytes: z
          .number()
          .int()
          .min(64 * 1024)
          .max(64 * 1024 * 1024)
          .default(5 * 1024 * 1024),
        retainFiles: z.number().int().min(1).max(50).default(5),
      })
      .strict()
      .default({ maxFileBytes: 5 * 1024 * 1024, retainFiles: 5 }),
    /** Phase 5: the hub's branch-network listener. Off until a branch turns it on. */
    lan: z
      .object({
        enabled: z.boolean().default(lanDefaults.enabled),
        /** 0.0.0.0 listens on every interface; set the branch network's own address to narrow it. */
        bindAddress: z
          .string()
          .refine((value) => isIP(value) !== 0, "Give an IP address")
          .default(lanDefaults.bindAddress),
        port: z.number().int().min(0).max(65_535).default(lanDefaults.port),
        /** Extra names or addresses written into the hub certificate (otherwise detected). */
        advertisedAddresses: z.array(z.string().min(1).max(253)).max(10).optional(),
        discovery: z
          .object({
            enabled: z.boolean().default(true),
            port: z.number().int().min(0).max(65_535).default(47_824),
          })
          .strict()
          .default(lanDefaults.discovery),
        certificateValidDays: z.number().int().min(30).max(825).default(825),
        pairingMinutes: z.number().int().min(1).max(60).default(10),
        maximumPairingFailures: z.number().int().min(3).max(20).default(5),
        lockoutMinutes: minutes(15, 24 * 60),
      })
      .strict()
      .default(lanDefaults),
    /** Phase 5: settings for a terminal (role `terminal`). */
    terminal: z
      .object({
        /** host:port of the hub; when unset the terminal finds it by discovery. */
        hubAddress: z
          .string()
          .regex(/^[A-Za-z0-9.-]{1,253}:\d{1,5}$|^\[[0-9a-fA-F:]+\]:\d{1,5}$/)
          .optional(),
        discoveryPort: z.number().int().min(1).max(65_535).default(47_824),
        discoveryWaitMs: z.number().int().min(200).max(10_000).default(1_500),
        requestTimeoutMs: z.number().int().min(1_000).max(60_000).default(15_000),
        /** How often an idle terminal checks the hub (network-only; never the cloud). */
        heartbeatSeconds: z.number().int().min(10).max(600).default(60),
      })
      .strict()
      .default(terminalDefaults),
    /** Phase 5: verifying signed updates (docs/hybrid/phase-5/UPDATES.md). */
    updates: z
      .object({
        /** Ed25519 public keys (SPKI PEM) allowed to sign update manifests. Empty: updates off. */
        trustedKeys: z.array(z.string().min(100).max(1_000)).max(4).default([]),
        channel: z.enum(["stable", "pilot"]).default("stable"),
        /** HTTPS address of the signed update manifest. Unset: no update checks at all. */
        manifestUrl: z.string().url().optional(),
        /**
         * Authenticode signer the downloaded installer must carry (certificate subject, e.g.
         * "CN=Seramet Ltd, O=Seramet Ltd, C=KE"). Unset: updates are downloaded and verified
         * but never started automatically.
         */
        publisher: z.string().min(3).max(300).optional(),
        /** Hours between update checks (one small HTTPS request). */
        checkHours: z
          .number()
          .int()
          .min(1)
          .max(24 * 7)
          .default(24),
      })
      .strict()
      .default({ trustedKeys: [], channel: "stable", checkHours: 24 }),
    /** Database bounds (technical). */
    database: z
      .object({
        busyTimeoutMs: z.number().int().min(100).max(60_000).default(5_000),
        statementCacheSize: z.number().int().min(16).max(2_000).default(256),
        /** Minimum free disk space before new transactions are refused. */
        minimumFreeBytes: z
          .number()
          .int()
          .min(0)
          .default(256 * 1024 * 1024),
      })
      .strict()
      .default({
        busyTimeoutMs: 5_000,
        statementCacheSize: 256,
        minimumFreeBytes: 256 * 1024 * 1024,
      }),
  })
  .strict();

export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

/** Hosts of the live cloud. Only a production installation may sync with them. */
export const PRODUCTION_CLOUD_HOSTS = ["pos.seramet.co.ke"];

/** Refuses the live cloud to any installation that is not production (config, enrolment, sync). */
export function assertCloudAllowed(environment: string, cloudBaseUrl: string) {
  const host = new URL(cloudBaseUrl).hostname.toLowerCase();
  if (environment !== "production" && PRODUCTION_CLOUD_HOSTS.includes(host))
    throw new Error(
      `A ${environment} installation cannot sync with the production cloud; set "environment": "production"`,
    );
}

export function parseRuntimeConfig(value: unknown): RuntimeConfig {
  const parsed = runtimeConfigSchema.safeParse(value ?? {});
  if (!parsed.success)
    throw new Error(
      `Invalid local runtime configuration: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  for (const origin of parsed.data.allowedOrigins) {
    const url = new URL(origin);
    if (url.pathname !== "/" || url.search || url.hash || url.username)
      throw new Error("Allowed origins are scheme, host and port only");
  }
  if (
    parsed.data.updates.manifestUrl &&
    new URL(parsed.data.updates.manifestUrl).protocol !== "https:"
  )
    throw new Error("The update manifest must be fetched over HTTPS");
  if (parsed.data.role === "terminal" && parsed.data.lan.enabled)
    throw new Error("A terminal does not run the branch network listener; only the hub does");
  if (parsed.data.cloudBaseUrl) {
    const url = new URL(parsed.data.cloudBaseUrl);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(loopback && parsed.data.environment !== "production"))
      throw new Error("The cloud base URL must use HTTPS");
    // A non-production installation may grant itself local authority without a cloud lease
    // (authority.ts), so it must never sync against the live cloud: the cloud would keep taking
    // sales for the same branch and the two would diverge.
    assertCloudAllowed(parsed.data.environment, parsed.data.cloudBaseUrl);
  }
  return parsed.data;
}

export function loadRuntimeConfig(path: string | undefined): RuntimeConfig {
  if (!path) return parseRuntimeConfig({});
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  return parseRuntimeConfig(JSON.parse(text));
}
