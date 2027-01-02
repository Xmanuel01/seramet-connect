import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";

export class PrintJobStore {
  constructor(path, { maxPending = 100, maxUnresolved = 1000, version = null } = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, printer TEXT NOT NULL,
      stage TEXT NOT NULL, payload TEXT NOT NULL, outcome TEXT, recovery_id TEXT,
      updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (
      id INTEGER PRIMARY KEY, job_id TEXT NOT NULL, stage TEXT NOT NULL,
      code TEXT NOT NULL, at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_stage ON jobs(stage);
      CREATE INDEX IF NOT EXISTS attempts_job ON attempts(job_id);
      CREATE TABLE IF NOT EXISTS recovery_authorizations (
      job_id TEXT NOT NULL, recovery_id TEXT NOT NULL,
      PRIMARY KEY(job_id,recovery_id));
      INSERT OR IGNORE INTO recovery_authorizations SELECT id,recovery_id FROM jobs WHERE recovery_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS diagnostic_outbox (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, recovery_id_hash TEXT, stage TEXT NOT NULL,
        code TEXT NOT NULL, at TEXT NOT NULL, version TEXT);
      CREATE INDEX IF NOT EXISTS diagnostic_outbox_at ON diagnostic_outbox(at);`);
    this.version = version;
    this.maxPending = maxPending;
    this.maxUnresolved = maxUnresolved;
    // A process exit during transmission cannot establish non-delivery.
    this.transaction(() => {
      for (const row of this.db.prepare("SELECT id FROM jobs WHERE stage='TRANSMITTING'").all())
        this.recordInside(row.id, "UNCERTAIN", "CRASH_DURING_SEND");
    });
  }
  enqueue(job) {
    return this.transaction(() => this.enqueueInside(job));
  }
  transaction(operation) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  enqueueInside(job) {
    const id = job.id;
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          tenantId: job.tenantId,
          branchId: job.branchId,
          printer: job.target,
          documentType: job.documentType,
          content: job.content,
          document: job.document,
          profile: job.profile,
          fallbackTarget: job.fallbackTarget,
          fallbackProfile: job.fallbackProfile,
        }),
      )
      .digest("hex");
    const existing = this.get(id);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error("ALTERED_JOB_IDENTITY");
      return existing;
    }
    if (
      this.db.prepare("SELECT COUNT(*) n FROM jobs WHERE stage IN ('QUEUED','TRANSMITTING')").get()
        .n >= this.maxPending ||
      this.db
        .prepare(
          "SELECT COUNT(*) n FROM jobs WHERE stage IN ('CREATED','ASSIGNED','QUEUED','TRANSMITTING','NOT_SENT','UNCERTAIN')",
        )
        .get().n >= this.maxUnresolved
    ) {
      throw new Error("QUEUE_CAPACITY_REACHED");
    }
    this.db
      .prepare("INSERT INTO jobs VALUES (?,?,?,'QUEUED',?,NULL,?,?)")
      .run(
        id,
        fingerprint,
        `${job.tenantId}:${job.branchId}:${job.target.id}`,
        JSON.stringify(job),
        job.recoveryId ?? null,
        new Date().toISOString(),
      );
    if (job.recoveryId)
      this.db.prepare("INSERT INTO recovery_authorizations VALUES (?,?)").run(id, job.recoveryId);
    this.recordInside(id, "CREATED", "AUTHORIZED_JOB_PERSISTED");
    this.recordInside(id, "ASSIGNED", "AUTHORIZED_TARGET_BOUND");
    this.recordInside(id, "QUEUED", "ACCEPTED");
    return this.get(id);
  }
  get(id) {
    return this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id);
  }
  pending() {
    return this.db.prepare("SELECT * FROM jobs WHERE stage='QUEUED' ORDER BY rowid").all();
  }
  /** Jobs still on their way to a printer (not yet a terminal or reconcilable stage). */
  activeCount() {
    return this.db
      .prepare(
        "SELECT COUNT(*) n FROM jobs WHERE stage IN ('CREATED','ASSIGNED','QUEUED','TRANSMITTING')",
      )
      .get().n;
  }
  /** How the most recent job was sent, or null when none is kept. */
  lastTransport() {
    const row = this.db.prepare("SELECT payload FROM jobs ORDER BY rowid DESC LIMIT 1").get();
    return row ? (JSON.parse(row.payload).target?.transport ?? null) : null;
  }
  list() {
    return this.db
      .prepare("SELECT id,stage,outcome,updated_at FROM jobs ORDER BY rowid DESC LIMIT 100")
      .all();
  }
  history(id) {
    return this.db.prepare("SELECT stage,code,at FROM attempts WHERE job_id=? ORDER BY id").all(id);
  }
  claim(id) {
    return this.transaction(() => {
      const won =
        this.db
          .prepare(
            "UPDATE jobs SET stage='TRANSMITTING',updated_at=? WHERE id=? AND stage='QUEUED'",
          )
          .run(new Date().toISOString(), id).changes === 1;
      if (won) this.recordInside(id, "TRANSMITTING", "ATTEMPT_STARTED");
      return won;
    });
  }
  record(id, stage, code) {
    return this.transaction(() => this.recordInside(id, stage, code));
  }
  recordInside(id, stage, code) {
    const at = new Date().toISOString();
    const safeCode =
      typeof code === "string" && /^[A-Z0-9_]{1,80}$/.test(code)
        ? code
        : "UNCLASSIFIED_BRIDGE_OUTCOME";
    if (
      [
        "QUEUED",
        "TRANSMITTING",
        "NOT_SENT",
        "UNCERTAIN",
        "BYTES_SUBMITTED",
        "SPOOL_ACCEPTED",
        "CANCELLED",
      ].includes(stage)
    ) {
      const row = this.get(id);
      if (
        /^[A-Za-z0-9:_-]{1,300}$/.test(id) &&
        (!row?.recovery_id || /^[A-Za-z0-9:_-]{1,160}$/.test(row.recovery_id))
      ) {
        this.db
          .prepare(
            "INSERT INTO diagnostic_outbox(id,job_id,recovery_id_hash,stage,code,at,version) VALUES (?,?,?,?,?,?,?)",
          )
          .run(
            randomUUID(),
            id,
            row?.recovery_id ? createHash("sha256").update(row.recovery_id).digest("hex") : null,
            stage,
            safeCode,
            at,
            this.version,
          );
        this.onDiagnostic?.();
      }
    }
    this.db
      .prepare("INSERT INTO attempts(job_id,stage,code,at) VALUES (?,?,?,?)")
      .run(id, stage, code, new Date().toISOString());
    this.db
      .prepare("UPDATE jobs SET stage=?,outcome=?,updated_at=? WHERE id=?")
      .run(stage, code, new Date().toISOString(), id);
    if (["BYTES_SUBMITTED", "SPOOL_ACCEPTED", "CANCELLED"].includes(stage)) {
      const {
        content: _content,
        authorization: _authorization,
        ...metadata
      } = JSON.parse(this.get(id).payload);
      this.db.prepare("UPDATE jobs SET payload=? WHERE id=?").run(JSON.stringify(metadata), id);
    }
  }
  retry(id, recoveryId, refreshedJob) {
    return this.transaction(() => this.retryInside(id, recoveryId, refreshedJob));
  }
  retryInside(id, recoveryId, refreshedJob) {
    const row = this.get(id);
    if (
      !row ||
      !["NOT_SENT", "UNCERTAIN"].includes(row.stage) ||
      !recoveryId ||
      this.db
        .prepare("SELECT 1 FROM recovery_authorizations WHERE job_id=? AND recovery_id=?")
        .get(id, recoveryId)
    ) {
      throw new Error("RETRY_REQUIRES_NEW_AUTHORIZATION");
    }
    if (this.history(id).filter((a) => a.stage === "QUEUED").length >= 3)
      throw new Error("RETRY_LIMIT_REACHED");
    this.db.prepare("INSERT INTO recovery_authorizations VALUES (?,?)").run(id, recoveryId);
    this.db
      .prepare("UPDATE jobs SET recovery_id=?,payload=? WHERE id=?")
      .run(recoveryId, JSON.stringify(refreshedJob ?? JSON.parse(row.payload)), id);
    this.recordInside(id, "QUEUED", "AUTHORIZED_RETRY");
  }
  pendingReports() {
    return this.db
      .prepare(
        "SELECT id,job_id AS jobId,recovery_id_hash AS recoveryIdHash,stage,code,at,version FROM diagnostic_outbox ORDER BY rowid LIMIT 50",
      )
      .all();
  }
  ackReports(ids) {
    this.transaction(() => {
      const remove = this.db.prepare("DELETE FROM diagnostic_outbox WHERE id=?");
      for (const id of ids) remove.run(id);
    });
  }
  close() {
    this.db.close();
  }
}
