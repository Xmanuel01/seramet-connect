// Installs, checks, upgrades, repairs and uninstalls the built Seramet runtime installer on a
// disposable Windows CI runner (docs/hybrid/phase-5/WINDOWS_INSTALLER.md#automated-checks).
// It registers a start-up task, writes HKLM keys and firewall rules, so CI only.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

if (process.platform !== "win32" || process.env.CI !== "true")
  throw new Error("Run the installer smoke test on a disposable Windows CI runner.");

const out = resolve(".seramet/windows-installer");
const installer = readdirSync(out).find((name) => /^SerametSetup-.*\.exe$/.test(name));
assert.ok(installer, "installer built");
const setup = join(out, installer);
const appDir = join(process.env.ProgramFiles, "Seramet", "Runtime");
const dataDir = join(process.env.ProgramData, "Seramet", "Runtime");
const config = join(dataDir, "runtime.config.json");
const exe = join(appDir, "SerametRuntime.exe");
const results = [];
function diagnose() {
  // What a support person would look at: the install transcript, the runtime log, and a direct
  // run of the configuration script with its own output.
  for (const file of [join(dataDir, "logs", "install.log"), join(dataDir, "logs", "runtime.log")])
    if (existsSync(file)) console.log(`----- ${file}\n${readFileSync(file, "utf8").slice(-8000)}`);
  if (existsSync(join(appDir, "configure-runtime.ps1"))) {
    const direct = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(appDir, "configure-runtime.ps1"),
        "-AppDir",
        appDir,
        "-Role",
        "hub",
        "-Environment",
        "test",
        "-EnableLan",
      ],
      { encoding: "utf8", timeout: 180_000 },
    );
    console.log(
      `----- configure-runtime.ps1 exit ${direct.status}\n${direct.stdout}\n${direct.stderr}`,
    );
  }
  if (existsSync(exe)) {
    const status = spawnSync(exe, ["status", "--config", config], {
      encoding: "utf8",
      timeout: 60_000,
    });
    console.log(
      `----- SerametRuntime.exe status exit ${status.status}\n${status.stdout}\n${status.stderr}`,
    );
  }
}
const step = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
  if (!ok) diagnose();
  assert.ok(ok, name);
};
const run = (file, args) => spawnSync(file, args, { encoding: "utf8", timeout: 300_000 });
// NSIS reads "_?=DIR" only unquoted and last; Node would quote a path with spaces, which makes the
// uninstaller copy itself away and return at once. cmd's start /wait passes the line as written
// and waits for the (GUI) uninstaller to finish.
const uninstallFrom = (directory, args) =>
  spawnSync(
    "cmd.exe",
    [
      "/d",
      "/s",
      "/c",
      `"start "" /wait "${join(directory, "Uninstall.exe")}" ${args.join(" ")} _?=${directory}"`,
    ],
    { encoding: "utf8", timeout: 300_000, windowsVerbatimArguments: true },
  );
const powershell = (command) =>
  execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function health() {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const response = await fetch("http://127.0.0.1:47821/local/v1/health");
      if (response.ok) return await response.json();
    } catch {
      // not yet
    }
    await sleep(2_000);
  }
  return null;
}

// 1. Fresh install as a hub with branch devices allowed.
let result = run(setup, ["/S", "/ROLE=hub", "/LAN=1", "/ENV=test"]);
step("silent install exits 0", result.status === 0, `exit ${result.status}`);
step("runtime installed", existsSync(exe));
step("configuration written", existsSync(config));
const answer = await health();
step(
  "service answers after install",
  answer?.service === "seramet-local-runtime",
  JSON.stringify(answer),
);
step(
  "start-up task registered with restart",
  powershell("(Get-ScheduledTask -TaskName 'Seramet Local Runtime').Settings.RestartCount") ===
    "999",
);
step(
  "firewall rule on Private profile only",
  powershell("(Get-NetFirewallRule -DisplayName 'Seramet hub devices (TCP)').Profile") ===
    "Private",
);
result = run(exe, ["verify-install", "--config", config]);
step("installed files match BUILD.json", result.status === 0, result.stdout.slice(0, 200));
result = run(exe, ["integrity-check", "--config", config]);
step(
  "SQLite integrity check beside the running service",
  result.status === 0 && /"ok": true/.test(result.stdout),
  `${result.stdout}${result.stderr}`.slice(0, 400),
);
result = run(exe, ["pairing-code", "--type", "CASHIER", "--name", "CI till", "--config", config]);
step(
  "pairing code beside the running service",
  result.status === 0 && /"code":/.test(result.stdout),
  `${result.stdout}${result.stderr}`.slice(0, 400),
);
const lanReachable = await new Promise((done) => {
  import("node:tls").then(({ connect }) => {
    const socket = connect({ host: "127.0.0.1", port: 47823, rejectUnauthorized: false }, () => {
      socket.end();
      done(true);
    });
    socket.on("error", () => done(false));
  });
});
step("hub accepts TLS on the branch port", lanReachable === true);

// 2. Repair (same version again) keeps the configuration and the data.
const before = powershell(`(Get-Item '${config}').LastWriteTimeUtc.Ticks`);
result = run(setup, ["/S"]);
step("repair install exits 0", result.status === 0, `exit ${result.status}`);
step(
  "repair kept the configuration",
  powershell(`(Get-Item '${config}').LastWriteTimeUtc.Ticks`) === before,
);
step("service answers after repair", (await health())?.service === "seramet-local-runtime");
step(
  "no unencrypted temporary files left in backups",
  !readdirSync(join(dataDir, "backups")).some((name) => name.includes(".tmp.")),
  readdirSync(join(dataDir, "backups")).join(","),
);
step(
  "pre-upgrade backup taken",
  readdirSync(join(dataDir, "backups")).some(
    (name) => name.endsWith(".srmbak") || name.endsWith(".sqlite"),
  ),
  readdirSync(join(dataDir, "backups")).join(","),
);

// 3. Uninstall keeping the data, then reinstall over it.
result = uninstallFrom(appDir, ["/S"]);
step("uninstall (keep data) exits 0", result.status === 0, `exit ${result.status}`);
step(
  "task removed",
  powershell(
    "@(Get-ScheduledTask -TaskName 'Seramet Local Runtime' -ErrorAction SilentlyContinue).Count",
  ) === "0",
);
step("data kept", existsSync(join(dataDir, "data", "seramet-local.sqlite")));
result = run(setup, ["/S", "/ROLE=hub", "/ENV=test"]);
step("reinstall over kept data exits 0", result.status === 0);
step("service answers after reinstall", (await health())?.service === "seramet-local-runtime");

// 4. Uninstall removing the data (nothing unsent on this runner).
result = uninstallFrom(appDir, ["/S", "/REMOVEDATA=1"]);
step("uninstall (remove data) exits 0", result.status === 0, `exit ${result.status}`);
step("data removed", !existsSync(dataDir));
step(
  "firewall rules removed",
  powershell(
    "@(Get-NetFirewallRule -DisplayName 'Seramet hub devices (TCP)' -ErrorAction SilentlyContinue).Count",
  ) === "0",
);
console.log(
  JSON.stringify({ passed: results.filter((item) => item.ok).length, total: results.length }),
);
