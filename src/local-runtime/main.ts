import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { restoreBackup, verifyBackupFile, createBackup } from "@/local-runtime/backup";
import { loadRuntimeConfig, LOCAL_RUNTIME_VERSION } from "@/local-runtime/config";
import {
  createLocalCore,
  CREDENTIAL_SECRET,
  LOCAL_ADMIN_HEADER,
  LOCAL_ADMIN_SECRET,
} from "@/local-runtime/core";
import { checkDatabaseIntegrity } from "@/local-runtime/database";
import { diagnostics } from "@/local-runtime/diagnostics";
import { acquireInstanceLock } from "@/local-runtime/instance-lock";
import { createRuntimeLogger } from "@/local-runtime/logger";
import { ensureRuntimeDirectories, resolveRuntimePaths } from "@/local-runtime/paths";
import { startRuntime } from "@/local-runtime/runtime";
import { createSecretStore } from "@/local-runtime/secret-store";

/**
 * `seramet-runtime` command line (docs/hybrid/phase-3/WINDOWS_SERVICE.md#commands).
 *
 *   run                          start the service (default; what the Windows service runs)
 *   enroll --credential-file F   store the installation credential (from Seramet's Devices page)
 *   bootstrap                    download the branch's data (resumable)
 *   status                       print diagnostics as JSON
 *   integrity-check              full SQLite integrity check
 *   backup                       take a verified backup now
 *   verify-backup FILE           decrypt and check a backup without touching the database
 *   restore FILE [--accept-loss] restore a backup (service must be stopped)
 *
 * Phase 6, onboarding an existing restaurant:
 *   onboard                      run every remaining onboarding step (download, verification
 *                                against the cloud, connectivity, printers, backup, readiness);
 *                                resumable; never activates. Exit 1 until eligible.
 *   verify-migration             compare this hub's data with the cloud again
 *
 * Phase 5, installer support:
 *   uninstall-check                  exit 3 when this PC holds sales not yet uploaded
 *   verify-install                   check the installed files against BUILD.json
 *   export-backup-key --out F        the backup key sealed with SERAMET_KEY_PASSPHRASE (keep off the PC)
 *   import-backup-key --in F [--replace]   put an exported key on a new PC before `restore`
 *   check-update [--apply]           fetch and verify the signed update manifest; download a
 *                                    newer installer; with --apply start it (Authenticode-checked)
 *
 * Phase 5, on the branch hub (role "hub"):
 *   pairing-code --type T --name N   one-time code to register a branch device (prints the hub check)
 *   terminals                        list registered devices
 *   revoke-terminal ID --reason R    remove a device and end its sessions
 * On a terminal (role "terminal"):
 *   pair --code C --check X [--hub host:port]   register this device with the hub
 *   unpair                                      forget the pairing on this device
 *
 * Options: --config FILE (or SERAMET_RUNTIME_CONFIG). Exit codes: 0 ok, 1 failure, 2 usage.
 */
