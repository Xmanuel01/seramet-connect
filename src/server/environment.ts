import type { D1Database } from "@/server/database/d1";
import type { HyperdriveBinding } from "@/server/database/postgres-database";
import type { ExternalIdentityVerifier } from "@/server/identity/supabase-identity";
import type { RealtimeHubNamespace } from "@/server/realtime-hub";

export type DeploymentEnvironment = "development" | "test" | "staging" | "production";

export type DurableQueueMessage<T = unknown> = {
  id: string;
  timestamp: Date;
  body: T;
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};

export type DurableQueueBatch<T = unknown> = {
  queue: string;
  messages: DurableQueueMessage<T>[];
};

export type DurableQueue<T = unknown> = {
  send(message: T, options?: { contentType?: "json"; delaySeconds?: number }): Promise<void>;
  sendBatch?(
    messages: Array<{ body: T; contentType?: "json"; delaySeconds?: number }>,
  ): Promise<void>;
};

export type ObjectStoreBinding = {
  head(key: string): Promise<unknown | null>;
  get(key: string): Promise<{
    body?: ReadableStream<Uint8Array>;
    arrayBuffer?: () => Promise<ArrayBuffer>;
    version?: string;
    etag?: string;
    httpMetadata?: { contentType?: string };
    customMetadata?: Record<string, string>;
  } | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream | string,
    options?: {
      httpMetadata?: { contentType?: string; cacheControl?: string };
      customMetadata?: Record<string, string>;
    },
  ): Promise<{ version?: string; etag?: string } | unknown>;
  delete(key: string | string[]): Promise<void>;
};

export type MalwareScannerBinding = {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
};

export type FileScanQueueMessage = {
  kind: "file-scan";
  tenantId: string;
  jobId: string;
  correlationId: string;
};

