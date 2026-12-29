import { personalRoleSql } from "@/platform/personal-access";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { ServerActor } from "@/lib/seramet-auth";
import type { PermissionCode } from "@/platform/types";
import { verifyPin } from "@/server/pos-auth-service";
import type { RuntimeConfig } from "@/local-runtime/config";
import type { LocalSqliteDatabase } from "@/local-runtime/database";
import type { PinVault } from "@/local-runtime/pin-vault";

/**
 * Offline sign-in (docs/hybrid/phase-3/OFFLINE_AUTHENTICATION.md).
 *
 * A cashier signs in with the same PIN as online. The PIN is checked against the PBKDF2
 * verifier the cloud stores (downloaded at bootstrap, never a PIN), with the cloud's own
 * verification function. The verifier is stored sealed (src/local-runtime/pin-vault.ts) and is
 * opened only in memory for the check. A successful sign-in returns a random session token;
 * only its keyed hash is stored. Permissions are the staff member's cached roles, usable only while their
 * authorisation was confirmed by the cloud within the configured offline period, so a revoked
 * person cannot sign in indefinitely. Failures are throttled per person and per installation.
 */
export class LocalAuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Installation-wide brute-force bound, on top of the per-person lock. */
const GLOBAL_FAILURE_WINDOW_MS = 10 * 60_000;
const GLOBAL_FAILURE_LIMIT = 30;

type Installation = { tenant_id: string; branch_id: string; device_id: string; state: string };

export class LocalAuthService {
  constructor(
    private readonly database: LocalSqliteDatabase,
    private readonly config: RuntimeConfig,
    private readonly pepper: string,
    private readonly pinVault: PinVault,
  ) {}

  private tokenHash(token: string) {
    return createHash("sha256").update(this.pepper).update("\u0000").update(token).digest("hex");
  }

  private installation() {
    const row = this.database.get<Installation>(
      "SELECT tenant_id, branch_id, device_id, state FROM local_installation WHERE id=1",
    );
    if (!row || row.state !== "READY")
      throw new LocalAuthError(503, "INSTALLATION_NOT_READY", "This till has not been set up yet");
    return row;
  }

  private audit(actorId: string | null, action: string, outcome: string, detail: object = {}) {
    this.database.run(
      "INSERT INTO local_audit_log (id,recorded_at,actor_id,action,outcome,detail_json) VALUES (?,?,?,?,?,?)",
      randomUUID(),
      new Date().toISOString(),
      actorId,
      action,
      outcome,
      JSON.stringify(detail),
    );
  }

  private throttle(subject: string, now: number) {
    const row = this.database.get<{ failures: number; locked_until: string | null }>(
      "SELECT failures, locked_until FROM local_login_throttle WHERE subject=?",
      subject,
    );
    if (row?.locked_until && Date.parse(row.locked_until) > now)
      throw new LocalAuthError(423, "SIGN_IN_LOCKED", "Too many wrong PINs; try again later");
  }

  private recordFailure(subject: string, limit: number, lockMs: number, now: number) {
    const row = this.database.get<{ failures: number; updated_at: string }>(
      "SELECT failures, updated_at FROM local_login_throttle WHERE subject=?",
      subject,
    );
    // Failures older than the window no longer count, so ordinary typos spread over days do not
    // add up to a branch-wide lockout.
    const stale = !row || now - Date.parse(row.updated_at) > lockMs;
    const failures = (stale ? 0 : row.failures) + 1;
    const locked = failures >= limit ? new Date(now + lockMs).toISOString() : null;
    this.database.run(
      `INSERT INTO local_login_throttle (subject, failures, locked_until, updated_at) VALUES (?,?,?,?)
       ON CONFLICT(subject) DO UPDATE SET failures=excluded.failures, locked_until=excluded.locked_until,
         updated_at=excluded.updated_at`,
      subject,
      locked ? 0 : failures,
      locked,
      new Date(now).toISOString(),
    );
  }

