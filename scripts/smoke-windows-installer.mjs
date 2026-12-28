// Installs, checks, upgrades, repairs and uninstalls the built Seramet runtime installer on a
// disposable Windows CI runner (docs/hybrid/phase-5/WINDOWS_INSTALLER.md#automated-checks).
// It registers a start-up task, writes HKLM keys and firewall rules, so CI only.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

if (process.platform !== "win32" || process.env.CI !== "true")
  throw new Error("Run the installer smoke test on a disposable Windows CI runner.");

const out = resolve(".seramet/windows-installer");
const installer = readdirSync(out).find((name) => /^Seramet-.*\.exe$/.test(name));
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

const newVersion = JSON.parse(readFileSync(join(out, "BUILD.json"), "utf8")).version;
const iconFolders = ["CommonDesktopDirectory", "CommonPrograms"].map((folder) =>
  powershell(`[Environment]::GetFolderPath('${folder}')`),
);
const icons = iconFolders.map((folder) => join(folder, "Seramet.lnk"));
// Versions before 0.5.4 made these web links instead.
const oldIcons = iconFolders.map((folder) => join(folder, "Seramet.url"));
const app = join(appDir, "Seramet.exe");
const appsOpen = () =>
  Number(powershell("@(Get-Process -Name Seramet -ErrorAction SilentlyContinue).Count"));
