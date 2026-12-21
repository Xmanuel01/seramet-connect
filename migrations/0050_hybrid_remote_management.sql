-- Hybrid Phase 5: remote management commands for branch hubs (docs/hybrid/phase-5/REMOTE_MANAGEMENT.md).
-- A manager on a phone or computer asks a branch's hub to synchronise now, take a backup, check its
-- database, stop local selling, report its status or remove a branch device. The request travels
-- through the Phase 4 device inbox, so it gets the inbox's ordering, single delivery and durable
-- acknowledgement. Additive: new inbox kinds, a result detail, and an expiry after which a hub
-- refuses a command that reached it too late. Nothing changes for cloud-only restaurants.
PRAGMA foreign_keys = ON;

-- PostgreSQL widens the constraint in place, keeping the table's grants and row level security.
-- POSTGRES_ONLY: ALTER TABLE hybrid_device_inbox DROP CONSTRAINT IF EXISTS hybrid_device_inbox_kind_check;
-- POSTGRES_ONLY: ALTER TABLE hybrid_device_inbox ADD CONSTRAINT hybrid_device_inbox_kind_check CHECK (kind IN ('AUTHORITY_GRANTED', 'AUTHORITY_REVOKED', 'PAYMENT_REFERENCE_VERIFIED', 'PAYMENT_REFERENCE_REJECTED', 'CONFLICT_RESOLVED', 'REMOTE_SYNC_NOW', 'REMOTE_BACKUP_NOW', 'REMOTE_INTEGRITY_CHECK', 'REMOTE_SUSPEND_LOCAL_SELLING', 'REMOTE_REPORT_STATUS', 'REMOTE_REVOKE_TERMINAL'));
-- POSTGRES_ONLY: ALTER TABLE hybrid_device_inbox ADD COLUMN result_detail_json TEXT;
-- POSTGRES_ONLY: ALTER TABLE hybrid_device_inbox ADD COLUMN expires_at TEXT;

-- SQLite cannot change a CHECK constraint, so it rebuilds the table with the same columns first.
-- POSTGRES_SKIP_BEGIN
CREATE TABLE hybrid_device_inbox_v2 (
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  kind TEXT NOT NULL CHECK (kind IN
    ('AUTHORITY_GRANTED', 'AUTHORITY_REVOKED', 'PAYMENT_REFERENCE_VERIFIED',
     'PAYMENT_REFERENCE_REJECTED', 'CONFLICT_RESOLVED', 'REMOTE_SYNC_NOW', 'REMOTE_BACKUP_NOW',
     'REMOTE_INTEGRITY_CHECK', 'REMOTE_SUSPEND_LOCAL_SELLING', 'REMOTE_REPORT_STATUS',
     'REMOTE_REVOKE_TERMINAL')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPLIED', 'FAILED')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  applied_at TEXT,
  result_code TEXT,
  result_detail_json TEXT,
  expires_at TEXT,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, device_id, sequence),
  FOREIGN KEY (tenant_id, device_id) REFERENCES sync_devices(tenant_id, id)
);
INSERT INTO hybrid_device_inbox_v2
  (tenant_id, device_id, id, sequence, kind, payload_json, status, created_by, created_at,
   applied_at, result_code)
SELECT tenant_id, device_id, id, sequence, kind, payload_json, status, created_by, created_at,
   applied_at, result_code FROM hybrid_device_inbox;
DROP TABLE hybrid_device_inbox;
ALTER TABLE hybrid_device_inbox_v2 RENAME TO hybrid_device_inbox;
-- POSTGRES_SKIP_END

-- The manager's list of recent commands for a branch's devices.
CREATE INDEX idx_hybrid_device_inbox_created ON hybrid_device_inbox(tenant_id, device_id, created_at);

INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(50,'hybrid_remote_management','hybrid-remote-management-0050-v1',CURRENT_TIMESTAMP);
