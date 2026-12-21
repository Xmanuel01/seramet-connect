import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { backup as sqliteBackup, DatabaseSync } from "node:sqlite";
import { recordNamespaceFor } from "@/local-runtime/bootstrap";
import { BACKUP_KEY_SECRET, type LocalCore } from "@/local-runtime/core";
import type { SecretStore } from "@/local-runtime/secret-store";

/**
 * Local backup and restore (docs/hybrid/phase-3/BACKUP_AND_RECOVERY.md).
 *
 * A backup is taken with SQLite's online backup API (never a copy of a live file), so it is a
 * consistent image of committed transactions including the outbound queue. It is checked with
 * `integrity_check` before it counts, then encrypted with AES-256-GCM under a key kept in the
 * secret store. Restore is an offline operation: it refuses an image from another installation,
 * refuses to silently drop transactions committed after the image unless told to, moves the
 * installation to a new record namespace so no order or invoice number issued after the image
 * can be issued twice, suspends local authority and signs everyone out.
 */
const MAGIC = Buffer.from("SRMBAK1\n");

export class BackupError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function encrypt(plain: Buffer, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, body, cipher.getAuthTag()]);
}

function decrypt(sealed: Buffer, key: Buffer) {
  if (!sealed.subarray(0, MAGIC.length).equals(MAGIC))
    throw new BackupError("BACKUP_FORMAT_UNKNOWN", "Not a Seramet backup");
  const iv = sealed.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = sealed.subarray(sealed.length - 16);
  const body = sealed.subarray(MAGIC.length + 12, sealed.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new BackupError(
      "BACKUP_AUTHENTICATION_FAILED",
      "The backup is damaged or was encrypted with another key",
    );
  }
}

function keyFrom(secrets: SecretStore) {
  return Buffer.from(secrets.getOrCreate(BACKUP_KEY_SECRET), "base64url");
}

/** Opens an image read-only, checks it and reads what restore needs to decide. */
export function inspectImage(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = (
      db.prepare("PRAGMA integrity_check(5)").all() as Array<Record<string, string>>
    ).map((row) => String(Object.values(row)[0]));
    const installation = db
      .prepare(
        "SELECT tenant_id, branch_id, device_id, record_namespace FROM local_installation WHERE id=1",
      )
      .get() as
      | { tenant_id: string; branch_id: string; device_id: string; record_namespace: string }
      | undefined;
    const highWater = Number(
      (
        db
          .prepare("SELECT COALESCE(MAX(local_sequence),0) AS n FROM local_outbound_commands")
          .get() as { n: number }
      ).n,
    );
    let restoreEpoch = 0;
    try {
      restoreEpoch = Number(
        (
          db
            .prepare("SELECT COALESCE(MAX(restore_epoch),0) AS n FROM local_restore_fence")
            .get() as { n: number }
        ).n,
      );
    } catch {
      // An image from before restore fences: never restored.
    }
    return {
      ok: integrity.length === 1 && integrity[0] === "ok",
      integrity,
      installation,
      outboundHighWater: highWater,
      restoreEpoch,
    };
  } finally {
    db.close();
  }
}

/**
 * Removes an unencrypted temporary database image and the files SQLite may have left beside it
 * (found on Windows in Phase 5: `-wal` and `-shm` remained in the backups folder, and a WAL can
 * hold plain business data).
 */
function removeDatabaseFiles(path: string) {
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    rmSync(`${path}${suffix}`, { force: true });
}

/** The unencrypted image createBackup works on; the name marks it as a leftover to delete. */
const TEMPORARY_IMAGE = /\.tmp\.sqlite(-wal|-shm|-journal)?$/;
const PLAIN_SCRATCH = /^(restore|verify)-[0-9a-f-]+\.sqlite(-wal|-shm|-journal)?$/;

/**
 * Deletes plain database copies a backup, restore or verification left behind when the process
 * stopped in the middle (their `finally` never ran), and unfinished backup files. With
 * `scratchOlderThanMs`, restore and verification copies are deleted too once they are that old,
 * so one still in use by a command line elsewhere is left alone.
 */
export function removeBackupLeftovers(
  directory: string,
  options: { scratchOlderThanMs?: number } = {},
) {
  if (!existsSync(directory)) return 0;
  let removed = 0;
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    let remove =
      TEMPORARY_IMAGE.test(name) ||
      (name.startsWith("seramet-local-") && name.endsWith(".partial"));
    if (!remove && options.scratchOlderThanMs !== undefined && PLAIN_SCRATCH.test(name)) {
      try {
        remove = Date.now() - statSync(path).mtimeMs > options.scratchOlderThanMs;
      } catch {
        remove = false;
      }
    }
    if (!remove) continue;
    rmSync(path, { force: true });
    removed += 1;
  }
  return removed;
}

