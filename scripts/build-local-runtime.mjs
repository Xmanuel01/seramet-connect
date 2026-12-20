// Builds the hybrid Phase 3 local runtime distribution: .seramet/local-runtime/
//   seramet-runtime.mjs   one ES module bundle (Node 22.16+ x64; Node 24 is what CI embeds)
//   migrations/           the cloud schema files the runtime applies to its SQLite database
//   install-service.ps1   Windows service registration (development and test distribution)
//   uninstall-service.ps1
//   runtime.config.example.json
//   BUILD.json            version, source commit and SHA-256 of every file
// Runs on any OS (no native modules: SQLite is Node's built-in node:sqlite). Usage:
//   node scripts/build-local-runtime.mjs
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { rolldown } from "rolldown";

const root = resolve(".");
const out = resolve(".seramet/local-runtime");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "migrations"), { recursive: true });

const bundle = await rolldown({
  input: "src/local-runtime/main.ts",
  platform: "node",
  resolve: { alias: { "@": resolve(root, "src") } },
  // React and browser-only code must never reach the runtime bundle.
  external: [/^node:/],
  transform: { define: { "import.meta.env.DEV": "false", "import.meta.env.PROD": "true" } },
  treeshake: true,
});
await bundle.write({
  file: join(out, "seramet-runtime.mjs"),
  format: "esm",
  banner: "#!/usr/bin/env node",
  codeSplitting: false,
});
await bundle.close();

const migrationList =
  readFileSync("src/server/database/sqlite-test-adapter.ts", "utf8").match(
    /"\d{4}_[a-z0-9_]+\.sql"/g,
  ) ?? [];
for (const quoted of migrationList) {
  const file = quoted.slice(1, -1);
  copyFileSync(join("migrations", file), join(out, "migrations", file));
}
for (const file of ["install-service.ps1", "uninstall-service.ps1", "runtime.config.example.json"])
  copyFileSync(join("local-runtime", file), join(out, file));

const files = [];
const walk = (directory) => {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) walk(path);
    else files.push(path);
  }
};
walk(out);
let commit = null;
try {
  commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
} catch {
  commit = null;
}
const version = /LOCAL_RUNTIME_VERSION = "([^"]+)"/.exec(
  readFileSync("src/local-runtime/config.ts", "utf8"),
)?.[1];
writeFileSync(
  join(out, "BUILD.json"),
  JSON.stringify(
    {
      product: "seramet-local-runtime",
      version,
      commit,
      builtAt: new Date().toISOString(),
      node: ">=22.16 (x64); CI embeds Node 24",
      files: files.map((path) => ({
        path: path.slice(out.length + 1).replaceAll("\\", "/"),
        bytes: statSync(path).size,
        sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
      })),
    },
    null,
    2,
  ),
);
const size = statSync(join(out, "seramet-runtime.mjs")).size;
process.stdout.write(
  `Built ${out} (bundle ${(size / 1024).toFixed(0)} KiB, ${migrationList.length} migrations)\n`,
);
