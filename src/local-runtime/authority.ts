import { randomUUID } from "node:crypto";
import type { RuntimeConfig } from "@/local-runtime/config";
import type { LocalSqliteDatabase } from "@/local-runtime/database";
import { assessReadiness } from "@/local-runtime/readiness";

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
  /** Phase 4: LOCAL (Phase 3 grant on the till) or CLOUD (an epoch the cloud issued). */
  source: "LOCAL" | "CLOUD";
  cloudConfirmed: boolean;
  handoverRequested: boolean;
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

/** Phase 5: refuses authority until the installation's data is proven whole (readiness.ts). */
function requireReadiness(database: LocalSqliteDatabase) {
  const readiness = assessReadiness(database);
  if (!readiness.ready)
    throw new AuthorityError(
      409,
      "INSTALLATION_NOT_VERIFIED",
      `This till's data is not verified yet: ${readiness.checks
        .filter((check) => !check.ok)
        .map((check) => check.detail)
        .join("; ")}`,
    );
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
      source: "LOCAL" | "CLOUD";
      cloud_confirmed: number;
      handover_requested: number;
    }>(
      `SELECT mode, epoch, fencing_token, granted_by, granted_at, reason, source, cloud_confirmed,
              handover_requested FROM local_authority WHERE id=1`,
    );
    if (!row)
      return {
        mode: "SHADOW",
        epoch: 0,
        fencingToken: null,
        grantedBy: null,
        grantedAt: null,
        reason: null,
        source: "LOCAL",
        cloudConfirmed: false,
        handoverRequested: false,
      };
    return {
      mode: row.mode,
      epoch: Number(row.epoch),
      fencingToken: row.fencing_token,
      grantedBy: row.granted_by,
      grantedAt: row.granted_at,
      reason: row.reason,
      source: row.source,
      cloudConfirmed: Number(row.cloud_confirmed) === 1,
      handoverRequested: Number(row.handover_requested) === 1,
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
    requireReadiness(this.database);
    return this.transition("LOCAL_AUTHORITY", input.actorId, reason, true);
  }

  /** Stops new local writes. Records created under authority stay the installation's. */
  suspend(input: { actorId: string; reason: string }) {
    const reason = input.reason.trim() || "Suspended";
    return this.transition("SUSPENDED", input.actorId, reason.slice(0, 300), false);
  }

  /**
   * Phase 4: stores the epoch the cloud issued for this installation (docs/hybrid/phase-4/
   * TRANSACTION_AUTHORITY_MODEL.md), durably and before confirming it, but without selling: the
   * cloud keeps the branch until the confirmation hands it over, so the installation stays SHADOW
   * with the token until `activateCloudEpoch`. The cloud's epoch replaces any local one; a lower or
   * equal epoch than one already used here is refused, so an old grant can never be replayed.
   */
  receiveCloudEpoch(input: { epoch: number; fencingToken: string; grantedAt: string }) {
    if (this.config.environment === "production")
      throw new AuthorityError(
        403,
        "LOCAL_AUTHORITY_NOT_CERTIFIED",
        "Local transaction authority is not certified for production installations yet",
      );
    const installation = this.database.get<{ state: string }>(
      "SELECT state FROM local_installation WHERE id=1",
    );
    if (installation?.state !== "READY")
      throw new AuthorityError(409, "INSTALLATION_NOT_READY", "Initialise the installation first");
    const already = this.current();
    if (!(already.source === "CLOUD" && already.epoch === input.epoch))
      requireReadiness(this.database);
    const stamp = new Date().toISOString();
    return this.database.write(() => {
      const previous = this.current();
      if (previous.source === "CLOUD" && previous.epoch === input.epoch) return previous;
      const used = this.database.get<{ epoch: number }>(
        "SELECT COALESCE(MAX(epoch), 0) AS epoch FROM local_authority_history",
      );
      if (input.epoch <= Number(used?.epoch ?? 0))
        throw new AuthorityError(
          409,
          "EPOCH_ALREADY_USED",
          "This authority epoch was already used here",
        );
      this.database.run(
        `INSERT INTO local_authority (id, mode, epoch, fencing_token, granted_by, granted_at, reason,
           updated_at, source, cloud_confirmed, handover_requested)
         VALUES (1,'SHADOW',?,?,'cloud',?,?,?,'CLOUD',0,0)
         ON CONFLICT(id) DO UPDATE SET mode=excluded.mode, epoch=excluded.epoch,
           fencing_token=excluded.fencing_token, granted_by=excluded.granted_by,
           granted_at=excluded.granted_at, reason=excluded.reason, updated_at=excluded.updated_at,
           source='CLOUD', cloud_confirmed=0, handover_requested=0`,
        input.epoch,
        input.fencingToken,
        input.grantedAt,
        "Granted by the cloud, awaiting confirmation",
        stamp,
      );
      this.database.run(
        "INSERT INTO local_authority_history (epoch, mode, actor_id, reason, recorded_at) VALUES (?,?,?,?,?)",
        input.epoch,
        "SHADOW",
        "cloud",
        "Cloud lease received",
        stamp,
      );
      return this.current();
    });
  }

  markCloudConfirmed(epoch: number) {
    this.database.run(
      "UPDATE local_authority SET cloud_confirmed=1 WHERE id=1 AND epoch=? AND source='CLOUD'",
      epoch,
    );
  }

  /**
   * Starts selling under a received cloud epoch, once the cloud has handed the branch over (its
   * confirmation succeeded, or its view shows the branch LOCAL at this epoch). Only a received
   * epoch (SHADOW with its token, no handover asked) moves; anything else is left as it is.
   */
  activateCloudEpoch(epoch: number) {
    const state = this.current();
    if (
      state.source !== "CLOUD" ||
      state.epoch !== epoch ||
      state.mode !== "SHADOW" ||
      !state.fencingToken ||
      state.handoverRequested
    )
      return state;
    const stamp = new Date().toISOString();
    return this.database.write(() => {
      this.database.run(
        `UPDATE local_authority SET mode='LOCAL_AUTHORITY', cloud_confirmed=1,
           reason='Granted by the cloud', updated_at=?
         WHERE id=1 AND epoch=? AND source='CLOUD' AND mode='SHADOW' AND handover_requested=0
           AND fencing_token IS NOT NULL`,
        stamp,
        epoch,
      );
      this.database.run(
        "INSERT INTO local_authority_history (epoch, mode, actor_id, reason, recorded_at) VALUES (?,?,?,?,?)",
        epoch,
        "LOCAL_AUTHORITY",
        "cloud",
        "Cloud lease confirmed",
        stamp,
      );
      return this.current();
    });
  }

  /**
   * The cloud asked for the branch back (or took it). New sales stop at once; what was already
   * recorded is still uploaded. The epoch's token is kept for the upload and the release.
   */
  stopForHandover(input: { epoch: number; forced: boolean }) {
    const state = this.current();
    if (state.source !== "CLOUD" || state.epoch !== input.epoch) return state;
    const stamp = new Date().toISOString();
    return this.database.write(() => {
      this.database.run(
        `UPDATE local_authority SET mode='SUSPENDED', handover_requested=1, reason=?, updated_at=?
         WHERE id=1 AND epoch=?`,
        input.forced ? "The cloud took the branch back" : "The cloud asked for the branch back",
        stamp,
        input.epoch,
      );
      this.database.run(
        "INSERT INTO local_authority_history (epoch, mode, actor_id, reason, recorded_at) VALUES (?,?,?,?,?)",
        input.epoch,
        "SUSPENDED",
        "cloud",
        input.forced ? "Forced revocation" : "Handover requested",
        stamp,
      );
      return this.current();
    });
  }

  /** After the cloud accepted the release: the till is a read-only copy again. */
  completeHandover(epoch: number) {
    const stamp = new Date().toISOString();
    return this.database.write(() => {
      this.database.run(
        `UPDATE local_authority SET mode='SHADOW', fencing_token=NULL, handover_requested=0,
           reason='Handed back to the cloud', updated_at=? WHERE id=1 AND epoch=?`,
        stamp,
        epoch,
      );
      this.database.run(
        "INSERT INTO local_authority_history (epoch, mode, actor_id, reason, recorded_at) VALUES (?,?,?,?,?)",
        epoch,
        "SHADOW",
        "cloud",
        "Handed back",
        stamp,
      );
      return this.current();
    });
  }

  /** Commands of the current or a past epoch upload with the token they committed under. */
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
           granted_at=excluded.granted_at, reason=excluded.reason, updated_at=excluded.updated_at,
           source=CASE WHEN excluded.fencing_token IS NULL THEN local_authority.source ELSE 'LOCAL' END`,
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
