// Installs, pairs, queries, updates and uninstalls the built bridge on a disposable
// Windows CI runner. All signed requests go to a disposable loopback TLS authority,
// never production. --source runs the same protocol/restart test without Windows.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import assert from "node:assert/strict";
import { BRIDGE_VERSION } from "../local-print-bridge/server.mjs";

const source = process.argv.includes("--source");
if (!source && (process.platform !== "win32" || process.env.CI !== "true"))
  throw new Error("Run the installer smoke on a disposable Windows CI runner.");
const exe = resolve(".seramet/print-bridge/SerametPrintBridge.exe");
const directory = mkdtempSync(join(tmpdir(), "seramet-bridge-smoke-"));
const localAppData = join(directory, "localappdata");
const certificate = join(directory, "authority.crt");
const privateKey = join(directory, "authority.key");
const installed = join(localAppData, "Seramet", "PrintBridge", "SerametPrintBridge.exe");
const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const identity = { bridgeId: "ci-smoke-bridge", tenantId: "ci-tenant", branchId: "ci-branch" };
const signingKey = randomBytes(32).toString("hex");
const token = randomBytes(32).toString("hex");
const reports = [];
let rejectEvents = false;
let consumes = 0;
let wakeAt = 0;
let delayMs = 0;
let wakeSocket;
let child;
let authority;
let env;
let origin;
let base;
let failure;
const jobId = "ci-obligation:copy:0";
const code = "RELEASE_CLAIM_FENCED";
const fixtureContent = "CI fixture only — never print";

// Refusal happens before any transport. The server never releases this fixture.
rejectEvents = true;
const payload = Buffer.from(
  JSON.stringify({
    ...identity,
    v: 1,
    id: jobId,
    target: { id: "test-printer", transport: "TCP", host: "127.0.0.1", port: 9 },
    content: fixtureContent,
    profile: { paperWidth: "58mm", encoding: "ascii", cutter: "none", emphasis: true },
    documentType: "FOOD_KOT",
    expiresAt: Date.now() + 60000,
  }),
).toString("base64url");
const authorization = {
  payload,
  signature: createHmac("sha256", signingKey).update(payload).digest("hex"),
};

const delay = (ms) => new Promise((res) => setTimeout(res, ms));
async function until(predicate, description, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  do {
    if (failure) throw failure;
    if (await predicate()) return;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error("Timed out: " + description);
}
const runExe = (path, args) =>
  new Promise((res, reject) =>
    execFile(path, args, { env, timeout: 60000 }, (error) => (error ? reject(error) : res())),
  );
const call = (path, init = {}) =>
  fetch(base + path, {
    ...init,
    signal: AbortSignal.timeout(8000),
    headers: { Origin: origin, ...init.headers },
  });
const autoStart = () => {
  try {
    return execFileSync("reg.exe", ["query", runKey, "/v", "SerametPrintBridge"], {
      encoding: "utf8",
    });
  } catch {
    return "";
  }
};
async function stopSource() {
  if (!child) return;
  const previous = child;
  child = undefined;
  if (previous.exitCode === null && previous.signalCode === null) {
    const exited = once(previous, "exit");
    // Abrupt stop simulates a Windows updater killing the installed process.
    previous.kill("SIGKILL");
    await exited;
  }
}
async function startSource() {
  const program = `
    import { startBridgeService } from "./local-print-bridge/service.mjs";
    const bridge = await startBridgeService(JSON.parse(process.argv[1]));
    await bridge.listen();
    console.log(JSON.stringify({port: bridge.server.address().port}));
  `;
  child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      program,
      JSON.stringify({
        configPath: join(directory, "source", "config.json"),
        dataDir: join(directory, "source", "data"),
        port: 0,
        pairingOrigins: [origin],
      }),
    ],
    { env, stdio: ["ignore", "pipe", "inherit"] },
  );
  const processStarted = child;
  const info = await new Promise((res, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error("Source bridge startup timeout")), 8000);
    processStarted.once("error", (e) => {
      clearTimeout(timeout);
      reject(e);
    });
    processStarted.once("exit", (n) => {
      clearTimeout(timeout);
      reject(new Error("Bridge exited " + n));
    });
    processStarted.stdout.on("data", (chunk) => {
      output += chunk;
      if (!output.includes("\n")) return;
      clearTimeout(timeout);
      try {
        res(JSON.parse(output.trim().split("\n")[0]));
      } catch (e) {
        reject(e);
      }
    });
  });
  base = "http://127.0.0.1:" + info.port;
}