  async signInWithPin(input: {
    userId: string;
    pin: string;
    now?: Date;
    /** Phase 5: the branch device the person signs in on (null: the hub's own loopback API). */
    terminalId?: string | null;
  }) {
    const now = (input.now ?? new Date()).getTime();
    const installation = this.installation();
    if (!/^\d{4,6}$/.test(input.pin))
      throw new LocalAuthError(400, "INVALID_PIN_FORMAT", "Enter your 4 or 6 digit PIN");
    if (!/^[A-Za-z0-9_.:@-]{1,200}$/.test(input.userId))
      throw new LocalAuthError(400, "INVALID_REQUEST", "Choose who is signing in");
    const userSubject = `user:${input.userId}`;
    const globalSubject = "installation";
    this.throttle(globalSubject, now);
    this.throttle(userSubject, now);
    // PIN checks are asynchronous, so failures are recorded only after the await. Count attempts
    // still in flight against the limits, or a burst of parallel requests would all pass the
    // throttle before the first failure is written.
    this.reserveAttempt(
      userSubject,
      this.config.auth.maximumFailures,
      this.config.auth.lockoutMinutes * 60_000,
      now,
    );
    try {
      this.reserveAttempt(globalSubject, GLOBAL_FAILURE_LIMIT, GLOBAL_FAILURE_WINDOW_MS, now);
    } catch (error) {
      this.releaseAttempt(userSubject);
      throw error;
    }
    try {
      return await this.verifyAndOpenSession(input, now, installation, userSubject, globalSubject);
    } finally {
      this.releaseAttempt(userSubject);
      this.releaseAttempt(globalSubject);
    }
  }

  private readonly attemptsInFlight = new Map<string, number>();

  private reserveAttempt(subject: string, limit: number, windowMs: number, now: number) {
    const row = this.database.get<{ failures: number; updated_at: string }>(
      "SELECT failures, updated_at FROM local_login_throttle WHERE subject=?",
      subject,
    );
    const counted = row && now - Date.parse(row.updated_at) <= windowMs ? Number(row.failures) : 0;
    const inFlight = this.attemptsInFlight.get(subject) ?? 0;
    if (counted + inFlight >= limit)
      throw new LocalAuthError(429, "SIGN_IN_BUSY", "Too many PIN attempts at once; try again");
    this.attemptsInFlight.set(subject, inFlight + 1);
  }

  private releaseAttempt(subject: string) {
    const left = (this.attemptsInFlight.get(subject) ?? 1) - 1;
    if (left > 0) this.attemptsInFlight.set(subject, left);
    else this.attemptsInFlight.delete(subject);
  }

