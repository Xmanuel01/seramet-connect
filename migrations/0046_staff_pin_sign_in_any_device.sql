-- Staff PIN sign-in on any device (owner request, 18 Dec 2026).
-- A staff member with a valid login (email or employee code plus PIN) may now sign in from a
-- phone or computer that is not an enrolled till. Such a POS session has no device, so
-- pos_sessions.device_id becomes nullable. Sessions started on a till keep their device and
-- stay bound to it. Selling, invoicing, payments and cash still need an enrolled sales
-- terminal (staff device policy, owner decision 30 Oct 2026); this migration does not change that.
PRAGMA foreign_keys = ON;

-- PostgreSQL drops the constraint in place, keeping the table's grants and row level security.
-- POSTGRES_ONLY: ALTER TABLE pos_sessions ALTER COLUMN device_id DROP NOT NULL;

-- SQLite cannot drop NOT NULL, so it rebuilds the table with the same columns in the same order.
-- POSTGRES_SKIP_BEGIN
CREATE TABLE pos_sessions_v2 (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  device_id TEXT,
  branch_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  auth_level TEXT NOT NULL DEFAULT 'POS_PIN' CHECK (auth_level='POS_PIN'),
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  inactivity_expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoke_reason TEXT,
  credential_version INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,user_id) REFERENCES users(tenant_id,id),
  FOREIGN KEY (tenant_id,device_id) REFERENCES hardware_devices(tenant_id,id),
  FOREIGN KEY (tenant_id,branch_id) REFERENCES branches(tenant_id,id)
);
INSERT INTO pos_sessions_v2 SELECT * FROM pos_sessions;
DROP TABLE pos_sessions;
ALTER TABLE pos_sessions_v2 RENAME TO pos_sessions;
CREATE INDEX idx_pos_sessions_lookup ON pos_sessions(token_hash,revoked_at,expires_at);
CREATE INDEX idx_pos_sessions_subject ON pos_sessions(tenant_id,user_id,device_id,revoked_at);
-- POSTGRES_SKIP_END

-- Without a till there is no tenant to search within, so sign-in looks the identifier up
-- across tenants. Ambiguous identifiers are refused by the service, never guessed.
CREATE INDEX idx_users_normalized_email_sign_in
  ON users(normalized_email) WHERE normalized_email IS NOT NULL;
CREATE INDEX idx_users_employee_code_sign_in
  ON users(LOWER(employee_code)) WHERE employee_code IS NOT NULL;

INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(46,'staff_pin_sign_in_any_device','staff-pin-sign-in-any-device-0046-v1',CURRENT_TIMESTAMP);