try {
  // Node trust is extended only in the subprocess; certificate/hostname validation
  // remains enabled. No external endpoint, real restaurant, or real printer used.
  execFileSync(
    process.platform === "win32" ? "C:/Program Files/Git/usr/bin/openssl.exe" : "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-keyout",
      privateKey,
      "-out",
      certificate,
    ],
    { windowsHide: true, stdio: "ignore" },
  );
  authority = createServer(
    {
      key: readFileSync(privateKey),
      cert: readFileSync(certificate),
    },
    async (req, res) => {
      const reply = (status, body) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      try {
        if (req.url === "/api/seramet/health/live") return reply(200, { ok: true });
        const parts = [];
        for await (const part of req) parts.push(part);
        const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
        if (req.url === "/api/seramet/printing/consume") {
          consumes++;
          delayMs = performance.now() - wakeAt;
          assert.ok(body.authorization);
          return reply(409, { code });
        }
        assert.equal(req.url, "/api/seramet/printing/bridge-report");
        assert.equal(req.method, "POST");
        assert.equal(
          body.signature,
          createHmac("sha256", signingKey)
            .update("seramet-bridge-report-v1:" + body.payload)
            .digest("hex"),
        );
        const report = JSON.parse(body.payload);
        for (const [key, value] of Object.entries(identity)) assert.equal(report[key], value);
        assert.equal(report.version, BRIDGE_VERSION);
        assert.ok(Math.abs(Date.now() - report.sentAt) < 120_000);
        assert.ok(Array.isArray(report.events));
        assert.ok(!body.payload.includes(fixtureContent) && !body.payload.includes(signingKey));
        reports.push(report);
        if (rejectEvents && report.events.length)
          return reply(503, { error: "temporary test outage" });
        assert.equal(report.pull, true);
        return reply(200, {
          accepted: report.events.map((event) => event.id),
          work: wakeAt && !consumes ? [{ authorization }] : [],
        });
      } catch (error) {
        failure = error;
        reply(400, { error: "invalid fixture request" });
      }
    },
  );
  authority.on("upgrade", (req, socket) => {
    const url = new URL(req.url, "https://localhost");
    assert.equal(url.pathname, "/api/seramet/printing/wake");
    const payload = url.searchParams.get("payload");
    assert.equal(
      url.searchParams.get("signature"),
      createHmac("sha256", signingKey)
        .update("seramet-print-wake-v1:" + payload)
        .digest("hex"),
    );
    const accept = createHash("sha1")
      .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
        accept +
        "\r\n\r\n",
    );
    socket.on("error", () => socket.destroy());
    socket.on("data", (data) => {
      if ((data[0] & 15) === 8) socket.end(Buffer.from([136, 0]));
    });
    wakeSocket = socket;
  });
  await new Promise((res) => authority.listen(0, "127.0.0.1", res));
  origin = "https://127.0.0.1:" + authority.address().port;
  env = {
    ...process.env,
    LOCALAPPDATA: localAppData,
    SERAMET_BRIDGE_PAIRING_ORIGINS: origin,
    NODE_EXTRA_CA_CERTS: certificate,
    NODE_TLS_REJECT_UNAUTHORIZED: "1",
  };
  if (source) await startSource();
  else {
    base = "http://127.0.0.1:48777";
    await runExe(exe, ["--silent"]);
    assert.ok(existsSync(installed), "installed exe");
    assert.match(autoStart(), /SerametPrintBridge\.exe" --service/);
  }
  const health = await (await call("/health")).json();
  assert.equal(health.paired, false);
  assert.equal(health.version, BRIDGE_VERSION);
  assert.equal(
    (await call("/health", { headers: { Origin: "https://evil.example" } })).status,
    403,
  );

  const pair = await call("/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...identity,
      signingKey,
      token,
      authorizationEndpoint: origin + "/api/seramet/printing/consume",
    }),
  });
  assert.equal(pair.status, 200);
  await until(() => reports.some((r) => r.events.length === 0), "signed startup heartbeat");
  console.log(
    "PASS installed version, branch-bound authenticated startup heartbeat:",
    BRIDGE_VERSION,
  );
  if (!source) {
    const printers = await call("/printers", { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(printers.status, 200);
    console.log("Printers visible to the bridge:", (await printers.json()).printers.length);
  }

  await until(() => wakeSocket, "signed print subscription");
  wakeAt = performance.now();
  wakeSocket.write(Buffer.from([129, 5, ...Buffer.from("print")]));
  await until(() => consumes === 1, "browser-free work delivery");
  console.log("Signal to reservation request (ms)", delayMs);
  assert.ok(delayMs < 1000);
  console.log("PASS background bridge fetched and attempted a signed ticket without a POS page");
  const submit = () =>
    call("/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ authorization }),
    });
  assert.equal((await submit()).status, 202);
  assert.equal((await submit()).status, 202);
  const refusedEvents = () =>
    reports
      .flatMap((r) => r.events)
      .filter((e) => e.jobId === jobId && e.stage === "UNCERTAIN" && e.code === code);
  await until(
    () => refusedEvents().length > 0,
    "structured refusal reached unavailable report authority",
  );
  const event = refusedEvents()[0];
  assert.equal(event.version, BRIDGE_VERSION);
  assert.equal(consumes, 1, "repeated job must not consume twice");
  console.log(
    "PASS duplicate submission did not reserve twice; structured refusal reached report authority",
  );

  // A report response was refused. Restart/update the service and observe the
  // very same durable diagnostic ID replayed, without submitting another job.
  rejectEvents = false;
  const reportCount = reports.length;
  if (source) {
    await stopSource();
    await startSource();
  } else {
    await runExe(exe, ["--silent"]);
  }
  await until(
    () =>
      reports
        .slice(reportCount)
        .some((r) => r.events.some((e) => e.id === event.id && e.code === code)),
    "diagnostic replay after restart",
  );
  const updated = await (await call("/health")).json();
  assert.equal(updated.bridgeId, identity.bridgeId);
  assert.equal(updated.version, BRIDGE_VERSION);
  assert.equal(consumes, 1, "restart must not consume a refused job again");
  const repeat = await submit();
  assert.equal(repeat.status, 202);
  assert.equal((await repeat.json()).stage, "UNCERTAIN");
  assert.equal(consumes, 1, "persisted duplicate must not consume after restart");
  console.log(
    "PASS preserved pairing and version; unacknowledged diagnostic replayed after restart",
  );
  if (!source) {
    await runExe(installed, ["--uninstall", "--silent"]);
    assert.equal(autoStart(), "");
    await delay(2000);
    await assert.rejects(call("/health"));
    console.log("Print bridge install, pair, update and uninstall passed");
  }
} finally {
  if (source) await stopSource();
  else if (env && existsSync(installed) && autoStart()) {
    await runExe(installed, ["--uninstall", "--silent"]).catch(() => undefined);
  }
  if (authority) {
    authority.closeAllConnections();
    await new Promise((res) => authority.close(res));
  }
  // On Windows uninstall may still be deleting its own executable.
  if (source) rmSync(directory, { recursive: true, force: true });
}
