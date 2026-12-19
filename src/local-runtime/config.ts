import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * Local runtime configuration (docs/hybrid/phase-3/WINDOWS_SERVICE.md#configuration).
 *
 * Nothing here is restaurant business policy: the restaurant, branch and installation come from
 * the cloud enrollment and bootstrap, never from this file. Values are technical bounds with
 * documented defaults; an installation overrides them in its protected configuration file.
 */
export const LOCAL_RUNTIME_VERSION = "0.3.0";
export const LOCAL_API_VERSION = 1;

const minutes = (fallback: number, max: number) =>
  z.number().int().min(1).max(max).default(fallback);

export const runtimeConfigSchema = z
  .object({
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
  if (parsed.data.cloudBaseUrl) {
    const url = new URL(parsed.data.cloudBaseUrl);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(loopback && parsed.data.environment !== "production"))
      throw new Error("The cloud base URL must use HTTPS");
  }
  return parsed.data;
}

export function loadRuntimeConfig(path: string | undefined): RuntimeConfig {
  if (!path) return parseRuntimeConfig({});
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  return parseRuntimeConfig(JSON.parse(text));
}
