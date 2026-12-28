// Builds the Seramet installer for 64-bit Windows (hybrid Phase 5):
//   .seramet/windows-installer/Seramet-<version>.exe (+ .sha256, BUILD.json)
// docs/hybrid/phase-5/WINDOWS_INSTALLER.md
//
// Steps: bundle the runtime (CommonJS, one file) -> Node single executable application
// (SerametRuntime.exe, embeds Node and its built-in SQLite) -> SerametPrintBridge.exe (existing
// printer service) -> Seramet.exe (the app window) -> stage with migrations, scripts and BUILD.json (SHA-256 of every file) ->
// sign executables -> NSIS installer -> sign installer -> checksum.
//
// Signing happens only when signing credentials are present (scripts/sign-windows.mjs). Without
// them BUILD.json says "signed": false. Nothing is
// ever signed with a temporary or self-made identity.
//
// Usage on Windows with Node 24 and NSIS 3 (makensis on PATH):
//   node scripts/build-windows-installer.mjs
// Anywhere (no executables, for tests and review):
//   node scripts/build-windows-installer.mjs --stage-only
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { rolldown } from "rolldown";
import { buildWindowsApp } from "./build-windows-app.mjs";
import { signFiles, signingConfigured } from "./sign-windows.mjs";

const stageOnly = process.argv.includes("--stage-only");
if (!stageOnly && process.platform !== "win32")
  throw new Error("Build the Windows installer on Windows (or pass --stage-only).");

const root = resolve(".");
const out = resolve(".seramet/windows-installer");
const stage = join(out, "stage");
const work = join(out, "work");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(stage, "migrations"), { recursive: true });
mkdirSync(work, { recursive: true });

const version = /LOCAL_RUNTIME_VERSION = "([^"]+)"/.exec(
  readFileSync("src/local-runtime/config.ts", "utf8"),
)?.[1];
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Runtime version not found");

// 1. One CommonJS file for the single executable application.
const bundlePath = join(work, "runtime.cjs");
const bundle = await rolldown({
  input: "src/local-runtime/sea-entry.ts",
  platform: "node",
  resolve: { alias: { "@": resolve(root, "src") } },
  external: [/^node:/],
  transform: { define: { "import.meta.env.DEV": "false", "import.meta.env.PROD": "true" } },
  treeshake: true,
});
await bundle.write({ file: bundlePath, format: "cjs", codeSplitting: false });
await bundle.close();

// 2. Migrations the runtime applies to its SQLite database (the same list as the cloud's tests).
const migrationList =
  readFileSync("src/server/database/sqlite-test-adapter.ts", "utf8").match(
    /"\d{4}_[a-z0-9_]+\.sql"/g,
  ) ?? [];
for (const quoted of migrationList) {
  const file = quoted.slice(1, -1);
  copyFileSync(join("migrations", file), join(stage, "migrations", file));
}
for (const file of [
  "configure-runtime.ps1",
  "remove-runtime.ps1",
  "print-bridge.ps1",
  "seramet.ico",
])
  copyFileSync(join("installer", "windows", file), join(stage, file));
copyFileSync(
  join("local-runtime", "runtime.config.example.json"),
  join(stage, "runtime.config.example.json"),
);

const peHeader = (image) => {
  const pe = image.readUInt32LE(0x3c);
  if (image.toString("latin1", pe, pe + 4) !== "PE\0\0") throw new Error("Not a PE image");
  if (image.readUInt16LE(pe + 24) !== 0x20b) throw new Error("Expected a 64-bit PE image");
  return pe;
};

if (!stageOnly) {
  // 3. SerametRuntime.exe: node.exe with the bundle injected (Node SEA), as the print bridge is built.
  const blobPath = join(work, "sea-prep.blob");
  const exePath = join(stage, "SerametRuntime.exe");
  writeFileSync(
    join(work, "sea-config.json"),
    JSON.stringify({
      main: bundlePath,
      output: blobPath,
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
      useSnapshot: false,
    }),
  );
  execFileSync(process.execPath, ["--experimental-sea-config", join(work, "sea-config.json")], {
    stdio: "inherit",
  });
  copyFileSync(process.execPath, exePath);
  {
    // Injection invalidates node.exe's own signature; remove it cleanly first.
    const image = readFileSync(exePath);
    const security = peHeader(image) + 24 + 112 + 4 * 8;
    const offset = image.readUInt32LE(security);
    const size = image.readUInt32LE(security + 4);
    if (size) {
      if (offset + size !== image.length) throw new Error("Unexpected certificate table position");
      image.writeUInt32LE(0, security);
      image.writeUInt32LE(0, security + 4);
      writeFileSync(exePath, image.subarray(0, offset));
    }
  }
  execFileSync(
    "npx",
    [
      "--yes",
      "postject@1.0.0-alpha.6",
      exePath,
      "NODE_SEA_BLOB",
      blobPath,
      "--sentinel-fuse",
      "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
    ],
    { stdio: "inherit", shell: true },
  );
  // 4. The existing printer service, built by its own script.
  execFileSync(process.execPath, ["scripts/build-print-bridge-exe.mjs"], { stdio: "inherit" });
  copyFileSync(
    resolve(".seramet/print-bridge/SerametPrintBridge.exe"),
    join(stage, "SerametPrintBridge.exe"),
  );
  // 4b. Seramet in its own window.
  await buildWindowsApp({ stage, work, version });
}

// 5. Sign the executables before they are hashed and packed.
const signed = !stageOnly && signingConfigured();
if (signed)
  signFiles(
    ["SerametRuntime.exe", "SerametPrintBridge.exe", "Seramet.exe"].map((name) =>
      join(stage, name),
    ),
  );

let commit = null;
try {
  commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
} catch {
  commit = null;
}
const files = [];
const walk = (directory) => {
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) walk(path);
    else files.push(path);
  }
};
walk(stage);
const build = {
  product: "seramet-runtime",
  version,
  commit,
  builtAt: new Date().toISOString(),
  node: process.version,
  signed,
  files: files.map((path) => ({
    path: path.slice(stage.length + 1).replaceAll("\\", "/"),
    bytes: statSync(path).size,
    sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
  })),
};
writeFileSync(join(stage, "BUILD.json"), JSON.stringify(build, null, 2));
if (stageOnly) {
  process.stdout.write(`Staged ${stage} (${files.length} files, version ${version})\n`);
  process.exit(0);
}

// 6. The installer.
const name = `Seramet-${version}.exe`;
const installer = join(out, name);
execFileSync(
  existsSync("C:\\Program Files (x86)\\NSIS\\makensis.exe")
    ? "C:\\Program Files (x86)\\NSIS\\makensis.exe"
    : "makensis",
  [
    "/V3",
    `/DVERSION=${version}`,
    `/DSTAGE=${stage}`,
    `/DOUTFILE=${installer}`,
    join("installer", "windows", "seramet.nsi"),
  ],
  { stdio: "inherit" },
);
if (signed) signFiles([installer]);
const digest = createHash("sha256").update(readFileSync(installer)).digest("hex");
writeFileSync(`${installer}.sha256`, `${digest}  ${name}\n`);
writeFileSync(
  join(out, "BUILD.json"),
  JSON.stringify(
    { ...build, installer: { name, sha256: digest, bytes: statSync(installer).size } },
    null,
    2,
  ),
);
process.stdout.write(
  `Built ${installer} (${(statSync(installer).size / 1048576).toFixed(1)} MiB, ${signed ? "signed" : "NOT SIGNED"})\n`,
);
