import { connect } from "node:net";
import { execFile } from "node:child_process";
import type { LocalSqliteDatabase } from "@/local-runtime/database";
import { assessReadiness } from "@/local-runtime/readiness";

/**
 * Guided onboarding of an existing restaurant's branch hub (docs/hybrid/phase-6/ONBOARDING.md).
 *
 * After the installer has put the service on the PC and the manager has enrolled it, one
 * command (`SerametRuntime.exe onboard`, or POST /local/v1/installation/onboard from the
 * hub's own screen) runs every remaining step in order and records each one, so an interrupted
 * onboarding resumes at the first unfinished step and the manager sees which step failed and
 * why, in words, without database knowledge:
 *
 *   ENROLLED -> DATA_DOWNLOADED -> MIGRATION_VERIFIED -> CLOUD_CONNECTIVITY -> PRINTERS
 *   -> BACKUP -> READINESS
 *
 * Onboarding never activates hybrid operation. It reports `eligibleForActivation`; taking
 * transaction authority stays a separate, permissioned and audited act (Phase 3/4) that the
 * branch's rollout stage and the production guard must also allow (PROGRESSIVE_DEPLOYMENT.md).
 */
export const onboardingSteps = [
  "ENROLLED",
  "DATA_DOWNLOADED",
  "MIGRATION_VERIFIED",
  "CLOUD_CONNECTIVITY",
  "PRINTERS",
  "BACKUP",
  "READINESS",
] as const;
export type OnboardingStep = (typeof onboardingSteps)[number];
export type StepStatus = "PASSED" | "FAILED" | "WARNING";
export type StepResult = { step: OnboardingStep; status: StepStatus; detail: string };

/** Steps whose result is a point-in-time check: they run again on every onboarding. */
const ALWAYS_RERUN = new Set<OnboardingStep>([
  "MIGRATION_VERIFIED",
  "CLOUD_CONNECTIVITY",
  "PRINTERS",
  "READINESS",
]);

export type PrinterTarget = {
  id: string;
  name: string;
  transport: "TCP" | "WINDOWS";
  host?: string;
  port?: number;
  osPrinterName?: string;
};
export type PrinterProbe = (printer: PrinterTarget) => Promise<{ ok: boolean; detail: string }>;

export type OnboardingDependencies = {
  database: LocalSqliteDatabase;
  hasCredential: () => boolean;
  /** Bootstrap (resumable) followed by migration verification, as the runtime runs it. */
  bootstrap: () => Promise<unknown>;
  /** One migration verification run; returns whether it passed. */
  verify: () => Promise<{ ok: boolean; mismatches: unknown[] }>;
  /** GET status on the cloud; resolves with the round-trip time. */
  pingCloud: () => Promise<number>;
  printers: () => PrinterTarget[];
  probePrinter?: PrinterProbe;
  backup: () => Promise<{ id: string; verified?: boolean }>;
  now?: () => Date;
};

function record(
  database: LocalSqliteDatabase,
  result: StepResult & { started: string; finished: string },
) {
  database.write(() =>
    database.run(
      `INSERT INTO local_onboarding_steps (step, status, attempts, started_at, completed_at, detail_json)
       VALUES (?,?,1,?,?,?)
       ON CONFLICT(step) DO UPDATE SET status=excluded.status,
         attempts=local_onboarding_steps.attempts+1, started_at=excluded.started_at,
         completed_at=excluded.completed_at, detail_json=excluded.detail_json`,
      result.step,
      result.status,
      result.started,
      result.finished,
      JSON.stringify({ detail: result.detail }),
    ),
  );
}

export function onboardingState(database: LocalSqliteDatabase) {
  const rows = database.all<{
    step: string;
    status: StepStatus | "RUNNING";
    attempts: number;
    completed_at: string | null;
    detail_json: string | null;
  }>("SELECT step, status, attempts, completed_at, detail_json FROM local_onboarding_steps");
  const byStep = new Map(rows.map((row) => [row.step, row]));
  const steps = onboardingSteps.map((step) => {
    const row = byStep.get(step);
    let detail = "";
    try {
      detail = row?.detail_json ? String(JSON.parse(row.detail_json).detail ?? "") : "";
    } catch {
      detail = "";
    }
    return {
      step,
      status: row?.status ?? "NOT_STARTED",
      attempts: row?.attempts ?? 0,
      completedAt: row?.completed_at ?? null,
      detail,
    };
  });
  return {
    steps,
    eligibleForActivation: steps.every(
      (step) => step.status === "PASSED" || step.status === "WARNING",
    ),
  };
}

/** TCP printers: can a connection be opened (nothing is printed). */
function probeTcp(host: string, port: number, timeoutMs = 3_000) {
  return new Promise<{ ok: boolean; detail: string }>((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean, detail: string) => {
      socket.destroy();
      resolve({ ok, detail });
    };
    socket.setTimeout(timeoutMs, () => done(false, `no answer from ${host}:${port}`));
    socket.once("connect", () => done(true, `reachable at ${host}:${port}`));
    socket.once("error", (error) => done(false, `${host}:${port}: ${error.message}`));
  });
}

