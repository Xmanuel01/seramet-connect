import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let root: string;
let previous: string;
let current: string;

function run(...args: string[]) {
  return spawnSync(process.execPath, ["scripts/retain-release-assets.mjs", ...args], {
    encoding: "utf8",
    timeout: 10_000,
  });
}

function previousDigest() {
  const result = run("digest", previous);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout).sha256 as string;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "seramet-assets-"));
  previous = join(root, "previous");
  current = join(root, "current");
  await mkdir(previous);
  await mkdir(current);
  await writeFile(join(previous, "old-a1b2c3.js"), "previous");
  await writeFile(join(current, "new-b2c3d4.js"), "current");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("previous release static assets", () => {
  it("retains verified old assets and leaves current assets intact", async () => {
    await writeFile(join(previous, "old-a1b2c3.js.map"), "not for retention");
    const result = run("retain", previous, current, previousDigest());
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).retained).toBe(1);
    expect(await readFile(join(current, "old-a1b2c3.js"), "utf8")).toBe("previous");
    expect(await readFile(join(current, "new-b2c3d4.js"), "utf8")).toBe("current");
    await expect(readFile(join(current, "old-a1b2c3.js.map"))).rejects.toThrow();
    expect(JSON.parse(run("retain", previous, current, previousDigest()).stdout).retained).toBe(0);
  });

  it("rejects changed artifact digests before writing", async () => {
    const digest = previousDigest();
    await writeFile(join(previous, "old-a1b2c3.js"), "changed");
    const result = run("retain", previous, current, digest);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("PREVIOUS_ASSET_DIGEST_MISMATCH");
    await expect(readFile(join(current, "old-a1b2c3.js"))).rejects.toThrow();
  });

  it("rejects conflicting filenames without overwriting either release", async () => {
    await writeFile(join(current, "old-a1b2c3.js"), "different");
    const result = run("retain", previous, current, previousDigest());
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ASSET_COLLISION");
    expect(await readFile(join(current, "old-a1b2c3.js"), "utf8")).toBe("different");
  });

  it("rejects symlink entries", async () => {
    await symlink(join(current, "new-b2c3d4.js"), join(previous, "linked.js"), "file");
    const result = run("digest", previous);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("NON_REGULAR_ASSET");
  });

  it("rejects overlapping release directories", () => {
    const result = run("retain", previous, previous, previousDigest());
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ASSET_DIRECTORIES_MUST_BE_DISJOINT");
  });
});