function option(args: string[], name: string) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function bundleDirectory() {
  // Inside SerametRuntime.exe the migrations sit beside the executable.
  if (isSingleExecutable()) return dirname(process.execPath);
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

function isSingleExecutable() {
  try {
    // node:sea exists from Node 20; isSea() is true only inside a single executable application.
    const sea = (
      process as unknown as { getBuiltinModule?: (name: string) => unknown }
    ).getBuiltinModule?.("node:sea") as { isSea?: () => boolean } | undefined;
    return sea?.isSea?.() === true;
  } catch {
    return false;
  }
}

export async function main(argv = process.argv.slice(2)) {
  const command = argv[0] && !argv[0].startsWith("--") ? argv[0] : "run";
  const config = loadRuntimeConfig(
    option(argv, "--config") ?? process.env["SERAMET_RUNTIME_CONFIG"],
  );
  const paths = resolveRuntimePaths(config.dataDirectory);
  ensureRuntimeDirectories(paths);
  const logger = createRuntimeLogger({
    directory: paths.logs,
    maxFileBytes: config.logging.maxFileBytes,
    retainFiles: config.logging.retainFiles,
    console: command !== "run" || process.env["SERAMET_RUNTIME_CONSOLE"] === "1",
  });
  const migrationsDirectory = config.migrationsDirectory ?? join(bundleDirectory(), "migrations");
  const secrets = createSecretStore(paths.secrets);
  const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

  if (command === "verify-install") {
    const { verifyInstallation } = await import("@/local-runtime/install-integrity");
    const report = verifyInstallation(bundleDirectory());
    if (!report.ok) process.exitCode = 4;
    return print(report);
  }

  if (command === "export-backup-key" || command === "import-backup-key") {
    const { exportBackupKey, importBackupKey } = await import("@/local-runtime/backup-key-escrow");
    const passphrase = process.env["SERAMET_KEY_PASSPHRASE"] ?? "";
    if (command === "export-backup-key") {
      const out = option(argv, "--out");
      if (!out) throw new Error("--out is required");
      writeFileSync(out, exportBackupKey(secrets, passphrase), { mode: 0o600, flag: "wx" });
      return print({ ok: true, file: out });
    }
    const file = option(argv, "--in");
    if (!file) throw new Error("--in is required");
    return print({
      ok: true,
      ...importBackupKey(secrets, readFileSync(file, "utf8"), passphrase, {
        replace: argv.includes("--replace"),
      }),
    });
  }

  if (command === "check-update") {
    const { checkForUpdate } = await import("@/local-runtime/update-check");
    const result = await checkForUpdate({
      config,
      directory: join(paths.root, "updates"),
      apply: argv.includes("--apply"),
      fetch,
    }).catch((error: Error & { code?: string }) => {
      logger.warn("update.failed", { code: error.code ?? null, message: error.message });
      throw error;
    });
    logger.info("update.checked", { ...result });
    return print({ ok: true, ...result });
  }

  if (config.role === "terminal") {
    const { HubConnection, startTerminalRelay } =
      await import("@/local-runtime/lan/terminal-relay");
    if (command === "run") {
      const relay = await startTerminalRelay({ config, secrets, logger });
      const shutdown = () => void relay.close().then(() => process.exit(0));
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      process.on("SIGBREAK", shutdown);
      return;
    }
    const connection = new HubConnection(secrets, config, logger);
    try {
      switch (command) {
        case "pair": {
          const hub = option(argv, "--hub");
          return print({
            ok: true,
            ...(await connection.pair({
              pairingCode: option(argv, "--code") ?? "",
              fingerprintCheck: option(argv, "--check") ?? "",
              ...(hub ? { hubAddress: hub } : {}),
            })),
          });
        }
        case "unpair":
          connection.unpair();
          return print({ ok: true });
        case "status":
          return print({
            version: LOCAL_RUNTIME_VERSION,
            role: "terminal",
            ...connection.status(),
          });
        default:
          process.exitCode = 2;
          return print({ ok: false, message: `${command} is not available on a terminal` });
      }
    } finally {
      connection.close();
    }
  }

  if (command === "run") {
    const runtime = await startRuntime({ config, paths, logger, migrationsDirectory, secrets });
    const shutdown = (signal: string) => {
      void runtime.stop(signal).then(() => process.exit(0));
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGBREAK", () => shutdown("SIGBREAK"));
    process.on("uncaughtException", (error) => {
      logger.error("runtime.crashed", { message: error.message });
      // The service manager restarts the process; committed work is already durable.
      void runtime.stop("crash").finally(() => process.exit(1));
    });
    return;
  }

  if (command === "restore" || command === "verify-backup") {
    const file = argv[1];
    if (!file) throw new Error("A backup file is required");
    if (command === "verify-backup")
      return print(verifyBackupFile(resolve(file), secrets, paths.backups));
    const lock = acquireInstanceLock(paths.lock);
    try {
      return print(
        restoreBackup({
          databasePath: paths.database,
          backupPath: resolve(file),
          secrets,
          scratchDirectory: paths.backups,
          acceptLossOfLaterTransactions: argv.includes("--accept-loss"),
        }),
      );
    } finally {
      lock.release();
    }
  }

  // Phase 6 (docs/hybrid/phase-6/ONBOARDING.md): guided onboarding and migration verification.
  // When the service is running it does the work (it owns the database); otherwise the command
  // line runs exactly the same steps itself.
  if (command === "onboard" || command === "verify-migration") {
    const route = command === "onboard" ? "onboard" : "verify-migration";
    let held: ReturnType<typeof acquireInstanceLock> | null = null;
    try {
      held = acquireInstanceLock(paths.lock);
    } catch {
      held = null;
    }
    if (!held) {
      // On a READY till the service asks for a manager or this administrator token.
      let adminToken: string | null = null;
      try {
        adminToken = secrets.get(LOCAL_ADMIN_SECRET);
      } catch {
        adminToken = null;
      }
      const response = await fetch(
        `http://127.0.0.1:${config.port}/local/v1/installation/${route}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(adminToken ? { [LOCAL_ADMIN_HEADER]: adminToken } : {}),
          },
          body: "{}",
          signal: AbortSignal.timeout(30 * 60_000),
        },
      );
      const body = (await response.json()) as Record<string, unknown>;
      if (!response.ok) process.exitCode = 1;
      return print(body);
    }
    const onboardingCore = createLocalCore({ config, paths, logger, migrationsDirectory, secrets });
    try {
      const { createOnboardingRunner } = await import("@/local-runtime/onboarding-runner");
      const { LocalPrintService } = await import("@/local-runtime/print-service");
      const { SyncClient } = await import("@/local-runtime/sync-client");
      const { runBootstrap } = await import("@/local-runtime/bootstrap");
      const { patientCloud, readOnlyCloud } = await import("@/local-runtime/migration");
      const client = onboardingCore.cloudClient();
      const sync = client ? new SyncClient(onboardingCore, client) : null;
      const runner = createOnboardingRunner({
        core: onboardingCore,
        print: new LocalPrintService(onboardingCore),
        syncOnce: async () => {
          await sync?.syncOnce();
        },
        download: async () => {
          const baseUrl = onboardingCore.installation()?.cloud_base_url ?? config.cloudBaseUrl;
          const cloud = baseUrl ? onboardingCore.cloudClient(baseUrl) : null;
          if (!cloud || !baseUrl) throw new Error("Set cloudBaseUrl in the configuration first");
          return runBootstrap({
            database: onboardingCore.database,
            client: patientCloud(readOnlyCloud(cloud)),
            cloudBaseUrl: baseUrl,
            logger,
            pinVault: onboardingCore.pinVault,
            pageSize: config.sync.pageSize,
          });
        },
      });
      const result =
        command === "onboard" ? await runner.onboard() : { verification: await runner.verify() };
      const ok =
        command === "onboard"
          ? (result as { eligibleForActivation: boolean }).eligibleForActivation
          : (result as { verification: { ok: boolean } }).verification.ok;
      if (!ok) process.exitCode = 1;
      return print({ ok, ...result });
    } finally {
      onboardingCore.close();
      held.release();
    }
  }

  // Device management and read-only checks run beside the service (SQLite serialises the few
  // writes); everything else takes the single-instance lock.
  const besideService = [
    "pairing-code",
    "terminals",
    "revoke-terminal",
    "uninstall-check",
    "status",
    // A read of one consistent snapshot (WAL), safe while the service writes.
    "integrity-check",
  ];
  const lock = besideService.includes(command) ? null : acquireInstanceLock(paths.lock);
  const core = createLocalCore({ config, paths, logger, migrationsDirectory, secrets });
  try {
    switch (command) {
      case "enroll": {
        const file = option(argv, "--credential-file");
        if (!file) throw new Error("--credential-file is required");
        const credential = readFileSync(file, "utf8").trim();
        if (!/^ssd1\.[A-Za-z0-9_-]{20,200}$/.test(credential))
          throw new Error("Invalid credential file");
        secrets.set(CREDENTIAL_SECRET, credential);
        return print({ ok: true, protection: secrets.protection });
      }
      case "bootstrap": {
        const { runBootstrap } = await import("@/local-runtime/bootstrap");
        const baseUrl = option(argv, "--cloud") ?? config.cloudBaseUrl;
        if (!baseUrl) throw new Error("Set cloudBaseUrl in the configuration or pass --cloud");
        return print(
          await runBootstrap({
            database: core.database,
            client: core.cloudClient(baseUrl)!,
            cloudBaseUrl: baseUrl,
            logger,
            pinVault: core.pinVault,
          }),
        );
      }
      case "status":
        return print({ version: LOCAL_RUNTIME_VERSION, ...diagnostics(core) });
      case "uninstall-check": {
        // The installer runs this before it deletes data: a hub's unsent sales exist nowhere else.
        const held = core.database.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM local_outbound_commands WHERE upload_status='HELD'",
        );
        const references = core.database.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM local_payment_references WHERE uploaded_at IS NULL",
        );
        const pending = Number(held?.n ?? 0) + Number(references?.n ?? 0);
        if (pending > 0) process.exitCode = 3;
        return print({ ok: pending === 0, notUploaded: pending });
      }
      case "integrity-check":
        return print(checkDatabaseIntegrity(core.database, true));
      case "backup":
        return print(await createBackup(core, "manual:cli"));
      case "pairing-code":
      case "terminals":
      case "revoke-terminal": {
        // Run on the hub by someone with administrator rights on it (the data folder's ACL).
        const { TerminalRegistry } = await import("@/local-runtime/lan/terminals");
        const { hubId, loadOrCreateHubIdentity } = await import("@/local-runtime/lan/hub");
        const { pairingCheckOf } = await import("@/local-runtime/lan/certificate");
        const { TERMINAL_PEPPER_SECRET } = await import("@/local-runtime/core");
        if (!config.lan.enabled)
          throw new Error("Turn on lan.enabled in the hub configuration first");
        const registry = new TerminalRegistry(
          core.database,
          secrets.getOrCreate(TERMINAL_PEPPER_SECRET),
          {
            pairingMinutes: config.lan.pairingMinutes,
            maximumPairingFailures: config.lan.maximumPairingFailures,
            lockoutMinutes: config.lan.lockoutMinutes,
          },
        );
        if (command === "terminals") return print({ ok: true, terminals: registry.list() });
        if (command === "revoke-terminal")
          return print({
            ok: true,
            ...registry.revoke({
              terminalId: argv[1] ?? "",
              actorId: "local-administrator",
              reason: option(argv, "--reason") ?? "",
            }),
          });
        const identity = loadOrCreateHubIdentity({ secrets, config, logger });
        return print({
          ok: true,
          hubId: hubId(secrets),
          fingerprintCheck: pairingCheckOf(identity.fingerprint),
          ...registry.createPairingCode({
            actorId: "local-administrator",
            terminalType: option(argv, "--type") ?? "",
            name: option(argv, "--name") ?? "",
          }),
        });
      }
      default:
        process.exitCode = 2;
        return print({ ok: false, message: `Unknown command ${command}` });
    }
  } finally {
    core.close();
    lock?.release();
  }
}

const invoked = process.argv[1] && /seramet-runtime\.m?js$|main\.ts$/.test(process.argv[1]);
if (invoked)
  main().catch((error: Error) => {
    process.stderr.write(`${JSON.stringify({ ok: false, message: error.message })}\n`);
    process.exit(1);
  });
