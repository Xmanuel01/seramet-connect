import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRawSpooler } from "./raw-spooler.mjs";
import { sendWindowsRaw } from "./transports.mjs";

const target = { transport: "WINDOWS", osPrinterName: "Kitchen's printer; Remove-Item" };

function harness(options = {}) {
  const helpers = [];
  const oneShots = [];
  const spooler = createRawSpooler({
    start: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.lines = [];
      child.stdin.on("data", (data) => child.lines.push(...String(data).trim().split("\n")));
      child.kill = () => child.emit("close");
      child.say = (line) => child.stdout.write(`${line}\r\n`);
      helpers.push(child);
      return child;
    },
    oneShot: async (file) => {
      oneShots.push(file);
      return { stage: "SPOOL_ACCEPTED", code: "ONE_SHOT", printerStatus: "UNKNOWN" };
    },
    ...options,
  });
  return { spooler, helpers, oneShots };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

test("one helper prints every slip, and names travel only as data", async () => {
  const { spooler, helpers, oneShots } = harness();
  spooler.warm();
  helpers[0].say("READY");
  for (const [code, stage] of [
    ["0", "SPOOL_ACCEPTED"],
    ["2", "NOT_SENT"],
    ["1", "UNCERTAIN"],
  ]) {
    const sent = spooler.send("C:\\spool\\a b.bin", target);
    await settle();
    const [id, name, file] = helpers[0].lines.at(-1).split(" ");
    assert.equal(Buffer.from(name, "base64").toString(), target.osPrinterName);
    assert.equal(Buffer.from(file, "base64").toString(), "C:\\spool\\a b.bin");
    helpers[0].say(`${id} ${code}`);
    assert.equal((await sent).stage, stage);
  }
  assert.equal(helpers.length, 1);
  assert.deepEqual(oneShots, []);
});

test("slips given together go to the helper one at a time", async () => {
  const { spooler, helpers, oneShots } = harness();
  const sends = ["a", "b", "c"].map((file) => spooler.send(file, target));
  helpers[0].say("READY");
  for (let n = 1; n <= 3; n += 1) {
    await settle();
    assert.equal(helpers[0].lines.length, n);
    helpers[0].say(`${helpers[0].lines.at(-1).split(" ")[0]} 0`);
  }
  assert.ok((await Promise.all(sends)).every((sent) => sent.code === "SPOOL_SUBMITTED"));
  assert.deepEqual(oneShots, []);
});

test("a slip already given to the helper is uncertain and never sent again", async () => {
  const lost = harness();
  const first = lost.spooler.send("a", target);
  lost.helpers[0].say("READY");
  await settle();
  lost.helpers[0].emit("close");
  assert.equal((await first).stage, "UNCERTAIN");
  assert.deepEqual(lost.oneShots, []);

  const silent = harness({ answerMs: 20 });
  const second = silent.spooler.send("a", target);
  silent.helpers[0].say("READY");
  assert.equal((await second).stage, "UNCERTAIN");
  assert.deepEqual(silent.oneShots, []);
  // The next slip gets a fresh helper.
  const third = silent.spooler.send("b", target);
  silent.helpers[1].say("READY");
  await settle();
  silent.helpers[1].say(`${silent.helpers[1].lines[0].split(" ")[0]} 0`);
  assert.equal((await third).stage, "SPOOL_ACCEPTED");
});

test("a PC that refuses the helper, or a busy helper, still prints the old way", async () => {
  const refused = harness();
  const first = refused.spooler.send("a", target);
  refused.helpers[0].emit("error", new Error("blocked by policy"));
  assert.equal((await first).code, "ONE_SHOT");
  assert.equal((await refused.spooler.send("b", target)).code, "ONE_SHOT");
  assert.equal(refused.helpers.length, 1);

  const busy = harness({ busyMs: 20 });
  const slow = busy.spooler.send("a", target);
  busy.helpers[0].say("READY");
  await settle();
  assert.equal((await busy.spooler.send("b", target)).code, "ONE_SHOT");
  busy.helpers[0].say(`${busy.helpers[0].lines[0].split(" ")[0]} 0`);
  assert.equal((await slow).stage, "SPOOL_ACCEPTED");
  assert.deepEqual(busy.oneShots, ["b"]);
});

// A real Windows print queue that writes to a file. CI only: it adds and removes a printer.
test(
  "prints exact bytes through a real Windows queue, faster than one helper per slip",
  { skip: process.platform !== "win32" || process.env.CI !== "true" },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "seramet-spool-"));
    const name = "Seramet CI's printer";
    const quoted = (value) => `'${value.replace(/'/g, "''")}'`;
    const powershell = (script) =>
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        stdio: "pipe",
      });
    // Paused, so each job stays in the spooler exactly as it was handed over.
    powershell(
      `$ErrorActionPreference='Stop'; Start-Service Spooler; Add-PrinterDriver -Name 'Generic / Text Only'; ` +
        `Add-Printer -Name ${quoted(name)} -DriverName 'Generic / Text Only' -PortName 'LPT1:'; ` +
        `$printer = Get-CimInstance Win32_Printer | Where-Object Name -eq ${quoted(name)}; ` +
        `if ((Invoke-CimMethod -InputObject $printer -MethodName Pause).ReturnValue -ne 0) { throw 'Not paused' }`,
    );
    const spooler = createRawSpooler();
    t.after(() => {
      spooler.close();
      powershell(
        `Get-PrintJob -PrinterName ${quoted(name)} | Remove-PrintJob; Remove-Printer -Name ${quoted(name)}`,
      );
      rmSync(directory, { recursive: true, force: true });
    });
    const printer = { transport: "WINDOWS", osPrinterName: name };
    const file = join(directory, "slip.bin");
    const slip = Buffer.concat([
      Buffer.from([0x1b, 0x40]),
      Buffer.from("SERAMET CI SLIP\n".repeat(40)),
      Buffer.from([0x1d, 0x56, 0]),
    ]);
    writeFileSync(file, slip);
    const time = async (send) => {
      const started = performance.now();
      const sent = await send();
      assert.equal(sent.stage, "SPOOL_ACCEPTED");
      return Math.round(performance.now() - started);
    };
    const before = [];
    for (let n = 0; n < 3; n += 1) before.push(await time(() => sendWindowsRaw(file, printer)));
    const first = await time(() => spooler.send(file, printer));
    const after = [];
    for (let n = 0; n < 5; n += 1) after.push(await time(() => spooler.send(file, printer)));
    console.log(`Spool times in ms: per slip ${before}; helper first ${first}, then ${after}`);
    assert.ok(Math.max(...after) < Math.min(...before));
    // Three one-shot slips and six through the helper: each queued once, byte for byte.
    const queue = join(process.env.SystemRoot, "System32", "spool", "PRINTERS");
    const queued = readdirSync(queue).filter((entry) => /\.SPL$/i.test(entry));
    assert.equal(queued.length, 9);
    for (const entry of queued) assert.deepEqual(readFileSync(join(queue, entry)), slip);
    const missing = await spooler.send(file, { transport: "WINDOWS", osPrinterName: "No printer" });
    assert.equal(missing.stage, "NOT_SENT");
  },
);
