type BuildEnvironment = Record<string, string | undefined>;

/**
 * The realtime hub: one hibernating WebSocket Durable Object per restaurant. Only the main
 * build declares it: branch builds run `wrangler versions upload`, which refuses a pending
 * Durable Object migration, so the migration is applied by the main `wrangler deploy`.
 * Previews without the binding fall back to the SSE stream. Migration tags are permanent:
 * add new entries, never edit or remove one that has been deployed.
 */
export const realtimeHubDurableObjects = {
  durable_objects: {
    bindings: [{ name: "SERAMET_REALTIME_HUB", class_name: "SerametRealtimeHub" }],
  },
  migrations: [{ tag: "v1-realtime-hub", new_sqlite_classes: ["SerametRealtimeHub"] }],
};

/**
 * Every production address and Cloudflare resource in one place. These are public identifiers,
 * not secrets: secrets stay in Worker secrets. Cloudflare needs them declared at build time, so
 * moving them to build variables means setting those variables on the Worker first.
 */
export const productionResources = {
  supabaseUrl: "https://qnhqylslyhxjcksuhgyq.supabase.co",
  publicOrigin: "https://pos.seramet.co.ke",
  placementRegion: "aws:eu-west-1",
  hyperdriveId: "4538af733065451c94d47beb2028390e",
  objectsBucket: "seramet-production-objects",
  workQueue: "seramet-production-live-work",
  scanQueue: "seramet-production-file-scan",
  deadLetterQueue: "seramet-production-live-dlq",
} as const;

/** Preview builds must never inherit the production database or durable resources. */
export function cloudflareBuildConfig(env: BuildEnvironment) {
  const production = env.WORKERS_CI === "1" && env.WORKERS_CI_BRANCH === "main";
  const buildId = env.WORKERS_CI_COMMIT_SHA;
  if (production && !/^[a-f0-9]{40}$/.test(buildId ?? "")) {
    throw new Error("Production deployment requires an immutable main-branch commit");
  }
  const vars: Record<string, string> = {
    SERAMET_ENVIRONMENT: production ? "production" : "development",
    SERAMET_ENABLE_DEV_AUTH: "false",
    SERAMET_ENABLE_LOCAL_DATABASE: "false",
    SERAMET_ALLOW_TEST_PROVIDERS: "false",
    SERAMET_REQUIRE_BEARER: "true",
    SERAMET_BUILD_ID: buildId ?? "preview",
  };
  if (production) {
    Object.assign(vars, {
      SERAMET_DATABASE_PROVIDER: "postgres",
      SERAMET_IDENTITY_PROVIDER: "supabase",
      SERAMET_SECRET_STORE: "cloudflare-worker-secrets",
      SERAMET_SUPABASE_URL: productionResources.supabaseUrl,
      SERAMET_PUBLIC_ORIGIN: productionResources.publicOrigin,
      SERAMET_CALLBACK_BASE_URL: productionResources.publicOrigin,
      SERAMET_ALLOWED_ORIGINS: productionResources.publicOrigin,
    });
  }
  return {
    name: production ? "seramet-connect" : "seramet-connect-preview",
    keep_vars: production,
    preview_urls: false,
    // Run requests next to the production database (Supabase eu-west-1, Ireland) instead of
    // next to each visitor: a request makes many database round trips, and from Nairobi each
    // one crossed to Europe and back.
    ...(production ? { placement: { region: productionResources.placementRegion } } : {}),
    vars,
    // Health checks report the serving Worker version next to the commit (audit 2026-12-13).
    version_metadata: { binding: "SERAMET_VERSION_METADATA" },
    ...(production ? realtimeHubDurableObjects : {}),
    hyperdrive: production
      ? [{ binding: "SERAMET_HYPERDRIVE", id: productionResources.hyperdriveId }]
      : [],
    r2_buckets: production
      ? [{ binding: "SERAMET_OBJECTS", bucket_name: productionResources.objectsBucket }]
      : [],
    queues: {
      // Every automatic main deploy replaces the Worker's bindings, so the file-scan producer
      // must be declared here too; without it all file imports are refused in production.
      producers: production
        ? [
            { binding: "SERAMET_WORK_QUEUE", queue: productionResources.workQueue },
            { binding: "SERAMET_SCAN_QUEUE", queue: productionResources.scanQueue },
          ]
        : [],
      consumers: production
        ? [
            {
              queue: productionResources.workQueue,
              // Each batch reloads configuration once, so a minute's timed jobs share one batch.
              max_batch_size: 50,
              max_batch_timeout: 5,
              max_retries: 5,
              max_concurrency: 2,
              dead_letter_queue: productionResources.deadLetterQueue,
            },
          ]
        : [],
    },
  };
}