/** Windows printers: the spooler knows the queue and it is not in an error state. */
function probeWindows(name: string) {
  return new Promise<{ ok: boolean; detail: string }>((resolve) => {
    if (process.platform !== "win32") {
      resolve({ ok: false, detail: "Windows printers can only be checked on Windows" });
      return;
    }
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        // The name travels as an environment value, never as script text. (Words after -Command
        // join the script, so an argument would never reach it.)
        "$p = Get-Printer -Name $env:SERAMET_PRINTER_NAME -ErrorAction Stop; Write-Output $p.PrinterStatus",
      ],
      // Loading the printer commands takes several seconds on a cold PC.
      {
        timeout: 30_000,
        windowsHide: true,
        env: { ...process.env, SERAMET_PRINTER_NAME: name },
      },
      (error, stdout) => {
        if (error) resolve({ ok: false, detail: `Windows has no printer called "${name}"` });
        else {
          const status = stdout.trim();
          resolve({
            ok: status === "Normal" || status === "0" || status === "",
            detail: `Windows reports "${name}" as ${status || "ready"}`,
          });
        }
      },
    );
  });
}

export const defaultPrinterProbe: PrinterProbe = async (printer) =>
  printer.transport === "TCP"
    ? printer.host
      ? probeTcp(printer.host, printer.port ?? 9100)
      : { ok: false, detail: "no printer address configured" }
    : printer.osPrinterName
      ? probeWindows(printer.osPrinterName)
      : { ok: false, detail: "no Windows printer name configured" };

async function runStep(
  step: OnboardingStep,
  deps: OnboardingDependencies,
): Promise<Omit<StepResult, "step">> {
  const { database } = deps;
  switch (step) {
    case "ENROLLED":
      return deps.hasCredential()
        ? { status: "PASSED", detail: "This PC holds its installation credential" }
        : {
            status: "FAILED",
            detail: "Not enrolled: create an installation credential for this branch and enrol",
          };
    case "DATA_DOWNLOADED": {
      const state = () =>
        database.get<{ state: string }>("SELECT state FROM local_installation WHERE id=1")?.state;
      if (state() !== "READY") await deps.bootstrap();
      return state() === "READY"
        ? { status: "PASSED", detail: "The branch's data is on this PC" }
        : { status: "FAILED", detail: "The branch's data did not finish downloading" };
    }
    case "MIGRATION_VERIFIED": {
      const result = await deps.verify();
      return result.ok
        ? { status: "PASSED", detail: "Counts, records and money totals match the cloud" }
        : {
            status: "FAILED",
            detail: `${result.mismatches.length} difference(s) from the cloud; see the migration report`,
          };
    }
    case "CLOUD_CONNECTIVITY": {
      const ms = await deps.pingCloud();
      return { status: "PASSED", detail: `Seramet cloud answered in ${Math.round(ms)} ms` };
    }
    case "PRINTERS": {
      const printers = deps.printers();
      if (!printers.length)
        return {
          status: "WARNING",
          detail: "No printers are set up for this branch; tickets and receipts will not print",
        };
      const probe = deps.probePrinter ?? defaultPrinterProbe;
      const results = await Promise.all(
        printers.map(async (printer) => ({ printer, ...(await probe(printer)) })),
      );
      const failed = results.filter((result) => !result.ok);
      return failed.length
        ? {
            // A printer that is off or belongs to another PC must not stop a PC connecting:
            // no sale depends on it, and each print reports its own outcome.
            status: "WARNING",
            detail: failed.map((result) => `${result.printer.name}: ${result.detail}`).join("; "),
          }
        : { status: "PASSED", detail: `${results.length} printer(s) reachable` };
    }
    case "BACKUP": {
      const backup = await deps.backup();
      return { status: "PASSED", detail: `Backup ${backup.id} taken and checked` };
    }
    case "READINESS": {
      const readiness = assessReadiness(database);
      return readiness.ready
        ? { status: "PASSED", detail: "Every readiness check passed" }
        : {
            status: "FAILED",
            detail: readiness.checks
              .filter((check) => !check.ok)
              .map((check) => check.detail)
              .join("; "),
          };
    }
  }
}

/** Runs onboarding from the first unfinished step; stops at the first failure. */
export async function runOnboarding(deps: OnboardingDependencies) {
  const clock = deps.now ?? (() => new Date());
  const before = onboardingState(deps.database);
  const results: StepResult[] = [];
  for (const step of onboardingSteps) {
    const previous = before.steps.find((entry) => entry.step === step);
    if (previous?.status === "PASSED" && !ALWAYS_RERUN.has(step)) {
      results.push({ step, status: "PASSED", detail: previous.detail });
      continue;
    }
    const started = clock().toISOString();
    let outcome: Omit<StepResult, "step">;
    try {
      outcome = await runStep(step, deps);
    } catch (error) {
      outcome = { status: "FAILED", detail: (error as Error).message.slice(0, 500) };
    }
    record(deps.database, { step, ...outcome, started, finished: clock().toISOString() });
    results.push({ step, ...outcome });
    if (outcome.status === "FAILED") break;
  }
  return { ...onboardingState(deps.database), results };
}
