import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { LocalSqliteDatabase } from "@/local-runtime/database";
import type { RuntimeLogger } from "@/local-runtime/logger";

/**
 * Encryption at rest for the staff PIN verifiers the till keeps for offline sign-in.
 *
 * `employee_pin_credentials` holds each branch staff member's PBKDF2 verifier (salt and hash).
 * Copied out of an unencrypted database file, a 4- or 6-digit PIN falls to an offline search,
 * and it is the same PIN the person uses online. The salt and hash are therefore stored sealed
 * with AES-256-GCM under a random key kept in the till's secret store (DPAPI, machine-wide on
 * Windows), so the database file alone is not enough. Each value is bound to its tenant, person
 * and column, so a sealed value cannot be moved to another row. Values are opened only in memory,
 * when a PIN is checked; a value that is not sealed, or does not open, never verifies.
 *
 * Stored form: `enc:v1:` + base64url(12-byte IV | 16-byte tag | ciphertext).
 */
export const PIN_VERIFIER_KEY_SECRET = "pin-verifier-key";
export const PIN_VERIFIER_TABLE = "employee_pin_credentials";
export const SEALED_PIN_COLUMNS = ["salt_base64", "hash_base64"] as const;
export type SealedPinColumn = (typeof SEALED_PIN_COLUMNS)[number];

const PREFIX = "enc:v1:";
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function isSealedPinValue(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(PREFIX);
}

export class PinVault {
  private readonly key: Buffer;

  /** `secret` is the store's random value; the AES key is derived from it for this one use. */
  constructor(secret: string) {
    if (!secret) throw new Error("The PIN verifier key is missing");
    this.key = createHash("sha256").update("seramet:pin-verifier:v1\u0000").update(secret).digest();
  }

  private aad(tenantId: string, userId: string, column: SealedPinColumn) {
    return Buffer.from(`${tenantId}\u0000${userId}\u0000${column}`, "utf8");
  }

  seal(value: string, tenantId: string, userId: string, column: SealedPinColumn) {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(this.aad(tenantId, userId, column));
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
  }

  /** The plain value, or null when the value is not sealed or does not open with this key. */
  open(value: unknown, tenantId: string, userId: string, column: SealedPinColumn): string | null {
    if (!isSealedPinValue(value)) return null;
    try {
      const raw = Buffer.from(value.slice(PREFIX.length), "base64url");
      if (raw.length < IV_BYTES + TAG_BYTES) return null;
      const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, IV_BYTES));
      decipher.setAAD(this.aad(tenantId, userId, column));
      decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([
        decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      return null;
    }
  }

  /**
   * Seals a row downloaded from the cloud (always plain) before it is written locally. Rows of
   * other tables are returned unchanged.
   */
  sealRow(tableName: string, row: Record<string, unknown>): Record<string, unknown> {
    if (tableName !== PIN_VERIFIER_TABLE) return row;
    const tenantId = row["tenant_id"];
    const userId = row["user_id"];
    if (typeof tenantId !== "string" || typeof userId !== "string")
      throw new Error(`${PIN_VERIFIER_TABLE} row lacks tenant_id or user_id`);
    const sealed = { ...row };
    for (const column of SEALED_PIN_COLUMNS) {
      const value = row[column];
      if (typeof value === "string") sealed[column] = this.seal(value, tenantId, userId, column);
    }
    return sealed;
  }
}

/**
 * Start-up pass over the stored verifiers. Plain values (written before this version, or brought
 * back by restoring an older backup) are sealed in place once, with SQLite's secure delete on so
 * the old text is not left in free space, and the WAL is checkpointed. Sealed values that do not
 * open with this installation's key (the database came from another PC, or the key was replaced)
 * cannot be used; the stored configuration revision is cleared so the next successful contact
 * with the cloud downloads the staff again and seals them with the current key.
 */
export function sealStoredPinVerifiers(
  database: LocalSqliteDatabase,
  vault: PinVault,
  logger?: RuntimeLogger,
) {
  const present = database.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?",
    PIN_VERIFIER_TABLE,
  );
  if (!Number(present?.n ?? 0)) return { sealed: 0, unreadable: 0 };
  const rows = database.all<{
    tenant_id: string;
    user_id: string;
    salt_base64: string | null;
    hash_base64: string | null;
  }>(`SELECT tenant_id, user_id, salt_base64, hash_base64 FROM ${PIN_VERIFIER_TABLE}`);
  const plain = rows.filter((row) =>
    SEALED_PIN_COLUMNS.some((column) => row[column] !== null && !isSealedPinValue(row[column])),
  );
  const unreadable = rows.filter(
    (row) =>
      !plain.includes(row) &&
      SEALED_PIN_COLUMNS.some(
        (column) =>
          row[column] !== null &&
          vault.open(row[column], row.tenant_id, row.user_id, column) === null,
      ),
  ).length;
  if (plain.length) {
    const previous = Number(
      database.get<{ secure_delete: number }>("PRAGMA secure_delete")?.secure_delete ?? 0,
    );
    database.sqlite.exec("PRAGMA secure_delete = ON");
    try {
      database.write(() => {
        for (const row of plain) {
          const values = SEALED_PIN_COLUMNS.map((column) => {
            const value = row[column];
            return value === null || isSealedPinValue(value)
              ? value
              : vault.seal(value, row.tenant_id, row.user_id, column);
          });
          database.run(
            `UPDATE ${PIN_VERIFIER_TABLE} SET ${SEALED_PIN_COLUMNS.map((column) => `${column}=?`).join(",")}
             WHERE tenant_id=? AND user_id=?`,
            ...values,
            row.tenant_id,
            row.user_id,
          );
        }
      });
    } finally {
      database.sqlite.exec(`PRAGMA secure_delete = ${previous ? "ON" : "OFF"}`);
    }
    try {
      database.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Busy: the plain frames are overwritten at the next checkpoint.
    }
    logger?.info("auth.pin_verifiers_sealed", { rows: plain.length });
  }
  if (unreadable) {
    database.run("UPDATE local_sync_state SET configuration_revision=NULL WHERE id=1");
    logger?.error("auth.pin_verifiers_unreadable", { rows: unreadable });
  }
  return { sealed: plain.length, unreadable };
}