  private async verifyAndOpenSession(
    input: { userId: string; pin: string; terminalId?: string | null },
    now: number,
    installation: Installation,
    userSubject: string,
    globalSubject: string,
  ) {
    const user = this.database.get<{
      id: string;
      name: string;
      active: number;
      algorithm: string | null;
      algorithm_version: number | null;
      iterations: number | null;
      salt_base64: string | null;
      hash_base64: string | null;
      locked_until: string | null;
      must_change: number | null;
      temporary: number | null;
      assigned: number;
      verified_at: string | null;
    }>(
      `SELECT u.id, u.name, u.active, c.algorithm, c.algorithm_version, c.iterations, c.salt_base64,
              c.hash_base64, c.locked_until, c.must_change, c.temporary,
              EXISTS (SELECT 1 FROM user_branches b WHERE b.tenant_id=u.tenant_id AND b.user_id=u.id
                      AND b.branch_id=?) AS assigned,
              a.verified_at
       FROM users u
       LEFT JOIN employee_pin_credentials c ON c.tenant_id=u.tenant_id AND c.user_id=u.id
       LEFT JOIN local_staff_authorisation a ON a.user_id=u.id
       WHERE u.tenant_id=? AND u.id=?`,
      installation.branch_id,
      installation.tenant_id,
      input.userId,
    );
    const fail = (code: string, message: string, status = 401): never => {
      this.recordFailure(
        userSubject,
        this.config.auth.maximumFailures,
        this.config.auth.lockoutMinutes * 60_000,
        now,
      );
      this.recordFailure(globalSubject, GLOBAL_FAILURE_LIMIT, GLOBAL_FAILURE_WINDOW_MS, now);
      this.audit(input.userId, "LOCAL_SIGN_IN", code);
      throw new LocalAuthError(status, code, message);
    };
    // One message for unknown person, wrong PIN and no PIN: no account enumeration.
    if (!user || !user.active || !user.assigned || !user.hash_base64)
      return fail("SIGN_IN_FAILED", "That PIN is not right");
    if (user.locked_until && Date.parse(user.locked_until) > now)
      throw new LocalAuthError(423, "SIGN_IN_LOCKED", "This PIN is locked; ask a manager");
    // Opened only here, in memory. A value that is not sealed with this till's key (planted in
    // the file, or from another PC) never verifies.
    const salt = this.pinVault.open(
      user.salt_base64,
      installation.tenant_id,
      user.id,
      "salt_base64",
    );
    const hash = this.pinVault.open(
      user.hash_base64,
      installation.tenant_id,
      user.id,
      "hash_base64",
    );
    if (salt === null || hash === null) {
      this.audit(user.id, "LOCAL_SIGN_IN", "PIN_VERIFIER_UNREADABLE");
      return fail("SIGN_IN_FAILED", "That PIN is not right");
    }
    const valid = await verifyPin(input.pin, {
      algorithm: user.algorithm ?? "",
      algorithm_version: Number(user.algorithm_version ?? 1),
      iterations: Number(user.iterations ?? 0),
      salt_base64: salt,
      hash_base64: hash,
    });
    if (!valid) return fail("SIGN_IN_FAILED", "That PIN is not right");
    if (user.must_change || user.temporary)
      throw new LocalAuthError(
        403,
        "PIN_CHANGE_REQUIRES_CLOUD",
        "This PIN must be changed while the till is online",
      );
    const verifiedAt = user.verified_at ? Date.parse(user.verified_at) : 0;
    if (now - verifiedAt > this.config.auth.offlineAuthorisationHours * 3_600_000) {
      this.audit(user.id, "LOCAL_SIGN_IN", "OFFLINE_AUTHORISATION_EXPIRED");
      throw new LocalAuthError(
        403,
        "OFFLINE_AUTHORISATION_EXPIRED",
        "Your access has not been confirmed online recently; connect the till to the internet",
      );
    }
    this.database.run("DELETE FROM local_login_throttle WHERE subject=?", userSubject);
    const token = randomBytes(32).toString("base64url");
    const createdAt = new Date(now).toISOString();
    this.database.run(
      `INSERT INTO local_sessions (token_hash,user_id,tenant_id,branch_id,auth_method,created_at,expires_at,idle_expires_at,terminal_id)
       VALUES (?,?,?,?,'PIN',?,?,?,?)`,
      this.tokenHash(token),
      user.id,
      installation.tenant_id,
      installation.branch_id,
      createdAt,
      new Date(now + this.config.auth.sessionHours * 3_600_000).toISOString(),
      new Date(now + this.config.auth.idleMinutes * 60_000).toISOString(),
      input.terminalId ?? null,
    );
    this.audit(
      user.id,
      "LOCAL_SIGN_IN",
      "OK",
      input.terminalId ? { terminalId: input.terminalId } : {},
    );
    const actor = this.actorFor(user.id, installation);
    return {
      token,
      expiresAt: new Date(now + this.config.auth.sessionHours * 3_600_000).toISOString(),
      user: { id: actor.id, name: actor.name, role: actor.role, permissions: actor.permissions },
    };
  }

  /** Builds the same actor shape the cloud builds for a PIN session (pos-auth-service). */
  actorFor(userId: string, installation = this.installation()): ServerActor {
    const user = this.database.get<{ id: string; name: string }>(
      "SELECT id, name FROM users WHERE tenant_id=? AND id=? AND active=1",
      installation.tenant_id,
      userId,
    );
    if (!user) throw new LocalAuthError(401, "SESSION_INVALID", "Sign in again");
    const roles = this.database.all<{ id: string; name: string }>(
      `SELECT r.id, r.name FROM user_roles ur JOIN roles r ON r.tenant_id=ur.tenant_id AND r.id=ur.role_id
       WHERE ur.tenant_id=? AND ur.user_id=? AND r.active=1 
         ORDER BY CASE WHEN ${personalRoleSql} THEN 1 ELSE 0 END, r.name`,
      installation.tenant_id,
      userId,
    );
    const granted = this.database.all<{ permission_code: string }>(
      `SELECT DISTINCT rp.permission_code FROM user_roles ur JOIN role_permissions rp
         ON rp.tenant_id=ur.tenant_id AND rp.role_id=ur.role_id
       JOIN roles r ON r.tenant_id=ur.tenant_id AND r.id=ur.role_id AND r.active=1
       WHERE ur.tenant_id=? AND ur.user_id=?`,
      installation.tenant_id,
      userId,
    );
    const branch = this.database.get<{ name: string }>(
      "SELECT name FROM branches WHERE tenant_id=? AND id=?",
      installation.tenant_id,
      installation.branch_id,
    );
    return {
      id: user.id,
      name: user.name,
      tenantId: installation.tenant_id,
      deviceId: installation.device_id,
      roleIds: roles.map((role) => role.id),
      permissions: granted.map((row) => row.permission_code as PermissionCode),
      assignedBranchIds: [installation.branch_id],
      assignedBranches: [
        {
          id: installation.branch_id,
          name: branch?.name ?? installation.branch_id,
          isPrimary: true,
        },
      ],
      primaryBranchId: installation.branch_id,
      branchScope: { type: "BRANCH", branchId: installation.branch_id },
      branchId: installation.branch_id,
      branch: branch?.name ?? installation.branch_id,
      role: roles[0]?.name ?? "Employee",
      authLevel: "POS_PIN",
      salesTerminal: true,
    };
  }