export async function createBackup(core: LocalCore, reason: string) {
  return core.queue.run(async () => {
    // Backups are taken one at a time (this queue, and one process holds the instance lock), so
    // any temporary image already here is a leftover of a backup that never finished.
    removeBackupLeftovers(core.paths.backups);
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const temporary = join(core.paths.backups, `${id}.tmp.sqlite`);
    try {
      await sqliteBackup(core.database.sqlite, temporary);
      const image = inspectImage(temporary);
      if (!image.ok)
        throw new BackupError(
          "BACKUP_VERIFICATION_FAILED",
          "The backup image failed its integrity check",
        );
      const plain = readFileSync(temporary);
      const encrypted = core.config.backup.encrypt;
      const payload = encrypted ? encrypt(plain, keyFrom(core.secrets)) : plain;
      const fileName = `seramet-local-${id}.${encrypted ? "srmbak" : "sqlite"}`;
      const finalPath = join(core.paths.backups, fileName);
      writeFileSync(`${finalPath}.partial`, payload, { mode: 0o600 });
      renameSync(`${finalPath}.partial`, finalPath);
      const sha256 = createHash("sha256").update(payload).digest("hex");
      if (core.config.backup.mirrorDirectory) {
        try {
          copyFileSync(finalPath, join(core.config.backup.mirrorDirectory, fileName));
        } catch (error) {
          core.logger.warn("backup.mirror_failed", { code: (error as NodeJS.ErrnoException).code });
        }
      }
      core.database.run(
        `INSERT INTO local_backups (id,file_name,created_at,size_bytes,sha256,encrypted,verified,outbound_high_water,reason)
         VALUES (?,?,?,?,?,?,1,?,?)`,
        id,
        fileName,
        new Date().toISOString(),
        payload.length,
        sha256,
        encrypted ? 1 : 0,
        image.outboundHighWater,
        reason.slice(0, 100),
      );
      applyRetention(core);
      core.logger.info("backup.created", {
        id,
        bytes: payload.length,
        outboundHighWater: image.outboundHighWater,
      });
      return {
        id,
        fileName,
        sizeBytes: payload.length,
        sha256,
        outboundHighWater: image.outboundHighWater,
      };
    } finally {
      removeDatabaseFiles(temporary);
    }
  });
}

function applyRetention(core: LocalCore) {
  const keep = core.config.backup.retain;
  const old = core.database.all<{ id: string; file_name: string }>(
    "SELECT id, file_name FROM local_backups ORDER BY created_at DESC LIMIT -1 OFFSET ?",
    keep,
  );
  for (const row of old) {
    rmSync(join(core.paths.backups, row.file_name), { force: true });
    core.database.run("DELETE FROM local_backups WHERE id=?", row.id);
  }
}

/** Decrypts and checks a backup file without touching the live database. */
export function verifyBackupFile(path: string, secrets: SecretStore, scratchDirectory: string) {
  const plainPath = join(scratchDirectory, `verify-${randomUUID()}.sqlite`);
  try {
    const content = readFileSync(path);
    writeFileSync(
      plainPath,
      path.endsWith(".srmbak") ? decrypt(content, keyFrom(secrets)) : content,
      { mode: 0o600 },
    );
    return inspectImage(plainPath);
  } finally {
    removeDatabaseFiles(plainPath);
  }
}

export function listBackups(core: LocalCore) {
  return core.database.all<{
    id: string;
    file_name: string;
    created_at: string;
    size_bytes: number;
    outbound_high_water: number;
    reason: string;
  }>(
    "SELECT id, file_name, created_at, size_bytes, outbound_high_water, reason FROM local_backups ORDER BY created_at DESC",
  );
}

/** The highest restore epoch used on this installation, beside the database file. */
const epochMarkPath = (databasePath: string) => `${databasePath}.restore-epoch`;

