import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { LocalSqliteDatabase } from "@/local-runtime/database";
import {
  localCommandPolicies,
  type LocalCommandPolicy,
} from "@/local-runtime/local-command-policy";

/**
 * Devices registered to a branch hub (docs/hybrid/phase-5/TERMINAL_REGISTRATION.md).
 *
 * A manager creates a one-time pairing code on the hub. The device redeems it once over the
 * hub's pinned TLS connection and receives its own credential, which only the device keeps (the
 * hub stores a keyed hash). Each device has a type and a ceiling of transaction workflows it may
 * send; the signed-in person's permissions still apply beneath that ceiling. Revoking a device
 * ends its credential and every session signed in on it.
 */
export const TERMINAL_TYPES = [
  "CASHIER",
  "SUPERVISOR",
  "KITCHEN_DISPLAY",
  "BAR_DISPLAY",
  "DISPATCH",
  "WAITER",
] as const;
export type TerminalType = (typeof TERMINAL_TYPES)[number];
export type Workflow = LocalCommandPolicy["workflow"];

export const ALL_WORKFLOWS: readonly Workflow[] = [
  "order",
  "kitchen",
  "billing",
  "payment",
  "drawer",
  "refund",
  "inventory",
  "delivery",
];

/**
 * Least-privilege defaults per device type. A restaurant can narrow or widen a device's list at
 * registration (for example a waiter device that also takes cash); these are only the starting
 * point offered, not business policy the code enforces on its own.
 */
export const DEFAULT_WORKFLOWS: Readonly<Record<TerminalType, readonly Workflow[]>> = {
  CASHIER: ["order", "kitchen", "billing", "payment", "drawer", "refund", "delivery", "inventory"],
  SUPERVISOR: ALL_WORKFLOWS,
  KITCHEN_DISPLAY: ["kitchen"],
  BAR_DISPLAY: ["kitchen"],
  DISPATCH: ["kitchen", "delivery"],
  WAITER: ["order", "billing"],
};

/** Credential and pairing formats. The fingerprint check is 12 hex digits (48 bits). */
export const TERMINAL_CREDENTIAL_PATTERN = /^stl1\.[A-Za-z0-9_-]{43}$/;
const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIRING_CODE_PATTERN = /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/;

export class TerminalError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type RegisteredTerminal = {
  id: string;
  name: string;
  terminalType: TerminalType;
  allowedWorkflows: Workflow[];
  registeredAt: string;
  lastSeenAt: string | null;
  lastAddress: string | null;
  revokedAt: string | null;
};

type TerminalRow = {
  id: string;
  name: string;
  terminal_type: TerminalType;
  allowed_workflows_json: string;
  credential_hash: string;
  registered_at: string;
  last_seen_at: string | null;
  last_address: string | null;
  revoked_at: string | null;
};

const toTerminal = (row: TerminalRow): RegisteredTerminal => ({
  id: row.id,
  name: row.name,
  terminalType: row.terminal_type,
  allowedWorkflows: JSON.parse(row.allowed_workflows_json) as Workflow[],
  registeredAt: row.registered_at,
  lastSeenAt: row.last_seen_at,
  lastAddress: row.last_address,
  revokedAt: row.revoked_at,
});