  /**
   * `terminalId` is the device the request came from (null for the hub's own loopback API). A
   * session only works from the device it was signed in on (Phase 5).
   */
  authenticate(
    token: string | null | undefined,
    now = new Date(),
    terminalId: string | null = null,
  ) {
    if (!token || token.length < 20 || token.length > 200)
      throw new LocalAuthError(401, "SESSION_REQUIRED", "Sign in with your PIN");
    const hash = this.tokenHash(token);
    const session = this.database.get<{
      token_hash: string;
      user_id: string;
      expires_at: string;
      idle_expires_at: string;
      revoked_at: string | null;
      terminal_id: string | null;
    }>(
      "SELECT token_hash, user_id, expires_at, idle_expires_at, revoked_at, terminal_id FROM local_sessions WHERE token_hash=?",
      hash,
    );
    if (
      !session ||
      !timingSafeEqual(Buffer.from(session.token_hash), Buffer.from(hash)) ||
      session.revoked_at ||
      (session.terminal_id ?? null) !== terminalId ||
      Date.parse(session.expires_at) <= now.getTime() ||
      Date.parse(session.idle_expires_at) <= now.getTime()
    )
      throw new LocalAuthError(401, "SESSION_EXPIRED", "Your session ended; sign in again");
    const verified = this.database.get<{ verified_at: string }>(
      "SELECT verified_at FROM local_staff_authorisation WHERE user_id=?",
      session.user_id,
    );
    if (
      !verified ||
      now.getTime() - Date.parse(verified.verified_at) >
        this.config.auth.offlineAuthorisationHours * 3_600_000
    )
      throw new LocalAuthError(
        403,
        "OFFLINE_AUTHORISATION_EXPIRED",
        "Connect the till to confirm your access",
      );
    this.database.run(
      "UPDATE local_sessions SET idle_expires_at=? WHERE token_hash=?",
      new Date(now.getTime() + this.config.auth.idleMinutes * 60_000).toISOString(),
      hash,
    );
    const actor = this.actorFor(session.user_id);
    return { ...actor, sessionId: hash.slice(0, 32) };
  }

  /** Hours since the cloud last confirmed this person's access (for sensitive operations). */
  authorisationAgeHours(userId: string, now = new Date()) {
    const verified = this.database.get<{ verified_at: string }>(
      "SELECT verified_at FROM local_staff_authorisation WHERE user_id=?",
      userId,
    );
    return verified ? (now.getTime() - Date.parse(verified.verified_at)) / 3_600_000 : Infinity;
  }

  signOut(token: string) {
    this.database.run(
      "UPDATE local_sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL",
      new Date().toISOString(),
      this.tokenHash(token),
    );
  }

  /** Signs out everyone (after a restore, a staff refresh that removed people, or revocation). */
  revokeSessions(userIds?: string[]) {
    const stamp = new Date().toISOString();
    if (!userIds) {
      this.database.run("UPDATE local_sessions SET revoked_at=? WHERE revoked_at IS NULL", stamp);
      return;
    }
    for (const userId of userIds)
      this.database.run(
        "UPDATE local_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL",
        stamp,
        userId,
      );
  }

  /** Staff who may sign in here (for the PIN pad). Names only. */
  listStaff() {
    const installation = this.installation();
    return this.database.all<{ id: string; name: string }>(
      `SELECT u.id, u.name FROM users u
       JOIN user_branches b ON b.tenant_id=u.tenant_id AND b.user_id=u.id AND b.branch_id=?
       JOIN employee_pin_credentials c ON c.tenant_id=u.tenant_id AND c.user_id=u.id
       WHERE u.tenant_id=? AND u.active=1 ORDER BY u.name`,
      installation.branch_id,
      installation.tenant_id,
    );
  }

  pruneSessions(now = new Date()) {
    const cutoff = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    this.database.run("DELETE FROM local_sessions WHERE expires_at < ?", cutoff);
  }
}
