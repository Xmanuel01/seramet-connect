import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { RAW_SPOOL_TYPE, sendWindowsRaw } from "./transports.mjs";

// Prints one queued file per line of input: "<id> <base64 printer name> <base64 file path>", and
// answers "<id> <code>": 0 spooled, 2 nothing reached the spooler, 1 unknown. Names and paths
// arrive as data and are never evaluated. It ends when the bridge does, because its input closes.
const RESIDENT_SCRIPT = `$ErrorActionPreference = 'Stop'
${RAW_SPOOL_TYPE}
$utf8 = [Text.Encoding]::UTF8
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $part = $line.Split(' ')
  if ($part.Length -ne 3) { continue }
  $code = 1
  try {
    $name = $utf8.GetString([Convert]::FromBase64String($part[1]))
    $file = $utf8.GetString([Convert]::FromBase64String($part[2]))
    $code = [SerametRawSpool]::Send($name, [IO.File]::ReadAllBytes($file))
  } catch { $code = 1 }
  [Console]::Out.WriteLine($part[0] + ' ' + $code)
  [Console]::Out.Flush()
}`;

const base64 = (value) => Buffer.from(String(value), "utf8").toString("base64");
const result = (stage, code) => ({ stage, code, printerStatus: "UNKNOWN" });

/**
 * Keeps one spooler helper running, so a slip no longer waits for PowerShell to start and compile
 * it. A job goes to the one-shot path only while it has certainly not been given to the helper.
 * Once given, a missing answer is UNCERTAIN and is never sent again: it may have printed.
 */
export function createRawSpooler({
  start = () =>
    spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", RESIDENT_SCRIPT], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    }),
  oneShot = sendWindowsRaw,
  readyMs = 30_000,
  answerMs = 30_000,
  busyMs = 1_000,
  retryMs = 600_000,
} = {}) {
  let helper = null;
  let sequence = 0;
  let closed = false;
  let retryAt = 0;

  const launch = () => {
    const current = { ready: null, alive: true, started: false, waiting: null };
    let settleReady;
    current.ready = new Promise((resolve) => (settleReady = resolve));
    const end = () => {
      if (!current.alive) return;
      current.alive = false;
      clearTimeout(readyTimer);
      // A PC that doesn't allow the helper keeps the one-shot path, without trying every slip.
      if (!current.started) retryAt = Date.now() + retryMs;
      if (helper === current) helper = null;
      settleReady(false);
      current.waiting?.finish(result("UNCERTAIN", "SPOOL_SUBMISSION_UNCONFIRMED"));
    };
    current.stop = () => {
      end();
      child?.kill();
    };
    const readyTimer = setTimeout(() => current.stop(), readyMs);
    readyTimer.unref?.();
    let child;
    try {
      child = start();
    } catch {
      end();
      return current;
    }
    child.on("error", end);
    // "close", not "exit": an answer already written is still read.
    child.on("close", end);
    child.stdin.on("error", end);
    createInterface({ input: child.stdout }).on("line", (text) => {
      const line = text.trim();
      if (line === "READY") {
        clearTimeout(readyTimer);
        current.started = true;
        return settleReady(current.alive);
      }
      const [id, code] = line.split(" ");
      if (!current.waiting || current.waiting.id !== id) return;
      current.waiting.finish(
        code === "0"
          ? result("SPOOL_ACCEPTED", "SPOOL_SUBMITTED")
          : code === "2"
            ? result("NOT_SENT", "RAW_SPOOL_UNAVAILABLE")
            : result("UNCERTAIN", "SPOOL_SUBMISSION_UNCONFIRMED"),
      );
    });
    current.write = (line) => child.stdin.write(line);
    return current;
  };

  const warm = () => {
    if (closed || (!helper && Date.now() < retryAt)) return null;
    helper ??= launch();
    return helper;
  };

  return {
    warm() {
      warm();
    },
    async send(filePath, target) {
      if (target.transport !== "WINDOWS" || !target.osPrinterName?.trim())
        throw new Error("INVALID_OS_PRINTER");
      const current = warm();
      if (!current || !(await current.ready)) return oneShot(filePath, target);
      // Another printer's slow driver must not hold this slip up for long.
      const deadline = Date.now() + busyMs;
      while (current.waiting && Date.now() < deadline) {
        let timer;
        await Promise.race([
          current.waiting.done,
          new Promise((resolve) => (timer = setTimeout(resolve, deadline - Date.now()))),
        ]);
        clearTimeout(timer);
      }
      if (!current.alive || current.waiting) return oneShot(filePath, target);
      const id = String((sequence += 1));
      return new Promise((resolve) => {
        let release;
        const done = new Promise((next) => (release = next));
        const timer = setTimeout(() => current.stop(), answerMs);
        current.waiting = {
          id,
          done,
          finish(outcome) {
            clearTimeout(timer);
            current.waiting = null;
            release();
            resolve(outcome);
          },
        };
        current.write(`${id} ${base64(target.osPrinterName)} ${base64(filePath)}\n`);
      });
    },
    close() {
      closed = true;
      helper?.stop();
    },
  };
}
