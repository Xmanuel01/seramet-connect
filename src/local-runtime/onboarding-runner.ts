import { createBackup } from "@/local-runtime/backup";
import { CREDENTIAL_SECRET, type LocalCore } from "@/local-runtime/core";
import { verifyMigration } from "@/local-runtime/migration";
import { runOnboarding, type PrinterProbe } from "@/local-runtime/onboarding";
import type { LocalPrintService } from "@/local-runtime/print-service";

/**
 * Binds onboarding and migration verification to a runtime core, so the service (HTTP routes)
 * and the command line (`SerametRuntime.exe onboard`) run exactly the same steps.
 */
export function createOnboardingRunner(input: {
  core: LocalCore;
  print: LocalPrintService;
  /** One sync pass (applies the cloud's newer events). */
  syncOnce: () => Promise<unknown>;
  /** The resumable Phase 3 download. */
  download: () => Promise<unknown>;
  printerProbe?: PrinterProbe;
}) {
  const { core } = input;
  const verify = async () => {
    const client = core.cloudClient();
    if (!client || !core.secrets.get(CREDENTIAL_SECRET))
      throw new Error("Enrol this PC before verifying its data");
    return verifyMigration({
      database: core.database,
      cloud: client,
      catchUp: input.syncOnce,
      logger: core.logger,
    });
  };
  /** Download, then verify. A failed verification is reported, never hidden, and blocks authority. */
  const bootstrapAndVerify = async () => {
    const result = (await input.download()) as Record<string, unknown>;
    let verification: unknown;
    try {
      verification = await verify();
    } catch (error) {
      core.logger.error("migration.verification_failed", { message: (error as Error).message });
      verification = { ok: false, error: (error as Error).message.slice(0, 300) };
    }
    return { ...result, verification };
  };
  const onboard = () =>
    runOnboarding({
      database: core.database,
      hasCredential: () => Boolean(core.secrets.get(CREDENTIAL_SECRET)),
      bootstrap: bootstrapAndVerify,
      verify,
      pingCloud: async () => {
        const client = core.cloudClient();
        if (!client) throw new Error("No Seramet cloud address is configured");
        const started = performance.now();
        await client.request("GET", "status");
        return performance.now() - started;
      },
      printers: () =>
        input.print.printers().map((printer) => ({
          id: printer.id,
          name: printer.name,
          transport: printer.printing.transport,
          ...(printer.printing.transport === "TCP"
            ? { host: printer.printing.host, port: printer.printing.port ?? 9100 }
            : { osPrinterName: printer.printing.osPrinterName }),
        })),
      ...(input.printerProbe ? { probePrinter: input.printerProbe } : {}),
      backup: () => createBackup(core, "onboarding"),
    });
  return { verify, bootstrapAndVerify, onboard };
}