/** What a person would see in the Seramet window, with a picture; presses a button by its name. */
const lookAtApp = (picture, press = "") => {
  const seen = run("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    resolve("scripts/smoke-windows-app.ps1"),
    "-Picture",
    join(out, "screenshots", picture),
    ...(press ? ["-Press", press] : []),
  ]);
  if (seen.stderr) console.log(seen.stderr);
  console.log(seen.stdout.split(/\r?\n/).find((line) => line.startsWith("PICTURE ")) ?? "");
  try {
    return JSON.parse(seen.stdout.trim().split(/\r?\n/).at(-1));
  } catch {
    return { open: false, title: "", names: [], pressed: false };
  }
};
/** The page inside the app: where it is, and whether it can reach the hub on this PC. */
async function pageInApp(address) {
  let target;
  for (let attempt = 0; attempt < 30 && !target; attempt++) {
    try {
      const targets = await (await fetch("http://127.0.0.1:9333/json/list")).json();
      target = targets.find((item) => item.type === "page" && item.url.startsWith(address));
    } catch {
      // not yet
    }
    if (!target) await sleep(1_000);
  }
  if (!target) return null;
  await sleep(5_000);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, failed) => {
    socket.onopen = done;
    socket.onerror = () => failed(new Error("The app's page did not answer"));
  });
  const answer = new Promise((done) => {
    socket.onmessage = (event) => done(JSON.parse(event.data));
  });
  socket.send(
    JSON.stringify({
      id: 1,
      method: "Runtime.evaluate",
      params: {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => ({
          url: location.href,
          title: document.title,
          inApp: Boolean(window.chrome && window.chrome.webview),
          hub: await fetch("http://127.0.0.1:47821/local/v1/health").then((r) => r.json()).then((h) => h.service, (e) => String(e)),
        }))()`,
      },
    }),
  );
  const page = (await answer).result?.result?.value ?? null;
  socket.close();
  return page;
}
let result;

// The printer service answers on this port and is running from the installation folder.
const printerServiceRuns = async () => {
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const response = await fetch("http://127.0.0.1:48777/health", {
        headers: { Origin: "https://pos.seramet.co.ke" },
      });
      if (response.ok)
        return (
          powershell(
            "@(Get-Process -Name SerametPrintBridge -ErrorAction SilentlyContinue).Path",
          ) === join(appDir, "SerametPrintBridge.exe")
        );
    } catch {
      // not yet
    }
    await sleep(1_000);
  }
  return false;
};
const installedName = () =>
  powershell(
    "(Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SerametRuntime').DisplayName",
  );

// 0. Upgrade from each version restaurants already have, exactly as published (0.5.0 made no icon).
for (const [published, publishedName] of [
  ["0.5.0", "SerametSetup-0.5.0-UNSIGNED.exe"],
  ["0.5.1", "SerametSetup-0.5.1-UNSIGNED.exe"],
  ["0.5.2", "Seramet-POS-0.5.2.exe"],
]) {
  const download = async (name) => {
    const response = await fetch(
      `https://github.com/Xmanuel01/seramet-connect/releases/download/windows-runtime-v${published}/${name}`,
    );
    assert.ok(response.ok, `download ${name}: ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const oldInstaller = await download(publishedName);
  const expected = (await download(`${publishedName}.sha256`)).toString("utf8").split(/\s/)[0];
  step(
    "published installer matches its checksum",
    createHash("sha256").update(oldInstaller).digest("hex") === expected,
  );
  const oldSetup = join(process.env.RUNNER_TEMP, publishedName);
  writeFileSync(oldSetup, oldInstaller);
  result = run(oldSetup, ["/S", "/ROLE=hub", "/ENV=test"]);
  step(`install of ${published} exits 0`, result.status === 0, `exit ${result.status}`);
  step(`service answers as ${published}`, (await health())?.version === published);
  const oldConfig = readFileSync(config, "utf8");
  // As on a till after its next sign-in: the printer service is running and locks its file.
  spawn(join(appDir, "SerametPrintBridge.exe"), ["--service"], {
    detached: true,
    stdio: "ignore",
  }).unref();
  step("printer service runs before the upgrade", await printerServiceRuns());
  result = run(setup, ["/S"]);
  step(`upgrade from ${published} exits 0`, result.status === 0, `exit ${result.status}`);
  step(`service answers as ${newVersion}`, (await health())?.version === newVersion);
  step(
    "upgrade shows the new name in Installed apps",
    installedName() === "Seramet",
    installedName(),
  );
  result = run(exe, ["verify-install", "--config", config]);
  step("upgrade replaced every file", result.status === 0, result.stdout.slice(0, 200));
  step("printer service runs again after the upgrade", await printerServiceRuns());
  step("upgrade kept the configuration", readFileSync(config, "utf8") === oldConfig);
  step(
    "upgrade backed up the data first",
    readdirSync(join(dataDir, "backups")).some((name) => /\.(srmbak|sqlite)$/.test(name)),
  );
  step(
    "upgrade put the app where the web links were",
    icons.every(existsSync) && !oldIcons.some(existsSync),
  );
  result = uninstallFrom(appDir, ["/S", "/REMOVEDATA=1"]);
  step("uninstall after upgrade exits 0", result.status === 0, `exit ${result.status}`);
  // uninstallFrom runs Uninstall.exe in place, so only that file may still be there.
  const left = existsSync(appDir) ? readdirSync(appDir) : [];
  step(
    "uninstall closed the printer service and removed the program",
    left.every((name) => name === "Uninstall.exe"),
    left.join(","),
  );
  step("clean before the fresh install", !existsSync(dataDir) && !icons.some(existsSync));
}

// 1. Opened by hand (no /S): nobody clicks anything here, so a page that waits would time out.
result = run(setup, ["/ENV=test"]);
step("opened by hand, it installs without a click", result.status === 0, `exit ${result.status}`);
step("Installed apps calls it Seramet", installedName() === "Seramet", installedName());
step("it is this branch's main PC", JSON.parse(readFileSync(config, "utf8")).role === "hub");
step("both icons are called Seramet", icons.every(existsSync));
const onDesktop = powershell(
  "(@([Environment]::GetFolderPath('CommonDesktopDirectory'), [Environment]::GetFolderPath('Desktop')) | Get-ChildItem -Filter 'Seramet*').FullName -join ','",
);
step("one Seramet icon on the desktop", onDesktop === icons[0], onDesktop);
step("service answers without a click", (await health())?.version === newVersion);

// The installer opened the app itself. Its first start asks how Seramet should work on this PC.
const firstStart = lookAtApp("first-start.png");
step(
  "the installer opens the Seramet app, which asks before pinning",
  firstStart.open &&
    firstStart.title === "Seramet" &&
    firstStart.names.some((name) => /pin(?: it)? to the taskbar$/i.test(name)) &&
    ["Open when I sign in to Windows", "Allow location", "Open Seramet"].every((name) =>
      firstStart.names.includes(name),
    ),
  JSON.stringify(firstStart),
);
powershell("Stop-Process -Name Seramet -Force; Start-Sleep -Seconds 2");
// Opened again the way a person does, with a way for this test to look inside the page.
// The runner is an administrator, and the engine then takes such settings only from here.
const enginePolicy =
  "HKLM:\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
powershell(
  `New-Item -Path '${enginePolicy}' -Force | Out-Null; Set-ItemProperty -Path '${enginePolicy}' -Name 'Seramet.exe' -Value '--remote-debugging-port=9333 --remote-allow-origins=*'`,
);
const openApp = () => spawn(app, [], { detached: true, stdio: "ignore" }).unref();
openApp();
step("Open Seramet can be pressed", lookAtApp("first-start-again.png", "Open Seramet").pressed);
const liveAddress = JSON.parse(readFileSync(config, "utf8")).allowedOrigins[0];
const page = await pageInApp(liveAddress);
const opened = lookAtApp("app.png");
if (!page)
  console.log(
    powershell(
      "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | Select-Object -First 1 -ExpandProperty CommandLine; Get-NetTCPConnection -LocalPort 9333 -ErrorAction SilentlyContinue | Format-List LocalAddress,State; exit 0",
    ),
    await fetch("http://127.0.0.1:9333/json/list").then((r) => r.text(), String),
  );
console.log(`In the window: ${opened.names.slice(0, 40).join(" | ")}`);
const appLog = join(process.env.LOCALAPPDATA, "Seramet", "App", "app.log");
console.log(`----- ${appLog}\n${existsSync(appLog) ? readFileSync(appLog, "utf8") : "missing"}`);
step(
  "the app shows Seramet in its own window",
  page?.inApp === true && /Seramet/.test(page.title) && opened.title === "Seramet",
  JSON.stringify(page),
);
step("the app reaches the hub on this PC", page?.hub === "seramet-local-runtime", page?.hub);
const answers = (name) =>
  powershell(
    `[string](Get-ItemProperty 'HKCU:\\Software\\Seramet\\App' -ErrorAction SilentlyContinue).${name}`,
  );
step("the first-start answers are kept", answers("SetUp") === "1" && answers("Location") === "0");
step("Windows was asked to pin it", /Pin to taskbar: /.test(readFileSync(appLog, "utf8")));
openApp();
await sleep(3_000);
step("opening it again uses the same window", appsOpen() === 1, String(appsOpen()));
powershell(`Remove-Item -Path '${enginePolicy}' -Recurse -Force`);
result = run(setup, ["/S"]);
step(
  "an upgrade closes the open app and replaces it",
  result.status === 0 && appsOpen() === 0,
  `exit ${result.status}, open ${appsOpen()}`,
);
result = uninstallFrom(appDir, ["/S", "/REMOVEDATA=1"]);
step(
  "clean after the hands-off install",
  result.status === 0 && !existsSync(dataDir) && !existsSync(app) && answers("SetUp") === "",
);

// 2. Fresh install as a hub with branch devices allowed.
result = run(setup, ["/S", "/ROLE=hub", "/LAN=1", "/ENV=test"]);
step("silent install exits 0", result.status === 0, `exit ${result.status}`);
step("runtime installed", existsSync(exe));
step("configuration written", existsSync(config));
const address = JSON.parse(readFileSync(config, "utf8")).allowedOrigins[0];
for (const icon of icons) {
  const target = powershell(
    `(New-Object -ComObject WScript.Shell).CreateShortcut('${icon}').TargetPath`,
  );
  step(`Seramet icon opens the app: ${icon}`, target === app && existsSync(app), target);
}
step(
  "the app is told which address to open",
  powershell("(Get-ItemProperty 'HKLM:\\Software\\Seramet').AppUrl") === address,
);
step("icon picture installed", existsSync(join(appDir, "seramet.ico")));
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

// 3. Repair (same version again) keeps the configuration and the data.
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

// 4. Uninstall keeping the data, then reinstall over it.
result = uninstallFrom(appDir, ["/S"]);
step("uninstall (keep data) exits 0", result.status === 0, `exit ${result.status}`);
step(
  "task removed",
  powershell(
    "@(Get-ScheduledTask -TaskName 'Seramet Local Runtime' -ErrorAction SilentlyContinue).Count",
  ) === "0",
);
step("Seramet icons removed", !icons.some(existsSync));
step("data kept", existsSync(join(dataDir, "data", "seramet-local.sqlite")));
result = run(setup, ["/S", "/ROLE=hub", "/ENV=test"]);
step("reinstall over kept data exits 0", result.status === 0);
step("service answers after reinstall", (await health())?.service === "seramet-local-runtime");

// 5. Uninstall removing the data (nothing unsent on this runner).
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