export type ProductionRuntimeEnv = {
  SERAMET_ENVIRONMENT?: string;
  /** How long one worker run keeps saving import batches (ms); "0" saves one batch per run. */
  SERAMET_IMPORT_RUN_BUDGET_MS?: string;
  NODE_ENV?: string;
  SERAMET_DB?: D1Database;
  SERAMET_HYPERDRIVE?: HyperdriveBinding;
  SERAMET_WORK_QUEUE?: DurableQueue;
  SERAMET_SCAN_QUEUE?: DurableQueue<FileScanQueueMessage>;
  SERAMET_OBJECTS?: ObjectStoreBinding;
  PEXELS_API_KEY?: string;
  OPENVERSE_ACCESS_TOKEN?: string;
  SERAMET_OPENVERSE_MINUTE_LIMIT?: string;
  SERAMET_OPENVERSE_DAILY_LIMIT?: string;
  SERAMET_MENU_IMAGES_ENABLED?: string;
  SERAMET_PEXELS_HOURLY_LIMIT?: string;
  SERAMET_PEXELS_MONTHLY_LIMIT?: string;
  SERAMET_MENU_IMAGE_BUSINESS_DAILY_LIMIT?: string;
  SERAMET_MENU_IMAGE_BULK_LIMIT?: string;
  SERAMET_MENU_IMAGE_STORAGE_MB?: string;
  SERAMET_MENU_IMAGE_DICTIONARY?: string;
  SERAMET_WIKIMEDIA_CONTACT?: string;
  // Durable Object namespace: one hibernating WebSocket hub per restaurant for live updates.
  SERAMET_REALTIME_HUB?: RealtimeHubNamespace;
  SERAMET_CLOSING_EMAIL_API_KEY?: string;
  SERAMET_CLOSING_EMAIL_FROM?: string;
  // Protected server secret: tenant-id -> { apiKey, from }. Never exposed to clients.
  SERAMET_TRANSACTIONAL_EMAIL_CONFIG?: string;
  // Protected server secret: tenant-id -> { apiKey, from, unsubscribeSecret }.
  SERAMET_CAMPAIGN_EMAIL_CONFIG?: string;
  // Plain variable: departmental sender identities verified in Brevo, e.g. "REPORTS,BILLING".
  SERAMET_EMAIL_ACTIVE_SENDERS?: string;
  // Plain variable: identities with a working Cloudflare forwarding rule, used as reply-to.
  SERAMET_EMAIL_REPLY_ROUTES?: string;
  // Protected server secret: bearer token Brevo sends with delivery webhooks.
  SERAMET_BREVO_WEBHOOK_TOKEN?: string;
  // Plain variable: Seramet platform administrators as "tenantId:userId", comma separated.
  // Platform-wide email records need both this and the platform.email.view permission.
  SERAMET_PLATFORM_ADMINS?: string;
  /** Hybrid sync event retention and credential lifetime overrides (docs/hybrid/phase-2). */
  HYBRID_SYNC_MIN_RETENTION_HOURS?: string;
  HYBRID_SYNC_MAX_RETENTION_DAYS?: string;
  HYBRID_SYNC_CREDENTIAL_DAYS?: string;
  /**
   * Hybrid Phase 4 platform switch: "true" lets the cloud accept installations' offline commands
   * for restaurants whose rollout also requests it (docs/hybrid/phase-4). Unset: off.
   */
  HYBRID_INGEST_ENABLED?: string;
  /**
   * Branches the owner approved for offline sales: "tenantId:branchId", comma separated
   * (docs/hybrid/phase-6/OFFLINE_SALES_TRIAL.md). Unset: none.
   */
  HYBRID_OFFLINE_SALES_BRANCHES?: string;
  /** Hybrid Phase 6: hubs below this runtime version raise SOFTWARE_OUTDATED (monitoring). */
  HYBRID_MINIMUM_RUNTIME_VERSION?: string;
  /** Hybrid Phase 6: balanced reconciled days required before monitored activation (1-90). */
  HYBRID_GATE_RECONCILIATION_DAYS?: string;
  /** Freshness thresholds for branch sync status (seconds; pending commands alert). */
  HYBRID_SYNC_STALE_SECONDS?: string;
  HYBRID_SYNC_OFFLINE_SECONDS?: string;
  HYBRID_SYNC_PENDING_ALERT?: string;
  SERAMET_MALWARE_SCANNER?: MalwareScannerBinding;
  SERAMET_SCANNER_EVIDENCE_SECRET?: string;
  SERAMET_DATABASE_PROVIDER?: string;
  SERAMET_IDENTITY_PROVIDER?: string;
  SERAMET_SUPABASE_URL?: string;
  SERAMET_SUPABASE_PUBLISHABLE_KEY?: string;
  SERAMET_SUPABASE_INVITATION_SECRET?: string;
  SERAMET_IDENTITY_VERIFIER?: ExternalIdentityVerifier;
  SERAMET_PUBLIC_ORIGIN?: string;
  SERAMET_ALLOWED_ORIGINS?: string;
  SERAMET_JWT_SECRET?: string;
  SERAMET_JWT_ISSUER?: string;
  SERAMET_JWT_AUDIENCE?: string;
  SERAMET_CALLBACK_BASE_URL?: string;
  SERAMET_ENABLE_DEV_AUTH?: string;
  SERAMET_ENABLE_LOCAL_DATABASE?: string;
  SERAMET_E2E_IMPORTS?: string;
  SERAMET_REQUIRE_BEARER?: string;
  SERAMET_SECRET_STORE?: string;
  SERAMET_MANAGED_SECRET_STORE?: unknown;
  // Protected server secret: base64 32-byte key for restaurant-entered provider credentials.
  SERAMET_CREDENTIAL_ENCRYPTION_KEY?: string;
  SERAMET_AI_GATEWAY?: unknown;
  SERAMET_ALLOW_TEST_PROVIDERS?: string;
  SERAMET_BUILD_ID?: string;
  SERAMET_APP_VERSION?: string;
  // Cloudflare version_metadata binding: the uploaded Worker version that is serving.
  SERAMET_VERSION_METADATA?: unknown;
};

export type RuntimeConfiguration = {
  environment: DeploymentEnvironment;
  productionLike: boolean;
  authoritativeDatabase: boolean;
  databaseProvider: "none" | "d1" | "sqlite" | "postgres";
  durableQueue: boolean;
  objectStorage: boolean;
  bearerRequired: boolean;
  devAuthEnabled: boolean;
  callbackBaseUrl?: string;
  jwtSecret?: string;
  jwtIssuer?: string;
  jwtAudience?: string;
  appVersion: string;
  buildId: string;
};

