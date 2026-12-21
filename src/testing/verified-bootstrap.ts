import { runBootstrap } from "@/local-runtime/bootstrap";
import type { LocalCore } from "@/local-runtime/core";
import { verifyMigration } from "@/local-runtime/migration";
import { SyncClient } from "@/local-runtime/sync-client";

/**
 * Test-only: the Phase 3 download followed by the Phase 6 migration verification, as the
 * runtime's `installation/bootstrap` runs them. Throws when the hub's copy does not match the
 * cloud, so every test that takes authority starts from verified data.
 */
export async function bootstrapVerified(
  core: LocalCore,
  input: Omit<Parameters<typeof runBootstrap>[0], "client" | "pinVault"> & {
    client: NonNullable<ReturnType<LocalCore["cloudClient"]>>;
  },
) {
  const result = await runBootstrap({ ...input, pinVault: core.pinVault });
  const sync = new SyncClient(core, input.client);
  const verification = await verifyMigration({
    database: core.database,
    cloud: input.client,
    catchUp: () => sync.syncOnce(),
    logger: input.logger,
  });
  if (!verification.ok)
    throw new Error(`Migration verification failed: ${JSON.stringify(verification.mismatches)}`);
  return result;
}
