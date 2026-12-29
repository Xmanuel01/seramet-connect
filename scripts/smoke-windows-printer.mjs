// Windows only (disposable CI runner): prints through a real Windows printer queue as LOCAL
// SERVICE, the account the installed Seramet service uses, with the same code a receipt goes
// through. The queue writes to a file instead of a USB port, so the bytes can be checked.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { rolldown } from "rolldown";

assert.equal(process.platform, "win32", "Windows only");
assert.equal(process.env.CI, "true", "Disposable CI runner only");
const folder = join(process.env.ProgramData, "SerametPrinterSmoke");
const printer = "Seramet USB Test 'Till' Printer";
const task = "SerametPrinterSmoke";
const paper = join(folder, "paper.prn");
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });

const bundle = await rolldown({
  input: "scripts/windows-printer-child.ts",
  platform: "node",
  resolve: { alias: { "@": resolve("src") } },
  external: [/^node:/],
});
await bundle.write({ file: join(folder, "child.mjs"), format: "esm", codeSplitting: false });
await bundle.close();

const env = {
  ...process.env,
  SMOKE_FOLDER: folder,
  SMOKE_PRINTER: printer,
  SMOKE_PAPER: paper,
  SMOKE_TASK: task,
  SMOKE_NODE: process.execPath,
};
const powershell = (script) =>
  execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${script}`],
    { env, encoding: "utf8", timeout: 120_000 },
  ).trim();

try {
  powershell(`
    icacls $env:SMOKE_FOLDER /grant '*S-1-5-19:(OI)(CI)M' | Out-Null
    Set-Service Spooler -StartupType Manual
    Start-Service Spooler
    Add-PrinterDriver -Name 'Generic / Text Only'
    Add-PrinterPort -Name $env:SMOKE_PAPER
    Add-Printer -Name $env:SMOKE_PRINTER -DriverName 'Generic / Text Only' -PortName $env:SMOKE_PAPER
    $arguments = '"{0}\\child.mjs" "{0}" "{1}"' -f $env:SMOKE_FOLDER, $env:SMOKE_PRINTER
    $action = New-ScheduledTaskAction -Execute $env:SMOKE_NODE -Argument $arguments
    $who = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\\LOCAL SERVICE' -LogonType ServiceAccount -RunLevel Limited
    Register-ScheduledTask -TaskName $env:SMOKE_TASK -Action $action -Principal $who | Out-Null
    Start-ScheduledTask -TaskName $env:SMOKE_TASK`);
  const answer = join(folder, "result.json");
  const until = Date.now() + 120_000;
  while (!existsSync(answer) && Date.now() < until)
    await new Promise((done) => setTimeout(done, 500));
  assert.ok(existsSync(answer), "the service account did not answer");
  await new Promise((done) => setTimeout(done, 3_000)); // the spooler writes the page
  const result = JSON.parse(readFileSync(answer, "utf8"));
  console.log(JSON.stringify(result, null, 2));
  assert.match(result.account, /local service/i);
  assert.equal(result.probe?.ok, true, "finds the printer by its Windows name");
  assert.equal(result.missingProbe?.ok, false, "says when Windows has no such printer");
  assert.equal(result.missing?.stage, "NOT_SENT");
  assert.equal(result.print?.stage, "SPOOL_ACCEPTED");
  for (const slip of ["first", "second"]) assert.equal(result[slip]?.stage, "SPOOL_ACCEPTED", slip);
  assert.equal(result.helperMissing?.stage, "NOT_SENT");
  assert.ok(
    result.second.ms < 1_000,
    `a later slip is handed over at once (${result.second.ms} ms)`,
  );
  assert.ok(readFileSync(paper).includes("HELPER SLIP TWO"), "the helper's slip was printed");
  const bytes = readFileSync(join(folder, "one-shot.prn"));
  assert.ok(bytes.includes("SERAMET PRINTER CHECK"), "the text reached the printer's port");
  assert.ok(
    bytes.includes(Buffer.from([0x1d, 0x56])),
    "with the receipt printer's own cut command",
  );
  console.log(`PASS: ${bytes.length} bytes printed as ${result.account}`);
} finally {
  powershell(`
    Unregister-ScheduledTask -TaskName $env:SMOKE_TASK -Confirm:$false -ErrorAction SilentlyContinue
    Remove-Printer -Name $env:SMOKE_PRINTER -ErrorAction SilentlyContinue`);
}
