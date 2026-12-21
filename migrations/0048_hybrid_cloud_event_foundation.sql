-- Hybrid programme Phase 2: cloud event and synchronisation foundation.
-- Additive only. Nothing here changes an existing row, constraint or financial record.
-- See docs/hybrid/phase-2/ for the design, guarantees and rollback.
PRAGMA foreign_keys = ON;

-- Every transaction-state commit already compare-and-sets this row on its revision, so the
-- commits of one restaurant are serialized on it. The event stream reuses that: capture is
-- off (0) for every existing restaurant, and event_sequence is the restaurant's last assigned
-- event position. A commit that records events advances event_sequence in the same statement
-- that advances the revision, so positions are assigned in commit order with no gaps.
ALTER TABLE tenant_state_read_models
  ADD COLUMN event_capture INTEGER NOT NULL DEFAULT 0 CHECK (event_capture IN (0, 1));
ALTER TABLE tenant_state_read_models
  ADD COLUMN event_sequence INTEGER NOT NULL DEFAULT 0 CHECK (event_sequence >= 0);

-- One row per changed business record per commit, written in the same transaction as the
-- change. This is a synchronisation stream, not the accounting record: authoritative_records,
-- journals, mutation_commits and audit_events stay authoritative and are never pruned by it.
-- The primary key is the only index: reads are always one restaurant, in position order.
CREATE TABLE domain_events (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  id TEXT NOT NULL,
  branch_id TEXT,
  event_type TEXT NOT NULL,
  schema_version INTEGER NOT NULL CHECK (schema_version > 0),
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_version INTEGER NOT NULL CHECK (aggregate_version >= 0),
  commit_revision INTEGER NOT NULL CHECK (commit_revision > 0),
  command TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  causation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  device_id TEXT,
  occurred_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  PRIMARY KEY (tenant_id, sequence)
);

-- Events are immutable once written. Retention may delete old positions (see workers.ts).
CREATE TRIGGER domain_event_no_update
BEFORE UPDATE ON domain_events
BEGIN SELECT RAISE(ABORT, 'domain events are immutable'); END;

-- A future local installation, enrolled on an existing trusted hardware device. Its sync
-- credential is separate from the till's browser credential and is stored only as a hash.
-- checkpoint_sequence is the last event position the installation acknowledged.
CREATE TABLE sync_devices (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  hardware_device_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'REVOKED')),
  registration_key TEXT NOT NULL,
  credential_hash TEXT NOT NULL,
  credential_version INTEGER NOT NULL CHECK (credential_version > 0),
  credential_issued_at TEXT NOT NULL,
  credential_expires_at TEXT NOT NULL,
  pending_credential_hash TEXT,
  pending_credential_issued_at TEXT,
  protocol_version INTEGER NOT NULL CHECK (protocol_version > 0),
  app_version TEXT,
  checkpoint_sequence INTEGER NOT NULL DEFAULT 0 CHECK (checkpoint_sequence >= 0),
  checkpoint_at TEXT,
  last_seen_at TEXT,
  registered_by TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by TEXT,
  revoke_reason TEXT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, registration_key),
  UNIQUE (credential_hash),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id),
  FOREIGN KEY (tenant_id, hardware_device_id) REFERENCES hardware_devices(tenant_id, id)
);

CREATE UNIQUE INDEX sync_devices_one_active_enrollment
  ON sync_devices(tenant_id, hardware_device_id) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX sync_devices_pending_credential
  ON sync_devices(pending_credential_hash) WHERE pending_credential_hash IS NOT NULL;

-- Events an installation reported it could not apply. Retried with backoff, quarantined after
-- repeated failure and kept (with the events they name) until someone resolves them.
CREATE TABLE sync_event_failures (
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  status TEXT NOT NULL CHECK (status IN ('RETRYING', 'QUARANTINED', 'RESOLVED')),
  attempt_count INTEGER NOT NULL CHECK (attempt_count > 0),
  error_code TEXT NOT NULL,
  first_failed_at TEXT NOT NULL,
  last_failed_at TEXT NOT NULL,
  next_retry_at TEXT,
  resolved_at TEXT,
  resolved_by TEXT,
  PRIMARY KEY (tenant_id, device_id, sequence),
  FOREIGN KEY (tenant_id, device_id) REFERENCES sync_devices(tenant_id, id)
);

-- POSTGRES_ONLY: ALTER TABLE domain_events ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE sync_devices ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE sync_event_failures ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(48,'hybrid_cloud_event_foundation','hybrid-cloud-event-foundation-0048-v1',CURRENT_TIMESTAMP);
