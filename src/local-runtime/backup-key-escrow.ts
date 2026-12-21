import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { BACKUP_KEY_SECRET } from "@/local-runtime/core";
import type { SecretStore } from "@/local-runtime/secret-store";

/**
 * Off-machine copy of the hub's backup key (TD-370-BACKUP-KEY; docs/hybrid/phase-5/RECOVERY.md).
 *
 * Backups are encrypted with a key kept in the hub's secret store (DPAPI on Windows). If the hub's
 * disk dies, that key dies with it and its backups cannot be read on a new PC. A manager can
 * export the key once, sealed with a passphrase they choose (scrypt + AES-256-GCM), and keep the
 * file somewhere safe away from the hub. Importing it on a new PC lets `restore` read the old
 * backups. The passphrase is never stored.
 */
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const FORMAT = "seramet-backup-key/1";

export class EscrowError extends Error {}

function assertPassphrase(passphrase: string) {
  if (passphrase.length < 12) throw new EscrowError("Use a passphrase of at least 12 characters");
}

export function exportBackupKey(secrets: SecretStore, passphrase: string) {
  assertPassphrase(passphrase);
  const key = Buffer.from(secrets.getOrCreate(BACKUP_KEY_SECRET), "base64url");
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const wrapping = scryptSync(passphrase, salt, 32, SCRYPT);
  const cipher = createCipheriv("aes-256-gcm", wrapping, iv);
  cipher.setAAD(Buffer.from(FORMAT));
  const sealed = Buffer.concat([cipher.update(key), cipher.final()]);
  return JSON.stringify({
    format: FORMAT,
    kdf: { name: "scrypt", ...SCRYPT, salt: salt.toString("base64") },
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    sealed: sealed.toString("base64"),
  });
}

export function importBackupKey(
  secrets: SecretStore,
  text: string,
  passphrase: string,
  options: { replace: boolean },
) {
  assertPassphrase(passphrase);
  const file = JSON.parse(text) as {
    format: string;
    kdf: { salt: string };
    iv: string;
    tag: string;
    sealed: string;
  };
  if (file.format !== FORMAT) throw new EscrowError("Not a Seramet backup key file");
  const wrapping = scryptSync(passphrase, Buffer.from(file.kdf.salt, "base64"), 32, SCRYPT);
  const decipher = createDecipheriv("aes-256-gcm", wrapping, Buffer.from(file.iv, "base64"));
  decipher.setAAD(Buffer.from(FORMAT));
  decipher.setAuthTag(Buffer.from(file.tag, "base64"));
  let key: Buffer;
  try {
    key = Buffer.concat([decipher.update(Buffer.from(file.sealed, "base64")), decipher.final()]);
  } catch {
    throw new EscrowError("Wrong passphrase or damaged key file");
  }
  if (key.length !== 32) throw new EscrowError("Damaged key file");
  const existing = secrets.get(BACKUP_KEY_SECRET);
  const value = key.toString("base64url");
  if (existing && existing !== value && !options.replace)
    throw new EscrowError("This PC already has a different backup key; pass --replace to swap it");
  secrets.set(BACKUP_KEY_SECRET, value);
  return { imported: true };
}
