-- Hybrid programme Phase 4: bidirectional synchronisation, conflict review and reconciliation.
-- Additive only. No existing row, constraint or financial record is changed, and nothing here is
-- read or written for a restaurant whose event capture is off (every restaurant today).
-- See docs/hybrid/phase-4/ for the design, guarantees and rollback.
PRAGMA foreign_keys = ON;

-- Upload progress of an installation. Uploaded commands are numbered 1, 2, 3... by the
-- installation in its commit order (the upload sequence); ingest_sequence is the highest the cloud
-- has finished processing (accepted, already known, or held for review, never skipped).
-- reported_pending is the number of commands the installation last said it still had to upload,
-- so pending work stays visible while it is offline.
ALTER TABLE sync_devices
  ADD COLUMN ingest_sequence INTEGER NOT NULL DEFAULT 0 CHECK (ingest_sequence >= 0);
ALTER TABLE sync_devices
  ADD COLUMN reported_pending INTEGER NOT NULL DEFAULT 0 CHECK (reported_pending >= 0);
ALTER TABLE sync_devices ADD COLUMN reported_at TEXT;
ALTER TABLE sync_devices ADD COLUMN last_ingest_at TEXT;

-- Who may write a branch's transactions. CLOUD (the default when no row exists): the online
-- system, as today. LOCAL: only the named installation, under the current epoch; the cloud then
-- refuses its own staff writes to that branch and any write that would change a record the
-- installation owns, in the same transaction as the write.
CREATE TABLE hybrid_branch_authority (
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('CLOUD', 'LOCAL')),
  device_id TEXT,
  epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, branch_id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id),
  CHECK (mode = 'CLOUD' OR device_id IS NOT NULL)
);

-- Every authority epoch ever issued for a branch. The fencing token is stored as a hash; its
-- value is held only until the installation has collected it. accept_through_sequence bounds the
-- commands of a closed epoch that may still be accepted (the installation's own final sequence
-- on a controlled release); a force-revoked epoch has none, so anything it uploads later is held
-- for review, never accepted automatically and never discarded.
CREATE TABLE hybrid_authority_epochs (
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK (epoch > 0),
  device_id TEXT NOT NULL,
  fencing_token_hash TEXT NOT NULL,
  undelivered_token TEXT,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'RELEASED', 'REVOKED')),
  granted_by TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  grant_reason TEXT NOT NULL,
  delivered_at TEXT,
  closed_by TEXT,
  closed_at TEXT,
  close_reason TEXT,
  accept_through_sequence INTEGER CHECK (accept_through_sequence >= 0),
  PRIMARY KEY (tenant_id, branch_id, epoch),
  FOREIGN KEY (tenant_id, device_id) REFERENCES sync_devices(tenant_id, id)
);
CREATE UNIQUE INDEX hybrid_authority_one_active_epoch
  ON hybrid_authority_epochs(tenant_id, branch_id) WHERE status = 'ACTIVE';

-- One row per uploaded command, written in the same transaction as its business effects (or,
-- for a held command, together with its conflict). The payload is kept only for held commands,
-- so they can be retried under their original key; accepted commands are recorded by
-- mutation_commits and the business records themselves.
CREATE TABLE hybrid_ingested_commands (
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  upload_sequence INTEGER NOT NULL CHECK (upload_sequence > 0),
  command_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  action TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  authority_epoch INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  clock_at TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN
    ('ACCEPTED', 'DUPLICATE', 'QUARANTINED', 'BLOCKED', 'RETRIED', 'DISMISSED')),
  cloud_revision INTEGER,
  conflict_id TEXT,
  payload_json TEXT,
  changes_json TEXT,
  received_at TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, device_id, upload_sequence),
  UNIQUE (tenant_id, command_id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES sync_devices(tenant_id, id)
);
CREATE INDEX hybrid_ingested_commands_held
  ON hybrid_ingested_commands(tenant_id, device_id, outcome);

