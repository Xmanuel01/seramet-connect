import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createBackup, removeBackupLeftovers } from "@/local-runtime/backup";
import { BootstrapError, runBootstrap } from "@/local-runtime/bootstrap";
import type { RuntimeConfig } from "@/local-runtime/config";
import {
  createLocalCore,
  CREDENTIAL_SECRET,
  TERMINAL_PEPPER_SECRET,
  type LocalCore,
} from "@/local-runtime/core";
import {
  createLocalApi,
  startLocalHttpServer,
  type LanContext,
  type LocalHttpServer,
} from "@/local-runtime/http-server";
import {
  hubId as loadHubId,
  loadOrCreateHubIdentity,
  lanAddresses,
  startHubLanServer,
  type HubLanServer,
} from "@/local-runtime/lan/hub";
import { TerminalRegistry } from "@/local-runtime/lan/terminals";
import { acquireInstanceLock, type InstanceLock } from "@/local-runtime/instance-lock";
import type { RuntimeLogger } from "@/local-runtime/logger";
import type { RuntimePaths } from "@/local-runtime/paths";
import { LocalPrintService, type PrintTransport } from "@/local-runtime/print-service";
import type { SecretStore } from "@/local-runtime/secret-store";
import { SyncClient } from "@/local-runtime/sync-client";
import { patientCloud, readOnlyCloud } from "@/local-runtime/migration";
import type { PrinterProbe } from "@/local-runtime/onboarding";
import { createOnboardingRunner } from "@/local-runtime/onboarding-runner";
import { commandDelegator, UploadClient } from "@/local-runtime/upload-client";
import { startUpdateWatcher, updatesDirectory } from "@/local-runtime/update-check";

/**
 * Runtime lifecycle (docs/hybrid/phase-3/WINDOWS_SERVICE.md#lifecycle).
 *
 * Start: take the single-instance lock, open and migrate the database (refusing a corrupt or
 * newer one), record any recovery (stale lock, interrupted print jobs), start the loopback API,
 * then the background work: inbound sync (adaptive polling), printing (event-driven with a slow
 * retry timer), scheduled backups (skipped when nothing changed), housekeeping and the daily
 * update check (reads the signed manifest only; update-check.ts).
 * Stop: stop accepting requests, stop background work, let queued writes finish, checkpoint the
 * WAL, close the database and release the lock. Business state lives only in committed SQLite
 * transactions, so an abrupt stop loses nothing that was acknowledged.
 */
export type RunningRuntime = {
  core: LocalCore;
  http: LocalHttpServer;
  /** Phase 5: the branch-network listener, when the hub has it switched on. */
  lan: HubLanServer | null;
  print: LocalPrintService;
  sync: () => SyncClient | null;
  upload: () => UploadClient | null;
  startupMs: number;
  stop: (reason?: string) => Promise<void>;
};