const allowedEnvironments = new Set<DeploymentEnvironment>([
  "development",
  "test",
  "staging",
  "production",
]);

export function resolveRuntimeConfiguration(env: ProductionRuntimeEnv): RuntimeConfiguration {
  const inferred = env.SERAMET_DB ? "production" : "development";
  const value = String(env.SERAMET_ENVIRONMENT ?? env.NODE_ENV ?? inferred).toLowerCase();
  if (!allowedEnvironments.has(value as DeploymentEnvironment)) {
    throw new Error(`Unsupported SERAMET_ENVIRONMENT ${value}`);
  }
  const environment = value as DeploymentEnvironment;
  const productionLike = environment === "production" || environment === "staging";
  const configuredDatabaseProvider = String(
    env.SERAMET_DATABASE_PROVIDER ??
      (env.SERAMET_HYPERDRIVE
        ? "postgres"
        : (env.SERAMET_DB?.provider ?? (env.SERAMET_DB ? "d1" : "none"))),
  ).toLowerCase();
  if (!["none", "d1", "sqlite", "postgres"].includes(configuredDatabaseProvider)) {
    throw new Error(`Unsupported SERAMET_DATABASE_PROVIDER ${configuredDatabaseProvider}`);
  }
  return {
    environment,
    productionLike,
    authoritativeDatabase: Boolean(env.SERAMET_DB),
    databaseProvider: configuredDatabaseProvider as RuntimeConfiguration["databaseProvider"],
    durableQueue: Boolean(env.SERAMET_WORK_QUEUE),
    objectStorage: Boolean(env.SERAMET_OBJECTS),
    bearerRequired: productionLike || env.SERAMET_REQUIRE_BEARER === "true",
    devAuthEnabled: environment === "development" && env.SERAMET_ENABLE_DEV_AUTH === "true",
    ...(env.SERAMET_CALLBACK_BASE_URL
      ? { callbackBaseUrl: env.SERAMET_CALLBACK_BASE_URL.replace(/\/$/, "") }
      : {}),
    ...(env.SERAMET_JWT_SECRET ? { jwtSecret: env.SERAMET_JWT_SECRET } : {}),
    ...(env.SERAMET_JWT_ISSUER ? { jwtIssuer: env.SERAMET_JWT_ISSUER } : {}),
    ...(env.SERAMET_JWT_AUDIENCE ? { jwtAudience: env.SERAMET_JWT_AUDIENCE } : {}),
    appVersion: env.SERAMET_APP_VERSION ?? "0.5.0",
    buildId: env.SERAMET_BUILD_ID ?? "development",
  };
}

export type ReadinessIssue = {
  code: string;
  message: string;
};

