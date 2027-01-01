/**
 * Local infrastructure schema (docs/hybrid/phase-3/LOCAL_DATABASE.md). Versioned separately from
 * the cloud schema (`schema_migrations`), which the runtime applies unchanged from the
 * repository's own migrations so the shared transaction repository runs on the same tables.
 * Each version runs in one transaction; an interrupted migration leaves the previous version.
 */
export const LOCAL_SCHEMA_VERSION = 5;

export const localMigrations: ReadonlyArray<{ version: number; name: string; sql: string }> = [
  {
    version: 1,
    name: "local_runtime_foundation",
    sql: `
CREATE TABLE local_installation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  hardware_device_id TEXT NOT NULL,
  record_namespace TEXT NOT NULL CHECK (length(record_namespace) BETWEEN 4 AND 12),
  cloud_base_url TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('BOOTSTRAPPING','READY','SUSPENDED')),
  cloud_schema_version INTEGER NOT NULL,
  bootstrap_head INTEGER,
  bootstrap_started_at TEXT NOT NULL,
  bootstrap_completed_at TEXT,
  credential_version INTEGER,
  credential_expires_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE local_bootstrap_progress (
  item TEXT PRIMARY KEY,
  cursor TEXT,
  rows_applied INTEGER NOT NULL DEFAULT 0,
  expected_rows INTEGER,
  min_head INTEGER,
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0,1)),
  updated_at TEXT NOT NULL
);

CREATE TABLE local_sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  inbound_checkpoint INTEGER NOT NULL DEFAULT 0,
  cloud_head INTEGER NOT NULL DEFAULT 0,
  configuration_revision INTEGER,
  idle_polls INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_error_code TEXT,
  next_poll_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE local_inbound_events (
  sequence INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_version INTEGER NOT NULL,
  branch_id TEXT,
  payload_hash TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN
    ('APPLIED','ALREADY_CURRENT','DEFERRED_LOCAL_AUTHORITY','NOT_VISIBLE','UNKNOWN_TYPE')),
  received_at TEXT NOT NULL
);
CREATE INDEX local_inbound_events_deferred ON local_inbound_events (outcome, sequence);

CREATE TABLE local_authority (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('SHADOW','LOCAL_AUTHORITY','SUSPENDED')),
  epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  fencing_token TEXT,
  granted_by TEXT,
  granted_at TEXT,
  reason TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE local_authority_history (
  epoch INTEGER NOT NULL,
  mode TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (epoch, mode, recorded_at)
);

CREATE TABLE local_outbound_commands (
  local_sequence INTEGER PRIMARY KEY,
  command_id TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  authority_epoch INTEGER NOT NULL,
  fencing_token TEXT NOT NULL,
  action TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  base_revision INTEGER NOT NULL,
  new_revision INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  first_event_sequence INTEGER,
  last_event_sequence INTEGER,
  committed_at TEXT NOT NULL,
  upload_status TEXT NOT NULL DEFAULT 'HELD' CHECK (upload_status IN ('HELD','UPLOADED','REJECTED')),
  upload_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX local_outbound_commands_status ON local_outbound_commands (upload_status, local_sequence);

-- Records this installation created. In Phase 3 only these may be changed locally: an order,
-- bill, drawer or refund that the cloud created stays the cloud's (single writer per record).
CREATE TABLE local_owned_records (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  local_sequence INTEGER NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
);

CREATE TABLE local_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  auth_method TEXT NOT NULL CHECK (auth_method IN ('PIN')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  idle_expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX local_sessions_user ON local_sessions (user_id, revoked_at);

CREATE TABLE local_login_throttle (
  subject TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE local_staff_authorisation (
  user_id TEXT PRIMARY KEY,
  verified_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('BOOTSTRAP','CONFIGURATION_REFRESH'))
);

CREATE TABLE local_audit_log (
  id TEXT PRIMARY KEY,
  recorded_at TEXT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX local_audit_log_time ON local_audit_log (recorded_at);

CREATE TABLE local_payment_references (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  payment_method_id TEXT NOT NULL,
  payment_category TEXT NOT NULL,
  reference_normalized TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN
    ('MANUALLY_RECORDED_UNVERIFIED','EXTERNALLY_VERIFIED','REJECTED')),
  recorded_by TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  authority_epoch INTEGER NOT NULL,
  UNIQUE (payment_method_id, reference_normalized)
);

CREATE TABLE local_documents (
  document_id TEXT PRIMARY KEY,
  document_type TEXT NOT NULL,
  fiscal_status TEXT NOT NULL CHECK (fiscal_status IN ('NOT_SUBMITTED','NOT_APPLICABLE')),
  authority_epoch INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE local_print_jobs (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('KOT','BOT','DISPATCH','RECEIPT','INVOICE','BILL','REPORT','TEST')),
  source_id TEXT NOT NULL,
  printer_id TEXT,
  document_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN
    ('PENDING','PRINTING','SENT','FAILED','UNCERTAIN','CANCELLED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  reprint_of TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX local_print_jobs_status ON local_print_jobs (status, next_attempt_at);

CREATE TABLE local_backups (
  id TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  encrypted INTEGER NOT NULL CHECK (encrypted IN (0,1)),
  verified INTEGER NOT NULL CHECK (verified IN (0,1)),
  outbound_high_water INTEGER NOT NULL,
  reason TEXT NOT NULL
);

CREATE TABLE local_recovery_log (
  id TEXT PRIMARY KEY,
  recorded_at TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE local_restore_fence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  restored_at TEXT NOT NULL,
  backup_id TEXT NOT NULL,
  outbound_high_water INTEGER NOT NULL,
  restore_epoch INTEGER NOT NULL
);
`,
  },
  {
    version: 2,
    name: "bidirectional_sync",
    // Hybrid Phase 4 (docs/hybrid/phase-4/BIDIRECTIONAL_REPLICATION.md). Additive.
    sql: `
-- The instant the shared rules ran for the command (the replay clock) and the business
-- fingerprints of the records it changed, recorded in the same transaction as the command.
ALTER TABLE local_outbound_commands ADD COLUMN clock_at TEXT;
ALTER TABLE local_outbound_commands ADD COLUMN changes_json TEXT;
-- Which record namespace the command's identifiers came from: 0 at enrollment, n after the n-th
-- restore from backup (the cloud derives the same namespace from it, never takes it as given).
ALTER TABLE local_outbound_commands ADD COLUMN namespace_epoch INTEGER NOT NULL DEFAULT 0;
-- When an inbound pass last reached the cloud's head: after a restore from backup the till must
-- have caught up (and so recovered its own lost sales from the cloud) before it sells again.
ALTER TABLE local_sync_state ADD COLUMN inbound_caught_up_at TEXT;
-- The number the command is uploaded under (1, 2, 3... in commit order). Assigned durably just
-- before the first upload attempt and never reused by this installation.
ALTER TABLE local_outbound_commands ADD COLUMN upload_sequence INTEGER;
ALTER TABLE local_outbound_commands ADD COLUMN cloud_outcome TEXT;
ALTER TABLE local_outbound_commands ADD COLUMN cloud_revision INTEGER;
ALTER TABLE local_outbound_commands ADD COLUMN conflict_id TEXT;
ALTER TABLE local_outbound_commands ADD COLUMN uploaded_at TEXT;
CREATE UNIQUE INDEX local_outbound_commands_upload
  ON local_outbound_commands (upload_sequence) WHERE upload_sequence IS NOT NULL;

ALTER TABLE local_sync_state ADD COLUMN upload_checkpoint INTEGER NOT NULL DEFAULT 0;
ALTER TABLE local_sync_state ADD COLUMN upload_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE local_sync_state ADD COLUMN last_upload_at TEXT;
ALTER TABLE local_sync_state ADD COLUMN last_upload_error TEXT;
ALTER TABLE local_sync_state ADD COLUMN next_upload_at TEXT;

-- Where the current authority came from: LOCAL (a Phase 3 grant on the till, never in
-- production) or CLOUD (an epoch the cloud issued). cloud_confirmed: the cloud has been told the
-- token is stored. handover_requested: the cloud asked for the branch back.
ALTER TABLE local_authority ADD COLUMN source TEXT NOT NULL DEFAULT 'LOCAL';
ALTER TABLE local_authority ADD COLUMN cloud_confirmed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE local_authority ADD COLUMN handover_requested INTEGER NOT NULL DEFAULT 0;

ALTER TABLE local_payment_references ADD COLUMN uploaded_at TEXT;
ALTER TABLE local_payment_references ADD COLUMN decided_at TEXT;

-- Cloud inbox items already applied, so a repeated delivery changes nothing.
CREATE TABLE local_inbox_applied (
  id TEXT PRIMARY KEY,
  sequence INTEGER NOT NULL,
  kind TEXT NOT NULL,
  result TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE local_reconciliation_runs (
  id TEXT PRIMARY KEY,
  business_date TEXT NOT NULL,
  status TEXT NOT NULL,
  discrepancies_json TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX local_reconciliation_runs_day ON local_reconciliation_runs (business_date, created_at);
`,
  },
  {
    version: 3,
    name: "branch_lan",
    // Hybrid Phase 5 (docs/hybrid/phase-5/LAN_ARCHITECTURE.md). Additive.
    sql: `
-- Devices in the branch (tills, supervisor PCs, kitchen and bar screens, dispatch, waiter
-- devices) that reach this hub over the local network. Only a keyed hash of each credential is
-- stored. allowed_workflows is the ceiling for transaction commands from that device; the signed-in
-- person's own permissions still apply underneath it.
CREATE TABLE local_terminals (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  terminal_type TEXT NOT NULL CHECK (terminal_type IN
    ('CASHIER','SUPERVISOR','KITCHEN_DISPLAY','BAR_DISPLAY','DISPATCH','WAITER')),
  allowed_workflows_json TEXT NOT NULL,
  credential_hash TEXT NOT NULL UNIQUE,
  credential_version INTEGER NOT NULL DEFAULT 1,
  registered_by TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  last_seen_at TEXT,
  last_address TEXT,
  revoked_at TEXT,
  revoked_by TEXT,
  revoke_reason TEXT
);

-- One-time codes a manager creates to register a device. Single use, short-lived, hashed.
CREATE TABLE local_pairing_codes (
  code_hash TEXT PRIMARY KEY,
  terminal_type TEXT NOT NULL,
  name TEXT NOT NULL,
  allowed_workflows_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  used_at TEXT,
  terminal_id TEXT
);

-- A session signed in on a device is bound to that device: its token is refused from any other
-- device or from the hub's own loopback API, and the other way round.
ALTER TABLE local_sessions ADD COLUMN terminal_id TEXT;

-- Remote management commands received from the cloud and their outcome, so a command delivered
-- twice runs once and its acknowledgement can be re-sent after a crash.
CREATE TABLE local_remote_commands (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  received_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  outcome TEXT,
  result_json TEXT,
  acknowledged_at TEXT
);
`,
  },
  {
    version: 4,
    name: "migration_and_onboarding",
    // Hybrid Phase 6 (docs/hybrid/phase-6/MIGRATION.md, ONBOARDING.md). Additive.
    sql: `
-- Each guided onboarding step of this installation, so an interrupted onboarding resumes at the
-- first unfinished step and a manager sees which step failed and why.
CREATE TABLE local_onboarding_steps (
  step TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('RUNNING','PASSED','FAILED','WARNING')),
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  completed_at TEXT,
  detail_json TEXT
);

-- Evidence that the hub's copy of the restaurant matched the cloud's: one row per verification
-- run, kept as the migration's audit record. Readiness for authority needs a passing row.
CREATE TABLE local_migration_verifications (
  id TEXT PRIMARY KEY,
  verified_at TEXT NOT NULL,
  as_of TEXT NOT NULL,
  cloud_head INTEGER NOT NULL,
  local_checkpoint INTEGER NOT NULL,
  ok INTEGER NOT NULL CHECK (ok IN (0,1)),
  mismatches INTEGER NOT NULL,
  report_json TEXT NOT NULL
);
CREATE INDEX local_migration_verifications_recent ON local_migration_verifications (verified_at);
`,
  },
  {
    version: 5,
    name: "delegated_records",
    // Additive.
    sql: `
-- Records this hub may change itself that it has asked the cloud to change, kept until the
-- cloud's change is here, so the hub never acts on the copy from before. version: the record's
-- updatedAt when asked. clear_after: an inbound pass begun after this has seen the answer.
CREATE TABLE local_delegated_records (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  version TEXT NOT NULL,
  clear_after TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
);
`,
  },
];