-- Records an installation created, as replayed into the cloud: the record's owner. Used by the
-- cloud write guard while the installation holds the branch, and kept afterwards as provenance.
CREATE TABLE hybrid_owned_records (
  tenant_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  upload_sequence INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, entity_type, entity_id)
);

-- Records a held command touches. A later command that names one of them waits (BLOCKED) instead
-- of running against a state the held command should have produced.
CREATE TABLE hybrid_held_records (
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  upload_sequence INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, device_id, entity_type, entity_id, upload_sequence)
);

-- Anything that stopped a command, a payment reference or an authority change from being
-- accepted as it was. Kept until an authorised person resolves it; every decision is audited.
CREATE TABLE hybrid_sync_conflicts (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  upload_sequence INTEGER,
  command_id TEXT,
  conflict_type TEXT NOT NULL,
  domain TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  resolution_class TEXT NOT NULL CHECK (resolution_class IN ('AUTOMATIC', 'MANUAL')),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'RESOLVED', 'DISMISSED')),
  detail_json TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  resolved_by TEXT,
  resolved_at TEXT,
  resolution TEXT,
  resolution_reason TEXT,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX hybrid_sync_conflicts_open
  ON hybrid_sync_conflicts(tenant_id, status, branch_id, detected_at);

-- External payment references recorded on a till while offline (M-Pesa codes, card slips). They
-- settle nothing until verified; one reference per payment method across all installations.
CREATE TABLE hybrid_payment_references (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  payment_method_id TEXT NOT NULL,
  category TEXT NOT NULL,
  reference_normalized TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('UNVERIFIED', 'VERIFIED', 'REJECTED')),
  matched_source TEXT,
  matched_id TEXT,
  verified_by TEXT,
  verified_at TEXT,
  decision_reason TEXT,
  received_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, payment_method_id, reference_normalized)
);
CREATE INDEX hybrid_payment_references_open
  ON hybrid_payment_references(tenant_id, branch_id, status);

-- Cloud-to-installation messages that are not record changes: an authority grant or revocation,
-- a verified or rejected payment reference, a resolved conflict. Ordered per installation and
-- acknowledged after the installation applied them durably.
CREATE TABLE hybrid_device_inbox (
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  kind TEXT NOT NULL CHECK (kind IN
    ('AUTHORITY_GRANTED', 'AUTHORITY_REVOKED', 'PAYMENT_REFERENCE_VERIFIED',
     'PAYMENT_REFERENCE_REJECTED', 'CONFLICT_RESOLVED')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPLIED', 'FAILED')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  applied_at TEXT,
  result_code TEXT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, device_id, sequence),
  FOREIGN KEY (tenant_id, device_id) REFERENCES sync_devices(tenant_id, id)
);

-- Results of comparing a till's day with the cloud's. Findings only: records are never edited.
CREATE TABLE hybrid_reconciliation_runs (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  business_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('BALANCED', 'DISCREPANCIES', 'INCOMPLETE')),
  pending_commands INTEGER NOT NULL,
  held_commands INTEGER NOT NULL,
  unverified_references INTEGER NOT NULL,
  local_summary_json TEXT NOT NULL,
  cloud_summary_json TEXT NOT NULL,
  discrepancies_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX hybrid_reconciliation_runs_day
  ON hybrid_reconciliation_runs(tenant_id, branch_id, business_date, created_at);

-- POSTGRES_ONLY: ALTER TABLE hybrid_branch_authority ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE hybrid_authority_epochs ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE hybrid_ingested_commands ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE hybrid_owned_records ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE hybrid_held_records ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE hybrid_sync_conflicts ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE hybrid_payment_references ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE hybrid_device_inbox ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE hybrid_reconciliation_runs ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(48,'hybrid_bidirectional_sync','hybrid-bidirectional-sync-0048-v1',CURRENT_TIMESTAMP);