export async function startRuntime(input: {
  config: RuntimeConfig;
  paths: RuntimePaths;
  logger: RuntimeLogger;
  migrationsDirectory: string;
  fetch?: typeof fetch;
  secrets?: SecretStore;
  printTransport?: PrintTransport;
  /** Phase 6 onboarding printer check (tests replace the network probe). */
  printerProbe?: PrinterProbe;
  /** Background timers off (tests drive sync and printing explicitly). */
  background?: boolean;
}): Promise<RunningRuntime> {
  const started = performance.now();
  if (!existsSync(input.migrationsDirectory))
    throw new Error(`Migrations not found at ${input.migrationsDirectory}`);
  let lock: InstanceLock | undefined;
  let core: LocalCore | undefined;
  try {
    const { ensureRuntimeDirectories } = await import("@/local-runtime/paths");
    ensureRuntimeDirectories(input.paths);
    lock = acquireInstanceLock(input.paths.lock);
    core = createLocalCore({
      config: input.config,
      paths: input.paths,
      logger: input.logger,
      migrationsDirectory: input.migrationsDirectory,
      ...(input.fetch ? { fetch: input.fetch } : {}),
      ...(input.secrets ? { secrets: input.secrets } : {}),
    });
  } catch (error) {
    lock?.release();
    throw error;
  }
  const local = core;
  // Plain database copies a backup or restore left when the process stopped mid-way.
  const leftovers = removeBackupLeftovers(input.paths.backups, { scratchOlderThanMs: 3_600_000 });
  if (leftovers) local.logger.warn("backup.leftovers_removed", { count: leftovers });
  const recovery = (kind: string, detail: Record<string, unknown>) =>
    local.database.run(
      "INSERT INTO local_recovery_log (id, recorded_at, kind, detail_json) VALUES (?,?,?,?)",
      randomUUID(),
      new Date().toISOString(),
      kind,
      JSON.stringify(detail),
    );
  if (lock.recoveredStalePid !== null)
    recovery("UNCLEAN_SHUTDOWN", { previousPid: lock.recoveredStalePid });
  if (local.migrations.appliedCloud.length || local.migrations.appliedLocal.length)
    recovery("MIGRATED", {
      cloud: local.migrations.appliedCloud,
      local: local.migrations.appliedLocal,
    });
  const print = new LocalPrintService(
    local,
    input.printTransport ? { transport: input.printTransport } : {},
  );
  const interrupted = print.recoverInterrupted();
  if (interrupted) recovery("PRINT_JOBS_UNCERTAIN", { count: interrupted });
  if (local.installation()?.state === "READY") await local.transactions.loadConfiguration(true);

  let syncClient: SyncClient | null = null;
  const sync = () => {
    if (syncClient) return syncClient;
    const client = local.cloudClient();
    if (!client || !local.secrets.get(CREDENTIAL_SECRET)) return null;
    syncClient = new SyncClient(local, client);
    return syncClient;
  };
  // Phase 5: the network side, once it is set up below (remote commands can reach it).
  const lanRef: { context?: LanContext } = {};
  // Phase 4: outbound upload, cloud authority and inbox, and delegation of cloud-owned records.
  let uploadClient: UploadClient | null = null;
  const upload = () => {
    if (uploadClient) return uploadClient;
    const client = local.cloudClient();
    if (!client || !local.secrets.get(CREDENTIAL_SECRET)) return null;
    uploadClient = new UploadClient(local, client, {
      batchSize: local.config.sync.uploadBatchSize,
    });
    uploadClient.remoteHooks = {
      syncNow: async () => {
        await sync()?.syncOnce();
      },
      revokeTerminal: (request) => {
        if (!lanRef.context) throw new Error("Branch network access is switched off on this hub");
        return lanRef.context.registry.revoke(request);
      },
      terminalSummary: () => {
        const terminals = lanRef.context?.registry.list() ?? [];
        return {
          active: terminals.filter((terminal) => !terminal.revokedAt).length,
          revoked: terminals.filter((terminal) => terminal.revokedAt).length,
        };
      },
    };
    // The change comes back as an event; pull it now rather than at the next poll.
    local.transactions.delegator = commandDelegator(client, () => void syncClient?.syncOnce());
    return uploadClient;
  };
  const download = async () => {
    const baseUrl = local.installation()?.cloud_base_url ?? local.config.cloudBaseUrl;
    const client = baseUrl ? local.cloudClient(baseUrl) : null;
    if (!client || !local.secrets.get(CREDENTIAL_SECRET))
      throw new BootstrapError("ENROLLMENT_REQUIRED", "Enrol this till before initialising it");
    const result = await local.queue.run(() =>
      runBootstrap({
        database: local.database,
        // Phase 6: the download only reads from the cloud (src/local-runtime/migration.ts).
        client: patientCloud(readOnlyCloud(client)),
        cloudBaseUrl: baseUrl!,
        logger: local.logger,
        pinVault: local.pinVault,
        pageSize: local.config.sync.pageSize,
      }),
    );
    await local.transactions.loadConfiguration(true);
    return result;
  };
  // Phase 6: the download is followed by its verification against the cloud; a failure is
  // recorded and blocks transaction authority (readiness), and the data stays for review.
  const onboarding = createOnboardingRunner({
    core: local,
    print,
    syncOnce: async () => {
      await sync()?.syncOnce();
    },
    download,
    ...(input.printerProbe ? { printerProbe: input.printerProbe } : {}),
  });
  /** Keeps a copy made while the service runs up to date without waiting for a restart. */
  const followCloud = () => {
    if (input.background === false || !local.config.sync.enabled) return;
    if (local.installation()?.state !== "READY") return;
    sync()?.start();
    upload()?.start();
  };
  const bootstrap = async () => {
    const result = await onboarding.bootstrapAndVerify();
    followCloud();
    return result;
  };
  const onboard = async () => {
    try {
      return await onboarding.onboard();
    } finally {
      followCloud();
    }
  };
  // Phase 5: branch devices (docs/hybrid/phase-5/LAN_ARCHITECTURE.md).
  let lanContext: LanContext | undefined;
  let lanPort: number | null = null;
  const identity = local.config.lan.enabled
    ? loadOrCreateHubIdentity({
        secrets: local.secrets,
        config: local.config,
        logger: local.logger,
      })
    : null;
  const hubIdentifier = identity ? loadHubId(local.secrets) : null;
  if (identity && hubIdentifier) {
    lanContext = {
      registry: new TerminalRegistry(
        local.database,
        local.secrets.getOrCreate(TERMINAL_PEPPER_SECRET),
        {
          pairingMinutes: local.config.lan.pairingMinutes,
          maximumPairingFailures: local.config.lan.maximumPairingFailures,
          lockoutMinutes: local.config.lan.lockoutMinutes,
        },
      ),
      hub: () => ({
        hubId: hubIdentifier,
        fingerprint: identity.fingerprint,
        port: lanPort,
        addresses: local.config.lan.advertisedAddresses ?? lanAddresses(),
      }),
    };
    lanRef.context = lanContext;
    if (identity.created) recovery("LAN_IDENTITY_CREATED", { fingerprint: identity.fingerprint });
  }
  const apiContext = {
    core: local,
    print,
    sync,
    upload,
    bootstrap,
    onboard,
    verifyMigration: onboarding.verify,
    ...(lanContext ? { lan: lanContext } : {}),
    // Event-driven printing and upload after each commit; tests drive both explicitly.
    onCommitted: () => {
      if (input.background !== false) {
        print.kick();
        uploadClient?.kick();
      }
    },
  };
  const api = createLocalApi(apiContext);
  const http = await startLocalHttpServer(apiContext, api);
  let lan: HubLanServer | null = null;
  if (identity && hubIdentifier) {
    try {
      lan = await startHubLanServer({
        api,
        config: local.config,
        identity,
        hubId: hubIdentifier,
        logger: local.logger,
      });
      lanPort = lan.port;
    } catch (error) {
      // The till keeps working on its own screen even when the network port cannot open.
      local.logger.error("lan.failed", { message: (error as Error).message });
      recovery("LAN_START_FAILED", { message: (error as Error).message.slice(0, 200) });
    }
  }

  const timers: NodeJS.Timeout[] = [];
  let updateWatcher: ReturnType<typeof startUpdateWatcher> = null;
  if (input.background !== false) {
    followCloud();
    print.start();
    let lastBackupMark = "";
    const backupTimer = setInterval(async () => {
      if (local.installation()?.state !== "READY") return;
      const mark = JSON.stringify(
        local.database.get(
          "SELECT (SELECT COALESCE(MAX(local_sequence),0) FROM local_outbound_commands) AS o, (SELECT COALESCE(MAX(sequence),0) FROM local_inbound_events) AS i",
        ),
      );
      if (mark === lastBackupMark) return;
      try {
        await createBackup(local, "scheduled");
        lastBackupMark = mark;
      } catch (error) {
        local.logger.error("backup.failed", { message: (error as Error).message });
      }
    }, local.config.backup.intervalMinutes * 60_000);
    backupTimer.unref();
    timers.push(backupTimer);
    const housekeeping = setInterval(() => local.auth.pruneSessions(), 60 * 60_000);
    housekeeping.unref();
    timers.push(housekeeping);
    // Daily signed-manifest check, recorded for managers (diagnostics `update`); it never
    // downloads or installs. Off when no update manifest is configured.
    updateWatcher = startUpdateWatcher({
      config: local.config,
      directory: updatesDirectory(local.paths),
      logger: local.logger,
      fetch: globalThis.fetch,
    });
  }
  const startupMs = performance.now() - started;
  local.logger.info("runtime.started", {
    port: http.port,
    startupMs: Math.round(startupMs),
    installation: local.installation()?.state ?? "NOT_ENROLLED",
  });

  let stopping: Promise<void> | undefined;
  const stop = (reason = "stop") => {
    stopping ??= (async () => {
      local.logger.info("runtime.stopping", { reason });
      timers.forEach((timer) => clearInterval(timer));
      updateWatcher?.stop();
      syncClient?.stop();
      uploadClient?.stop();
      print.stop();
      await lan?.close();
      await http.close();
      api.closeSubscribers();
      await local.queue.drain();
      local.close();
      lock!.release();
    })();
    return stopping;
  };
  return { core: local, http, lan, print, sync, upload, startupMs, stop };
}
