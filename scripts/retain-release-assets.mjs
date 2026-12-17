import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const maxAssetBytes = 25 * 1024 * 1024;
const maxRetainedFiles = 5_000;
const maxRetainedBytes = 250 * 1024 * 1024;
const safeName = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function inspect(root) {
  if (!(await lstat(root)).isDirectory()) throw new Error("ASSET_ROOT_NOT_DIRECTORY");
  const files = new Map();
  let totalBytes = 0;
  async function walk(dir, prefix = "") {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!safeName.test(entry.name)) throw new Error("UNSAFE_ASSET_NAME");
      const name = prefix + entry.name;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path, name + "/");
        continue;
      }
      if (!entry.isFile()) throw new Error("NON_REGULAR_ASSET");
      // Only generated public assets; do not retain source maps or release control files.
      if (/\.map$/i.test(name)) continue;
      if (
        !/\.(?:js|mjs|css|woff2?|ttf|otf|png|jpe?g|webp|avif|svg|gif|ico|wasm|json|bin)$/i.test(
          name,
        )
      ) {
        throw new Error("UNEXPECTED_ASSET_TYPE: " + name);
      }
      const info = await lstat(path);
      if (!info.isFile() || info.size > maxAssetBytes) throw new Error("ASSET_SIZE_OR_TYPE");
      totalBytes += info.size;
      if (files.size >= maxRetainedFiles || totalBytes > maxRetainedBytes) {
        throw new Error("ASSET_RETENTION_BUDGET_EXCEEDED");
      }
      files.set(name, { hash: digest(await readFile(path)), bytes: info.size });
    }
  }
  await walk(root);
  if (!files.size) throw new Error("EMPTY_ASSET_ARTIFACT");
  const entries = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { files, totalBytes, sha256: digest(JSON.stringify(entries)) };
}

function nested(a, b) {
  const path = relative(a, b);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

async function retain(previousDir, currentDir, expectedDigest) {
  if (!/^[a-f0-9]{64}$/.test(expectedDigest ?? "")) {
    throw new Error("EXPECTED_PREVIOUS_ASSET_DIGEST_REQUIRED");
  }
  const previous = await realpath(previousDir);
  const current = await realpath(currentDir);
  if (nested(previous, current) || nested(current, previous)) {
    throw new Error("ASSET_DIRECTORIES_MUST_BE_DISJOINT");
  }
  const old = await inspect(previous);
  if (old.sha256 !== expectedDigest) throw new Error("PREVIOUS_ASSET_DIGEST_MISMATCH");
  const next = await inspect(current);
  let count = next.files.size;
  let bytes = next.totalBytes;
  const missing = [];
  // Check every collision and budget before writing any files.
  for (const [name, file] of old.files) {
    const existing = next.files.get(name);
    if (existing && existing.hash !== file.hash) throw new Error("ASSET_COLLISION: " + name);
    if (!existing) {
      count++;
      bytes += file.bytes;
      missing.push(name);
    }
  }
  if (count > maxRetainedFiles || bytes > maxRetainedBytes) {
    throw new Error("ASSET_RETENTION_BUDGET_EXCEEDED");
  }
  for (const name of missing) {
    const destination = join(current, name);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(previous, name), destination, constants.COPYFILE_EXCL);
  }
  const merged = await inspect(current);
  for (const [name, file] of [...old.files, ...next.files]) {
    if (merged.files.get(name)?.hash !== file.hash)
      throw new Error("MERGED_ASSET_VERIFICATION_FAILED");
  }
  return { retained: missing.length, files: merged.files.size, bytes: merged.totalBytes };
}

// Offline release helper. Never fetch an artifact or deploy; the release operator must
// supply the digest recorded for the independently verified previous production build.
const [command, source, destination, expectedDigest] = process.argv.slice(2);
if (!source || !["digest", "retain"].includes(command) || (command === "retain" && !destination)) {
  throw new Error(
    "Usage: digest ASSETS_DIR | retain OLD_ASSETS_DIR NEW_ASSETS_DIR VERIFIED_SHA256",
  );
}
if (command === "digest") {
  const result = await inspect(resolve(source));
  console.log(
    JSON.stringify({ sha256: result.sha256, files: result.files.size, bytes: result.totalBytes }),
  );
} else {
  console.log(JSON.stringify(await retain(resolve(source), resolve(destination), expectedDigest)));
}
