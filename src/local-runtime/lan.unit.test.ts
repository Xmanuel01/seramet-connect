import { generateKeyPairSync, sign, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRuntimeConfig } from "@/local-runtime/config";
import { createHubIdentity, fingerprintOf, identityMatches } from "@/local-runtime/lan/certificate";
import {
  normaliseWorkflows,
  TerminalError,
  type RegisteredTerminal,
} from "@/local-runtime/lan/terminals";
import { assertTerminalMayCall } from "@/local-runtime/http-server";
import { compareVersions, UpdateError, verifyUpdateManifest } from "@/local-runtime/updates";
import {
  checkUpdateAvailability,
  readUpdateStatus,
  startUpdateWatcher,
} from "@/local-runtime/update-check";
import { silentLogger } from "@/local-runtime/logger";
import { issueRemoteCommandSchema, remoteResultDetailSchema } from "@/hybrid/remote-commands";

describe("hub certificate", () => {
  it("is a valid self-signed P-256 certificate naming the hub's addresses", () => {
    const identity = createHubIdentity({
      commonName: "Seramet branch hub TILL-01",
      dnsNames: ["till-01", "localhost"],
      ipAddresses: ["192.168.1.20", "127.0.0.1", "fd00::20"],
      validDays: 825,
      now: new Date("2026-12-20T00:00:00Z"),
    });
    const certificate = new X509Certificate(identity.certificatePem);
    expect(certificate.verify(certificate.publicKey)).toBe(true);
    expect(certificate.publicKey.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    expect(certificate.subjectAltName).toContain("IP Address:192.168.1.20");
    expect(certificate.subjectAltName).toContain("DNS:till-01");
    expect(certificate.subjectAltName).toMatch(/IP Address:FD00:0:0:0:0:0:0:20/i);
    // A leaf certificate: it can identify the hub but can never sign another certificate.
    expect(certificate.ca).toBe(false);
    expect(new Date(certificate.validTo).getUTCFullYear()).toBe(2029);
    expect(fingerprintOf(identity.certificatePem)).toBe(identity.fingerprint);
    expect(identityMatches(identity)).toBe(true);
    const other = createHubIdentity({
      commonName: "x",
      dnsNames: [],
      ipAddresses: [],
      validDays: 30,
    });
    expect(identityMatches({ ...identity, privateKeyPem: other.privateKeyPem })).toBe(false);
    expect(other.fingerprint).not.toBe(identity.fingerprint);
  });
});

describe("runtime configuration for branch networks", () => {
  it("keeps the network listener off by default and refuses it on a terminal", () => {
    const hub = parseRuntimeConfig({});
    expect(hub.role).toBe("hub");
    expect(hub.lan.enabled).toBe(false);
    expect(() => parseRuntimeConfig({ role: "terminal", lan: { enabled: true } })).toThrow(
      /only the hub/,
    );
    expect(() => parseRuntimeConfig({ lan: { bindAddress: "not-an-ip" } })).toThrow();
    expect(() => parseRuntimeConfig({ terminal: { hubAddress: "hub" } })).toThrow();
    expect(
      parseRuntimeConfig({ role: "terminal", terminal: { hubAddress: "192.168.1.20:47823" } })
        .terminal.hubAddress,
    ).toBe("192.168.1.20:47823");
    expect(() =>
      parseRuntimeConfig({ updates: { manifestUrl: "http://example.com/m.json" } }),
    ).toThrow(/HTTPS/);
  });
});

describe("device ceilings", () => {
  const terminal = (
    type: RegisteredTerminal["terminalType"],
    workflows = normaliseWorkflows(type),
  ): RegisteredTerminal => ({
    id: "t",
    name: "n",
    terminalType: type,
    allowedWorkflows: workflows,
    registeredAt: "",
    lastSeenAt: null,
    lastAddress: null,
    revokedAt: null,
  });
  const mutate = (action: string) => ({ action });

  it("applies least-privilege defaults that a restaurant may change per device", () => {
    expect(normaliseWorkflows("KITCHEN_DISPLAY")).toEqual(["kitchen"]);
    expect(normaliseWorkflows("WAITER", ["payment", "order"])).toEqual(["order", "payment"]);
    expect(() => normaliseWorkflows("WAITER", ["payroll"])).toThrow(TerminalError);
    expect(() =>
      assertTerminalMayCall(
        terminal("WAITER"),
        "POST transactions/mutate",
        mutate("settleInvoice"),
      ),
    ).toThrow(/not set up/);
    expect(() =>
      assertTerminalMayCall(
        terminal("WAITER", ["order", "billing", "payment"]),
        "POST transactions/mutate",
        mutate("settleInvoice"),
      ),
    ).not.toThrow();
    expect(() =>
      assertTerminalMayCall(
        terminal("BAR_DISPLAY"),
        "POST transactions/mutate",
        mutate("setProductionStationStatus"),
      ),
    ).not.toThrow();
    expect(() => assertTerminalMayCall(terminal("CASHIER"), "GET diagnostics", undefined)).toThrow(
      /supervisor/,
    );
    expect(() =>
      assertTerminalMayCall(terminal("SUPERVISOR"), "GET diagnostics", undefined),
    ).not.toThrow();
    expect(() =>
      assertTerminalMayCall(terminal("SUPERVISOR"), "POST installation/enroll", {}),
    ).toThrow(/hub itself/);
    expect(() => assertTerminalMayCall(terminal("DISPATCH"), "POST print/receipt", {})).toThrow();
  });
});

describe("signed updates", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trusted = [publicKey.export({ type: "spki", format: "pem" }).toString()];
  const manifest = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      product: "seramet-runtime",
      version: "0.6.0",
      channel: "stable",
      publishedAt: "2026-12-20T00:00:00.000Z",
      installer: {
        url: "https://github.com/Xmanuel01/seramet-connect/releases/download/runtime-v0.6.0/SerametSetup-0.6.0.exe",
        fileName: "SerametSetup-0.6.0.exe",
        sha256: "a".repeat(64),
        bytes: 1000,
      },
      ...overrides,
    });
  const signed = (text: string, key = privateKey) =>
    sign(null, Buffer.from(text), key).toString("base64");
  const check = (text: string, signature: string, currentVersion = "0.5.0") =>
    verifyUpdateManifest({
      manifestText: text,
      signatureBase64: signature,
      trustedKeys: trusted,
      currentVersion,
      channel: "stable",
      now: Date.parse("2026-12-21T00:00:00.000Z"),
    });

  it("accepts only manifests signed by a trusted key, unchanged", () => {
    const text = manifest();
    expect(check(text, signed(text))).toMatchObject({
      newer: true,
      manifest: { version: "0.6.0" },
    });
    const tampered = text.replace("0.6.0", "0.6.1");
    expect(() => check(tampered, signed(text))).toThrow(UpdateError);
    const stranger = generateKeyPairSync("ed25519").privateKey;
    expect(() => check(text, signed(text, stranger))).toThrow(/not signed by Seramet/);
    expect(() =>
      verifyUpdateManifest({
        manifestText: text,
        signatureBase64: signed(text),
        trustedKeys: [],
        currentVersion: "0.5.0",
        channel: "stable",
      }),
    ).toThrow(/No update signing key/);
  });

  it("never moves backwards, respects stepping releases and channels, and needs HTTPS", () => {
    const same = manifest({ version: "0.5.0" });
    expect(check(same, signed(same)).newer).toBe(false);
    const older = manifest({ version: "0.4.9" });
    expect(check(older, signed(older)).newer).toBe(false);
    const stepping = manifest({ minimumVersion: "0.5.5" });
    expect(() => check(stepping, signed(stepping))).toThrow(/Install 0.5.5/);
    const pilot = manifest({ channel: "pilot" });
    expect(() => check(pilot, signed(pilot))).toThrow(/another release channel/);
    const plain = manifest({
      installer: {
        url: "http://example.com/SerametSetup-0.6.0.exe",
        fileName: "SerametSetup-0.6.0.exe",
        sha256: "a".repeat(64),
        bytes: 1,
      },
    });
    expect(() => check(plain, signed(plain))).toThrow(/HTTPS/);
    expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
  });

  const manifestUrl = "https://updates.example.com/runtime/stable.json";
  const now = () => new Date("2026-12-21T00:00:00.000Z");
  const serving = (text: string, requested: string[] = []) =>
    (async (url: string | URL | Request) => {
      requested.push(String(url));
      return new Response(String(url).endsWith(".sig") ? signed(text) : text);
    }) as typeof fetch;
  const unavailable = (async () => new Response("", { status: 503 })) as typeof fetch;

  it("records whether an update is available without downloading it", async () => {
    const config = parseRuntimeConfig({ updates: { manifestUrl, trustedKeys: trusted } });
    const requested: string[] = [];
    const status = await checkUpdateAvailability({
      config,
      fetch: serving(manifest(), requested),
      currentVersion: "0.5.0",
      now,
    });
    expect(status).toMatchObject({
      available: true,
      version: "0.6.0",
      publishedAt: "2026-12-20T00:00:00.000Z",
      checkedAt: "2026-12-21T00:00:00.000Z",
      error: null,
    });
    // Only the manifest and its signature: the installer is not fetched.
    expect(requested.sort()).toEqual([manifestUrl, `${manifestUrl}.sig`]);
    // A failed check is recorded, not thrown, and keeps the last answer while it still applies.
    const failed = await checkUpdateAvailability({
      config,
      fetch: unavailable,
      currentVersion: "0.5.0",
      previous: status,
      now,
    });
    expect(failed).toMatchObject({
      available: true,
      version: "0.6.0",
      lastSuccessAt: status.checkedAt,
      error: { code: "MANIFEST_UNAVAILABLE" },
    });
    const updated = await checkUpdateAvailability({
      config,
      fetch: unavailable,
      currentVersion: "0.6.0",
      previous: status,
      now,
    });
    expect(updated).toMatchObject({ available: false, version: null });
  });

  it("schedules the daily check only when a manifest is configured", async () => {
    expect(
      startUpdateWatcher({
        config: parseRuntimeConfig({}),
        directory: tmpdir(),
        logger: silentLogger,
        fetch: unavailable,
      }),
    ).toBeNull();
    const directory = mkdtempSync(join(tmpdir(), "seramet-update-check-"));
    try {
      const watcher = startUpdateWatcher({
        config: parseRuntimeConfig({ updates: { manifestUrl, trustedKeys: trusted } }),
        directory,
        logger: silentLogger,
        fetch: serving(manifest()),
        currentVersion: "0.5.0",
        firstDelayMs: 60_000,
        now,
      })!;
      await watcher.checkNow();
      watcher.stop();
      expect(readUpdateStatus(directory)).toMatchObject({ available: true, version: "0.6.0" });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses a signed manifest published more than 30 days ago", () => {
    const old = manifest({ publishedAt: "2026-11-20T00:00:00.000Z" });
    expect(() => check(old, signed(old))).toThrow(/too old/);
    const recent = manifest({ publishedAt: "2026-11-22T00:00:00.000Z" });
    expect(check(recent, signed(recent)).newer).toBe(true);
  });
});

