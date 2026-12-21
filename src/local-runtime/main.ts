import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { restoreBackup, verifyBackupFile, createBackup } from "@/local-runtime/backup";
import { loadRuntimeConfig, LOCAL_RUNTIME_VERSION } from "@/local-runtime/config";
import { createLocalCore, CREDENTIAL_SECRET } from "@/local-runtime/core";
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
 * Options: --config FILE (or SERAMET_RUNTIME_CONFIG). Exit codes: 0 ok, 1 failure, 2 usage.
 */
function option(args: string[], name: string) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function bundleDirectory() {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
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

  const lock = acquireInstanceLock(paths.lock);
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
          }),
        );
      }
      case "status":
        return print({ version: LOCAL_RUNTIME_VERSION, ...diagnostics(core) });
      case "integrity-check":
        return print(checkDatabaseIntegrity(core.database, true));
      case "backup":
        return print(await createBackup(core, "manual:cli"));
      default:
        process.exitCode = 2;
        return print({ ok: false, message: `Unknown command ${command}` });
    }
  } finally {
    core.close();
    lock.release();
  }
}

const invoked = process.argv[1] && /seramet-runtime\.m?js$|main\.ts$/.test(process.argv[1]);
if (invoked)
  main().catch((error: Error) => {
    process.stderr.write(`${JSON.stringify({ ok: false, message: error.message })}\n`);
    process.exit(1);
  });
