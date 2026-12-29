/** Run by scripts/smoke-windows-printer.mjs as the Seramet service's own Windows account. */
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { createRawSpooler, encodeEscPos, sendWindowsRaw } from "@/local-runtime/bridge-modules";
import { defaultPrinterProbe } from "@/local-runtime/onboarding";

const [folder, printer] = process.argv.slice(2) as [string, string];
const target = (osPrinterName: string) => ({ transport: "WINDOWS" as const, osPrinterName });
const file = join(folder, "job.bin");
const result: Record<string, unknown> = { account: userInfo().username };
try {
  const probe = (name: string) =>
    defaultPrinterProbe({ id: "p", name: "Till printer", ...target(name) });
  result["probe"] = await probe(printer);
  result["missingProbe"] = await probe("No such printer");
  writeFileSync(
    file,
    encodeEscPos(
      "SERAMET PRINTER CHECK\nNot a sale",
      { paperWidth: "80mm", encoding: "ascii", cutter: "partial", emphasis: true },
      "RECEIPT",
    ),
  );
  result["missing"] = await sendWindowsRaw(file, target("No such printer"));
  result["print"] = await sendWindowsRaw(file, target(printer));
  // The queue writes every slip over the last one, so keep this page before the next.
  await new Promise((done) => setTimeout(done, 3_000));
  copyFileSync(join(folder, "paper.prn"), join(folder, "one-shot.prn"));
  // The way the service prints: one helper that stays open between slips.
  const spooler = createRawSpooler();
  const slip = async (text: string, name = printer) => {
    writeFileSync(
      file,
      encodeEscPos(text, {
        paperWidth: "80mm",
        encoding: "ascii",
        cutter: "partial",
        emphasis: true,
      }),
    );
    const started = Date.now();
    const outcome = await spooler.send(file, target(name));
    return { ...outcome, ms: Date.now() - started };
  };
  result["first"] = await slip("HELPER SLIP ONE");
  result["second"] = await slip("HELPER SLIP TWO");
  result["helperMissing"] = await slip("NEVER PRINTED", "No such printer");
  spooler.close();
} catch (error) {
  result["error"] = String(error);
} finally {
  rmSync(file, { force: true });
  writeFileSync(join(folder, "result.json"), JSON.stringify(result));
}