describe("remote command contract", () => {
  it("requires a target only for device removal and keeps results small", () => {
    expect(
      issueRemoteCommandSchema.safeParse({
        deviceId: "d",
        kind: "REMOTE_BACKUP_NOW",
        reason: "Night backup",
      }).success,
    ).toBe(true);
    expect(
      issueRemoteCommandSchema.safeParse({
        deviceId: "d",
        kind: "REMOTE_REVOKE_TERMINAL",
        reason: "Lost tablet",
      }).success,
    ).toBe(false);
    expect(
      issueRemoteCommandSchema.safeParse({
        deviceId: "d",
        kind: "REMOTE_BACKUP_NOW",
        reason: "Night backup",
        terminalId: crypto.randomUUID(),
      }).success,
    ).toBe(false);
    expect(remoteResultDetailSchema.safeParse({ fileName: "x", sizeBytes: 10 }).success).toBe(true);
    expect(remoteResultDetailSchema.safeParse({ nested: { a: 1 } }).success).toBe(false);
    expect(remoteResultDetailSchema.safeParse({ text: "x".repeat(201) }).success).toBe(false);
  });
});

describe("backup key escrow", () => {
  it("exports the key sealed with a passphrase and imports it on another PC", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { createSecretStore } = await import("@/local-runtime/secret-store");
    const { BACKUP_KEY_SECRET } = await import("@/local-runtime/core");
    const { exportBackupKey, importBackupKey } = await import("@/local-runtime/backup-key-escrow");
    const root = mkdtempSync(join(tmpdir(), "seramet-escrow-"));
    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(join(root, "a"));
      mkdirSync(join(root, "b"));
      const oldHub = createSecretStore(join(root, "a"), { protection: "file-permissions" });
      const newHub = createSecretStore(join(root, "b"), { protection: "file-permissions" });
      const file = exportBackupKey(oldHub, "correct horse battery");
      expect(file).not.toContain(oldHub.get(BACKUP_KEY_SECRET)!);
      expect(() => importBackupKey(newHub, file, "wrong passphrase!!", { replace: false })).toThrow(
        /Wrong passphrase/,
      );
      expect(() => exportBackupKey(oldHub, "short")).toThrow(/12 characters/);
      importBackupKey(newHub, file, "correct horse battery", { replace: false });
      expect(newHub.get(BACKUP_KEY_SECRET)).toBe(oldHub.get(BACKUP_KEY_SECRET));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
