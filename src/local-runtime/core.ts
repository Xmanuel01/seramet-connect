import { join } from "node:path";
import { configureTransactionRecordIdNamespace } from "@/lib/transaction-engine";
import { LocalAuthService } from "@/local-runtime/auth";
import { AuthorityService } from "@/local-runtime/authority";
import { CloudClient } from "@/local-runtime/cloud-client";
import { assertCloudAllowed, type RuntimeConfig } from "@/local-runtime/config";
import { openLocalDatabase } from "@/local-runtime/database";
import type { RuntimeLogger } from "@/local-runtime/logger";
import { ensureRuntimeDirectories, type RuntimePaths } from "@/local-runtime/paths";
import {
  PIN_VERIFIER_KEY_SECRET,
  PinVault,
  sealStoredPinVerifiers,
} from "@/local-runtime/pin-vault";
import { createSecretStore, type SecretStore } from "@/local-runtime/secret-store";
import { SerialQueue } from "@/local-runtime/serial-queue";
import { LocalTransactionService } from "@/local-runtime/transaction-service";

export const CREDENTIAL_SECRET = "sync-credential";
export const SESSION_PEPPER_SECRET = "session-pepper";
export const BACKUP_KEY_SECRET = "backup-key";
export const TERMINAL_PEPPER_SECRET = "terminal-pepper";
/**
 * Lets an administrator's command line call the service's setup routes on a READY till: only
 * the service account and administrators can read the secret store (docs/hybrid/phase-3/SECURITY.md).
 */
export const LOCAL_ADMIN_SECRET = "local-admin-token";
export const LOCAL_ADMIN_HEADER = "x-seramet-local-admin";

/**
 * Wires the runtime's services around one database (docs/hybrid/phase-3/APPLICATION_ARCHITECTURE.md).
 * Used by the process host and by tests, so tests exercise the same composition.
 */
export function createLocalCore(input: {
  config: RuntimeConfig;
  paths: RuntimePaths;
  logger: RuntimeLogger;
  migrationsDirectory: string;
  fetch?: typeof fetch;
  secrets?: SecretStore;
}) {
  ensureRuntimeDirectories(input.paths);
  const opened = openLocalDatabase({
    path: input.paths.database,
    migrationsDirectory: input.migrationsDirectory,
    busyTimeoutMs: input.config.database.busyTimeoutMs,
    statementCacheSize: input.config.database.statementCacheSize,
  });
  const database = opened.database;
  const secrets = input.secrets ?? createSecretStore(input.paths.secrets);
  const queue = new SerialQueue();
  const authority = new AuthorityService(database, input.config);
  // Staff PIN verifiers are stored sealed with a key that lives only in the secret store
  // (src/local-runtime/pin-vault.ts); plain rows from an older version are sealed here, once.
  const pinVault = new PinVault(secrets.getOrCreate(PIN_VERIFIER_KEY_SECRET));
  sealStoredPinVerifiers(database, pinVault, input.logger);
  const auth = new LocalAuthService(
    database,
    input.config,
    secrets.getOrCreate(SESSION_PEPPER_SECRET),
    pinVault,
  );
  const transactions = new LocalTransactionService(
    database,
    input.config,
    authority,
    auth,
    queue,
    input.logger,
    input.paths.database,
  );
  const installation = () =>
    database.get<{
      tenant_id: string;
      branch_id: string;
      device_id: string;
      record_namespace: string;
      cloud_base_url: string;
      state: string;
    }>(
      "SELECT tenant_id, branch_id, device_id, record_namespace, cloud_base_url, state FROM local_installation WHERE id=1",
    );
  const cloudClient = (baseUrl?: string) => {
    const url = baseUrl ?? installation()?.cloud_base_url ?? input.config.cloudBaseUrl;
    if (!url) return null;
    // Also covers a cloud address given at enrolment (--cloud) or stored with the installation.
    assertCloudAllowed(input.config.environment, url);
    return new CloudClient({
      baseUrl: url,
      credential: () => secrets.get(CREDENTIAL_SECRET),
      timeoutMs: input.config.sync.requestTimeoutMs,
      ...(input.fetch ? { fetch: input.fetch } : {}),
    });
  };
  const current = installation();
  if (current?.state === "READY") configureTransactionRecordIdNamespace(current.record_namespace);
  return {
    config: input.config,
    paths: input.paths,
    logger: input.logger,
    database,
    migrations: opened.migrations,
    integrity: opened.integrity,
    secrets,
    pinVault,
    queue,
    authority,
    auth,
    transactions,
    installation,
    cloudClient,
    backupDirectory: join(input.paths.backups),
    close() {
      database.close();
    },
  };
}

export type LocalCore = ReturnType<typeof createLocalCore>;
