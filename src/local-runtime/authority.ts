import { randomUUID } from "node:crypto";
import type { RuntimeConfig } from "@/local-runtime/config";
import type { LocalSqliteDatabase } from "@/local-runtime/database";

/**
 * Transaction authority (docs/hybrid/phase-3/TRANSACTION_AUTHORITY.md).
 *
 * Phase 3 is a single-authority model. An installation starts in SHADOW: it keeps a local copy
 * and can answer reads, but writes nothing of business value. Local writes need LOCAL_AUTHORITY,
 * granted explicitly with a reason by a manager, which opens a new epoch with a fresh fencing
 * token. Every local commit re-checks the epoch and token inside its own database transaction,
 * so a commit that raced a suspension fails instead of committing under a stale grant.
 *
 * A cloud lease cannot guarantee exclusive ownership once the network is gone, so Phase 3 does
 * not pretend to coordinate with the cloud: local authority is refused outright for a
 * production installation (until Phase 4 certifies ingestion and conflict handling), and even
 * under authority the installation only changes records it created itself (`local_owned_records`).
 */
export type AuthorityMode = "SHADOW" | "LOCAL_AUTHORITY" | "SUSPENDED";

export type AuthorityState = {
  mode: AuthorityMode;
  epoch: number;
  fencingToken: string | null;
  grantedBy: string | null;
  grantedAt: string | null;
  reason: string | null;
};

export class AuthorityError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class AuthorityService {
  constructor(
    private readonly database: LocalSqliteDatabase,
    private readonly config: RuntimeConfig,
  ) {}

  current(): AuthorityState {
    const row = this.database.get<{
      mode: AuthorityMode;
      epoch: number;
      fencing_token: string | null;
      granted_by: string | null;
      granted_at: string | null;
      reason: string | null;
    }>(
      "SELECT mode, epoch, fencing_token, granted_by, granted_at, reason FROM local_authority WHERE id=1",
    );
    if (!row)
      return {
        mode: "SHADOW",
        epoch: 0,
        fencingToken: null,
        grantedBy: null,
        grantedAt: null,
        reason: null,
      };
    return {
      mode: row.mode,
      epoch: Number(row.epoch),
      fencingToken: row.fencing_token,
      grantedBy: row.granted_by,
      grantedAt: row.granted_at,
      reason: row.reason,
    };
  }

  /** Throws unless local business writes are allowed right now. */
  requireLocalAuthority() {
    const state = this.current();
    if (state.mode !== "LOCAL_AUTHORITY" || !state.fencingToken)
      throw new AuthorityError(
        409,
        "LOCAL_WRITE_AUTHORITY_REQUIRED",
        state.mode === "SUSPENDED"
          ? "Local selling is suspended on this till"
          : "This till is not authorised to record sales locally",
      );
    return state as AuthorityState & { fencingToken: string };
  }

  grant(input: { actorId: string; reason: string }) {
    if (this.config.environment === "production")
      throw new AuthorityError(
        403,
        "LOCAL_AUTHORITY_NOT_CERTIFIED",
        "Local transaction authority is not certified for production installations yet",
      );
    const reason = input.reason.trim();
    if (reason.length < 5 || reason.length > 300)
      throw new AuthorityError(400, "REASON_REQUIRED", "Give a reason of 5 to 300 characters");
    return this.transition("LOCAL_AUTHORITY", input.actorId, reason, true);
  }

  /** Stops new local writes. Records created under authority stay the installation's. */
  suspend(input: { actorId: string; reason: string }) {
    const reason = input.reason.trim() || "Suspended";
    return this.transition("SUSPENDED", input.actorId, reason.slice(0, 300), false);
  }

  private transition(mode: AuthorityMode, actorId: string, reason: string, newEpoch: boolean) {
    const installation = this.database.get<{ state: string }>(
      "SELECT state FROM local_installation WHERE id=1",
    );
    if (installation?.state !== "READY")
      throw new AuthorityError(409, "INSTALLATION_NOT_READY", "Initialise the installation first");
    const stamp = new Date().toISOString();
    return this.database.write(() => {
      const previous = this.current();
      const epoch = newEpoch ? previous.epoch + 1 : previous.epoch;
      const token = newEpoch ? randomUUID() : null;
      this.database.run(
        `INSERT INTO local_authority (id, mode, epoch, fencing_token, granted_by, granted_at, reason, updated_at)
         VALUES (1,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET mode=excluded.mode, epoch=excluded.epoch,
           fencing_token=excluded.fencing_token, granted_by=excluded.granted_by,
           granted_at=excluded.granted_at, reason=excluded.reason, updated_at=excluded.updated_at`,
        mode,
        epoch,
        token,
        actorId,
        stamp,
        reason,
        stamp,
      );
      this.database.run(
        "INSERT INTO local_authority_history (epoch, mode, actor_id, reason, recorded_at) VALUES (?,?,?,?,?)",
        epoch,
        mode,
        actorId,
        reason,
        stamp,
      );
      return this.current();
    });
  }
}