export function validateRuntimeConfiguration(
  env: ProductionRuntimeEnv,
  options: { allowMissingQueue?: boolean } = {},
): ReadinessIssue[] {
  const config = resolveRuntimeConfiguration(env);
  const issues: ReadinessIssue[] = [];
  if (!config.productionLike) return issues;
  if (!env.SERAMET_DB) {
    issues.push({
      code: "DATABASE_REQUIRED",
      message: "Authoritative database binding is required",
    });
  }
  if (config.databaseProvider !== "postgres" || !env.SERAMET_HYPERDRIVE) {
    issues.push({
      code: "POSTGRES_HYPERDRIVE_REQUIRED",
      message: "Production requires PostgreSQL through a Cloudflare Hyperdrive binding",
    });
  }
  if (!env.SERAMET_WORK_QUEUE && !options.allowMissingQueue) {
    issues.push({ code: "QUEUE_REQUIRED", message: "Durable worker queue is required" });
  }
  if (!env.SERAMET_JWT_SECRET || env.SERAMET_JWT_SECRET.length < 32) {
    issues.push({
      code: "JWT_SECRET_REQUIRED",
      message: "A non-default JWT signing secret is required",
    });
  }
  if (
    env.SERAMET_IDENTITY_PROVIDER !== "supabase" &&
    (!env.SERAMET_JWT_ISSUER || !env.SERAMET_JWT_AUDIENCE)
  ) {
    issues.push({
      code: "IDENTITY_CONFIG_REQUIRED",
      message: "JWT issuer and audience are required",
    });
  }
  if (env.SERAMET_ENABLE_DEV_AUTH === "true") {
    issues.push({ code: "DEV_AUTH_FORBIDDEN", message: "Development authentication is forbidden" });
  }
  if (env.SERAMET_ENABLE_LOCAL_DATABASE === "true") {
    issues.push({
      code: "LOCAL_DATABASE_FORBIDDEN",
      message: "The local development database is forbidden",
    });
  }
  if (env.SERAMET_ALLOW_TEST_PROVIDERS === "true") {
    issues.push({ code: "TEST_PROVIDER_FORBIDDEN", message: "Test providers cannot be active" });
  }
  if (!config.callbackBaseUrl || !config.callbackBaseUrl.startsWith("https://")) {
    issues.push({
      code: "HTTPS_CALLBACK_REQUIRED",
      message: "Trusted HTTPS callback URL is required",
    });
  }
  if (!env.SERAMET_SECRET_STORE && !env.SERAMET_MANAGED_SECRET_STORE) {
    issues.push({
      code: "SECRET_STORE_REQUIRED",
      message: "A server-side secret store is required",
    });
  }
  if (!env.SERAMET_OBJECTS) {
    issues.push({
      code: "OBJECT_STORAGE_REQUIRED",
      message: "Production R2 object storage is required",
    });
  }
  if (
    !env.SERAMET_REALTIME_HUB ||
    typeof env.SERAMET_REALTIME_HUB.idFromName !== "function" ||
    typeof env.SERAMET_REALTIME_HUB.get !== "function"
  ) {
    issues.push({
      code: "REALTIME_HUB_REQUIRED",
      message: "The SERAMET_REALTIME_HUB Durable Object binding is required for live updates",
    });
  }
  if (env.SERAMET_IDENTITY_PROVIDER !== "supabase") {
    issues.push({
      code: "IDENTITY_PROVIDER_REQUIRED",
      message: "Production identity provider must be explicitly configured",
    });
  }
  if (!env.SERAMET_SUPABASE_URL || !env.SERAMET_SUPABASE_PUBLISHABLE_KEY) {
    issues.push({
      code: "SUPABASE_AUTH_CONFIG_REQUIRED",
      message: "Supabase Auth URL and publishable key are required",
    });
  }
  if (env.SERAMET_SUPABASE_URL && !env.SERAMET_SUPABASE_URL.startsWith("https://")) {
    issues.push({
      code: "SUPABASE_HTTPS_REQUIRED",
      message: "Supabase Auth URL must use HTTPS",
    });
  }
  if (!env.SERAMET_PUBLIC_ORIGIN?.startsWith("https://")) {
    issues.push({
      code: "PUBLIC_HTTPS_ORIGIN_REQUIRED",
      message: "Production public origin must be an explicit HTTPS URL",
    });
  }
  return issues;
}

export function assertProductionReady(env: ProductionRuntimeEnv) {
  const issues = validateRuntimeConfiguration(env);
  if (issues.length > 0) {
    const error = new Error(issues.map((issue) => `${issue.code}: ${issue.message}`).join("; "));
    error.name = "ProductionConfigurationError";
    throw error;
  }
}

export function assertProductionOperationalReady(env: ProductionRuntimeEnv) {
  const issues = validateRuntimeConfiguration(env);

  if (issues.length > 0) {
    const error = new Error(issues.map((issue) => `${issue.code}: ${issue.message}`).join("; "));
    error.name = "ProductionConfigurationError";
    throw error;
  }
}
export function isLocalDevelopmentRequest(request: Request, env: ProductionRuntimeEnv) {
  const config = resolveRuntimeConfiguration(env);
  if (config.environment !== "development") return false;
  const hostname = new URL(request.url).hostname;
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function isPublicDevelopmentRequest(request: Request, env: ProductionRuntimeEnv) {
  return (
    !resolveRuntimeConfiguration(env).productionLike && !isLocalDevelopmentRequest(request, env)
  );
}

export function trustedCallbackUrl(env: ProductionRuntimeEnv, path: string) {
  const config = resolveRuntimeConfiguration(env);
  if (!config.callbackBaseUrl) {
    if (config.productionLike) throw new Error("Trusted callback base URL is not configured");
    return path;
  }
  return `${config.callbackBaseUrl}${path.startsWith("/") ? path : `/${path}`}`;
}