function randomCode() {
  const bytes = randomBytes(12);
  const chars = Array.from(bytes, (byte) => PAIRING_ALPHABET[byte % PAIRING_ALPHABET.length]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}-${chars.slice(8).join("")}`;
}

export function normaliseWorkflows(type: TerminalType, requested?: unknown): Workflow[] {
  if (requested === undefined || requested === null) return [...DEFAULT_WORKFLOWS[type]];
  if (!Array.isArray(requested) || requested.length > ALL_WORKFLOWS.length)
    throw new TerminalError(400, "INVALID_WORKFLOWS", "Give the device's workflows as a list");
  const set = new Set<Workflow>();
  for (const value of requested) {
    if (!ALL_WORKFLOWS.includes(value as Workflow))
      throw new TerminalError(400, "INVALID_WORKFLOWS", `Unknown workflow ${String(value)}`);
    set.add(value as Workflow);
  }
  return ALL_WORKFLOWS.filter((workflow) => set.has(workflow));
}

export class TerminalRegistry {
  /** Failed pairing attempts per network address (in memory; reset on restart is acceptable). */
  private readonly pairingFailures = new Map<string, { count: number; lockedUntil: number }>();

  constructor(
    private readonly database: LocalSqliteDatabase,
    private readonly pepper: string,
    private readonly options: {
      pairingMinutes: number;
      maximumPairingFailures: number;
      lockoutMinutes: number;
      now?: () => Date;
    },
  ) {}

  private now() {
    return this.options.now?.() ?? new Date();
  }

  private hash(kind: string, value: string) {
    return createHmac("sha256", this.pepper)
      .update(kind)
      .update("\u0000")
      .update(value)
      .digest("hex");
  }

  private audit(actorId: string | null, action: string, outcome: string, detail: object = {}) {
    this.database.run(
      "INSERT INTO local_audit_log (id,recorded_at,actor_id,action,outcome,detail_json) VALUES (?,?,?,?,?,?)",
      randomUUID(),
      this.now().toISOString(),
      actorId,
      action,
      outcome,
      JSON.stringify(detail),
    );
  }

  createPairingCode(input: {
    actorId: string;
    terminalType: string;
    name: string;
    allowedWorkflows?: unknown;
  }) {
    if (!TERMINAL_TYPES.includes(input.terminalType as TerminalType))
      throw new TerminalError(400, "INVALID_TERMINAL_TYPE", "Choose a valid device type");
    const type = input.terminalType as TerminalType;
    const name = input.name.trim();
    if (name.length < 2 || name.length > 60)
      throw new TerminalError(400, "INVALID_NAME", "Give the device a name of 2 to 60 characters");
    const workflows = normaliseWorkflows(type, input.allowedWorkflows);
    const code = randomCode();
    const now = this.now();
    const expiresAt = new Date(now.getTime() + this.options.pairingMinutes * 60_000).toISOString();
    this.database.write(() => {
      // Expired and used codes are not kept around.
      this.database.run(
        "DELETE FROM local_pairing_codes WHERE expires_at < ? OR used_at IS NOT NULL",
        now.toISOString(),
      );
      this.database.run(
        `INSERT INTO local_pairing_codes (code_hash, terminal_type, name, allowed_workflows_json,
           created_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?)`,
        this.hash("pairing", code),
        type,
        name,
        JSON.stringify(workflows),
        input.actorId,
        now.toISOString(),
        expiresAt,
      );
      this.audit(input.actorId, "LAN_PAIRING_CODE_CREATED", "OK", { type, name, workflows });
    });
    return { code, expiresAt, terminalType: type, name, allowedWorkflows: workflows };
  }

  /** Exchanges a pairing code for the device's credential. Single use. */
  redeem(input: { code: string; address: string }) {
    const now = this.now();
    const throttle = this.pairingFailures.get(input.address);
    if (throttle && throttle.lockedUntil > now.getTime())
      throw new TerminalError(429, "PAIRING_LOCKED", "Too many wrong codes; wait and try again");
    const code = input.code.trim().toUpperCase();
    const fail = (status: number, codeName: string, message: string) => {
      const count = (throttle?.count ?? 0) + 1;
      const locked = count >= this.options.maximumPairingFailures;
      this.pairingFailures.set(input.address, {
        count: locked ? 0 : count,
        lockedUntil: locked ? now.getTime() + this.options.lockoutMinutes * 60_000 : 0,
      });
      this.audit(null, "LAN_PAIRING", codeName, { address: input.address });
      return new TerminalError(status, codeName, message);
    };
    if (!PAIRING_CODE_PATTERN.test(code))
      throw fail(400, "INVALID_PAIRING_CODE", "That pairing code is not valid");
    const hash = this.hash("pairing", code);
    // Refusals are decided inside the transaction but recorded after it, so the audit row of a
    // refused attempt is not rolled back with it.
    const outcome = this.database.write(() => {
      const row = this.database.get<{
        code_hash: string;
        terminal_type: TerminalType;
        name: string;
        allowed_workflows_json: string;
        created_by: string;
        expires_at: string;
        used_at: string | null;
      }>("SELECT * FROM local_pairing_codes WHERE code_hash=?", hash);
      if (!row || !timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(hash)))
        return {
          refused: [401, "INVALID_PAIRING_CODE", "That pairing code is not valid"] as const,
        };
      if (row.used_at)
        return {
          refused: [409, "PAIRING_CODE_USED", "That pairing code was already used"] as const,
        };
      if (Date.parse(row.expires_at) <= now.getTime())
        return {
          refused: [
            410,
            "PAIRING_CODE_EXPIRED",
            "That pairing code has expired; make a new one",
          ] as const,
        };
      const id = randomUUID();
      const credential = `stl1.${randomBytes(32).toString("base64url")}`;
      this.database.run(
        `INSERT INTO local_terminals (id, name, terminal_type, allowed_workflows_json, credential_hash,
           registered_by, registered_at, last_seen_at, last_address) VALUES (?,?,?,?,?,?,?,?,?)`,
        id,
        row.name,
        row.terminal_type,
        row.allowed_workflows_json,
        this.hash("terminal", credential),
        row.created_by,
        now.toISOString(),
        now.toISOString(),
        input.address,
      );
      this.database.run(
        "UPDATE local_pairing_codes SET used_at=?, terminal_id=? WHERE code_hash=?",
        now.toISOString(),
        id,
        hash,
      );
      this.pairingFailures.delete(input.address);
      this.audit(row.created_by, "LAN_TERMINAL_REGISTERED", "OK", {
        terminalId: id,
        type: row.terminal_type,
        name: row.name,
        address: input.address,
      });
      return {
        credential,
        terminal: toTerminal(
          this.database.get<TerminalRow>("SELECT * FROM local_terminals WHERE id=?", id)!,
        ),
      };
    });
    if ("refused" in outcome && outcome.refused) {
      const [status, codeName, message] = outcome.refused;
      throw fail(status, codeName, message);
    }
    return outcome;
  }

  /** Throws unless the credential belongs to a registered, unrevoked device. */
  authenticate(credential: string | null | undefined, address: string): RegisteredTerminal {
    if (!credential || !TERMINAL_CREDENTIAL_PATTERN.test(credential))
      throw new TerminalError(401, "TERMINAL_CREDENTIAL_REQUIRED", "This device is not registered");
    const hash = this.hash("terminal", credential);
    const row = this.database.get<TerminalRow>(
      "SELECT * FROM local_terminals WHERE credential_hash=?",
      hash,
    );
    if (!row || !timingSafeEqual(Buffer.from(row.credential_hash), Buffer.from(hash)))
      throw new TerminalError(401, "TERMINAL_UNKNOWN", "This device is not registered");
    if (row.revoked_at)
      throw new TerminalError(403, "TERMINAL_REVOKED", "This device was removed from the branch");
    const now = this.now();
    // Bounded write cost: last-seen is refreshed at most once a minute or when the address moves.
    if (
      !row.last_seen_at ||
      now.getTime() - Date.parse(row.last_seen_at) > 60_000 ||
      row.last_address !== address
    )
      this.database.run(
        "UPDATE local_terminals SET last_seen_at=?, last_address=? WHERE id=?",
        now.toISOString(),
        address,
        row.id,
      );
    return toTerminal({ ...row, last_seen_at: now.toISOString(), last_address: address });
  }

  list() {
    return this.database
      .all<TerminalRow>("SELECT * FROM local_terminals ORDER BY registered_at")
      .map(toTerminal);
  }

  revoke(input: { terminalId: string; actorId: string; reason: string }) {
    const reason = input.reason.trim();
    if (reason.length < 3 || reason.length > 300)
      throw new TerminalError(400, "REASON_REQUIRED", "Give a reason of 3 to 300 characters");
    const stamp = this.now().toISOString();
    return this.database.write(() => {
      const changed = this.database.run(
        `UPDATE local_terminals SET revoked_at=?, revoked_by=?, revoke_reason=?
         WHERE id=? AND revoked_at IS NULL`,
        stamp,
        input.actorId,
        reason,
        input.terminalId,
      );
      if (!changed.changes) {
        const exists = this.database.get(
          "SELECT id FROM local_terminals WHERE id=?",
          input.terminalId,
        );
        if (!exists) throw new TerminalError(404, "TERMINAL_UNKNOWN", "No such device");
        return { revoked: false };
      }
      this.database.run(
        "UPDATE local_sessions SET revoked_at=? WHERE terminal_id=? AND revoked_at IS NULL",
        stamp,
        input.terminalId,
      );
      this.audit(input.actorId, "LAN_TERMINAL_REVOKED", "OK", {
        terminalId: input.terminalId,
        reason,
      });
      return { revoked: true };
    });
  }
}

/** The workflow a transaction command belongs to, or null when it is not a local command. */
export function workflowOf(action: string): Workflow | null {
  return localCommandPolicies[action]?.workflow ?? null;
}