function readEpochMark(path: string) {
  try {
    const value = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function writeEpochMark(path: string, epoch: number) {
  writeFileSync(`${path}.partial`, String(epoch), { mode: 0o600 });
  renameSync(`${path}.partial`, path);
}

/**
 * Restores an image over the database file. The runtime must be stopped (the caller holds the
 * instance lock and has not opened the database). Returns what was done for the recovery log.
 */
export function restoreBackup(input: {
  databasePath: string;
  backupPath: string;
  secrets: SecretStore;
  scratchDirectory: string;
  /** Required when the live database has committed transactions the image does not contain. */
  acceptLossOfLaterTransactions?: boolean;
}) {
  const plainPath = join(input.scratchDirectory, `restore-${randomUUID()}.sqlite`);
  const content = readFileSync(input.backupPath);
  writeFileSync(
    plainPath,
    input.backupPath.endsWith(".srmbak") ? decrypt(content, keyFrom(input.secrets)) : content,
    { mode: 0o600 },
  );
  try {
    const image = inspectImage(plainPath);
    if (!image.ok)
      throw new BackupError("BACKUP_VERIFICATION_FAILED", "The backup failed its integrity check");
    let liveHighWater = 0;
    let liveEpoch = 0;
    let live: { tenant_id: string; device_id: string } | undefined;
    if (existsSync(input.databasePath)) {
      try {
        const current = inspectImage(input.databasePath);
        liveHighWater = current.outboundHighWater;
        liveEpoch = current.restoreEpoch;
        live = current.installation;
      } catch {
        // A corrupt live database is exactly when restore is needed; nothing to compare.
      }
    }
    if (
      live &&
      image.installation &&
      (live.tenant_id !== image.installation.tenant_id ||
        live.device_id !== image.installation.device_id)
    )
      throw new BackupError(
        "BACKUP_FROM_ANOTHER_INSTALLATION",
        "This backup belongs to another installation",
      );
    if (liveHighWater > image.outboundHighWater && !input.acceptLossOfLaterTransactions)
      throw new BackupError(
        "LATER_TRANSACTIONS_WOULD_BE_LOST",
        `The live database holds ${liveHighWater - image.outboundHighWater} local transactions newer than this backup`,
      );
    // Above every epoch this installation has used, not just the image's: restoring the same
    // image twice, or an image taken before an earlier restore, must not reuse a namespace.
    const restoreEpoch =
      Math.max(image.restoreEpoch, liveEpoch, readEpochMark(epochMarkPath(input.databasePath))) + 1;
    const restored = new DatabaseSync(plainPath);
    const stamp = new Date().toISOString();
    try {
      restored.exec("BEGIN IMMEDIATE");
      if (image.installation) {
        // New numbers from here on: nothing issued after the image can be issued twice.
        const namespace = recordNamespaceFor(
          image.installation.tenant_id,
          `${image.installation.device_id}:restore:${restoreEpoch}`,
        );
        restored
          .prepare("UPDATE local_installation SET record_namespace=?, updated_at=? WHERE id=1")
          .run(namespace, stamp);
      }
      restored
        .prepare(
          `INSERT INTO local_restore_fence (id, restored_at, backup_id, outbound_high_water, restore_epoch) VALUES (1,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET restored_at=excluded.restored_at, backup_id=excluded.backup_id,
             outbound_high_water=excluded.outbound_high_water, restore_epoch=excluded.restore_epoch`,
        )
        .run(stamp, basename(input.backupPath), image.outboundHighWater, restoreEpoch);
      restored
        .prepare(
          "UPDATE local_authority SET mode='SUSPENDED', fencing_token=NULL, reason=?, updated_at=? WHERE id=1",
        )
        .run("Restored from backup; review before selling locally again", stamp);
      restored
        .prepare("UPDATE local_sessions SET revoked_at=? WHERE revoked_at IS NULL")
        .run(stamp);
      restored
        .prepare(
          "UPDATE local_print_jobs SET status='CANCELLED', updated_at=? WHERE status IN ('PENDING','PRINTING')",
        )
        .run(stamp);
      restored
        .prepare(
          "INSERT INTO local_recovery_log (id, recorded_at, kind, detail_json) VALUES (?,?,'RESTORE',?)",
        )
        .run(
          randomUUID(),
          stamp,
          JSON.stringify({
            backup: basename(input.backupPath),
            liveHighWater,
            imageHighWater: image.outboundHighWater,
            restoreEpoch,
          }),
        );
      restored.exec("COMMIT");
    } finally {
      restored.close();
    }
    // Kept outside the database so the next restore sees it whatever image it starts from.
    writeEpochMark(epochMarkPath(input.databasePath), restoreEpoch);
    if (existsSync(input.databasePath)) {
      const aside = `${input.databasePath}.before-restore-${Date.now()}`;
      renameSync(input.databasePath, aside);
      for (const suffix of ["-wal", "-shm"])
        if (existsSync(input.databasePath + suffix))
          renameSync(input.databasePath + suffix, aside + suffix);
    }
    copyFileSync(plainPath, input.databasePath);
    return {
      restoredFrom: basename(input.backupPath),
      lostTransactions: Math.max(0, liveHighWater - image.outboundHighWater),
    };
  } finally {
    removeDatabaseFiles(plainPath);
  }
}

/** Files in the backup directory, for a person choosing what to restore. */
export function backupFiles(directory: string) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter(
      (name) =>
        name.endsWith(".srmbak") || (name.startsWith("seramet-local-") && name.endsWith(".sqlite")),
    )
    .map((name) => ({ name, bytes: statSync(join(directory, name)).size }));
}
