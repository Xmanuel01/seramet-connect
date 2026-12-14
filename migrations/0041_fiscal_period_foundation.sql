-- Release 5B.2: inactive fiscal definitions only. No backfill, financial posting,
-- lock, closure, reopening, journal or permission change is introduced.
PRAGMA foreign_keys = ON;

CREATE TABLE fiscal_calendars (
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  start_month INTEGER NOT NULL CHECK (start_month IN (1,2,3,4,5,6,7,8,9,10,11,12)),
  -- Exactly three uppercase ASCII letters (ISO 4217), matching validateCalendar; spelled out
  -- letter by letter so SQLite and PostgreSQL agree regardless of collation.
  currency TEXT NOT NULL CHECK (
    length(currency)=3 AND
    substr(currency,1,1) IN ('A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P','Q','R','S','T','U','V','W','X','Y','Z') AND
    substr(currency,2,1) IN ('A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P','Q','R','S','T','U','V','W','X','Y','Z') AND
    substr(currency,3,1) IN ('A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P','Q','R','S','T','U','V','W','X','Y','Z')
  ),
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id,branch_id),
  FOREIGN KEY (tenant_id,branch_id) REFERENCES branches(tenant_id,id)
);

-- The dates are derived from the immutable calendar and period identity, not
-- independently writable date strings. Months and quarters partition a fiscal
-- year; overlap between different granularities is intentional.
CREATE TABLE financial_periods (
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  fiscal_start_year INTEGER NOT NULL CHECK (
    fiscal_start_year BETWEEN 1900 AND 9998 AND
    fiscal_start_year=CAST(fiscal_start_year AS INTEGER)
  ),
  kind TEXT NOT NULL CHECK (kind IN ('MONTHLY','QUARTERLY','ANNUAL')),
  ordinal INTEGER NOT NULL CHECK (
    (kind='MONTHLY' AND ordinal IN (1,2,3,4,5,6,7,8,9,10,11,12)) OR
    (kind='QUARTERLY' AND ordinal IN (1,2,3,4)) OR
    (kind='ANNUAL' AND ordinal=1)
  ),
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id,branch_id,fiscal_start_year,kind,ordinal),
  FOREIGN KEY (tenant_id,branch_id) REFERENCES fiscal_calendars(tenant_id,branch_id)
);

-- Definitions cannot be silently changed to reinterpret historical dates.
-- A future versioned calendar-change workflow requires separate review.
CREATE TRIGGER fiscal_calendar_no_update
BEFORE UPDATE ON fiscal_calendars
BEGIN
  SELECT RAISE(ABORT, 'FISCAL_CALENDAR_IMMUTABLE');
END;

CREATE TRIGGER fiscal_calendar_no_delete
BEFORE DELETE ON fiscal_calendars
BEGIN
  SELECT RAISE(ABORT, 'FISCAL_CALENDAR_IMMUTABLE');
END;

CREATE TRIGGER financial_period_no_update
BEFORE UPDATE ON financial_periods
BEGIN
  SELECT RAISE(ABORT, 'FINANCIAL_PERIOD_IMMUTABLE');
END;

CREATE TRIGGER financial_period_no_delete
BEFORE DELETE ON financial_periods
BEGIN
  SELECT RAISE(ABORT, 'FINANCIAL_PERIOD_IMMUTABLE');
END;

-- POSTGRES_ONLY: ALTER TABLE fiscal_calendars ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE financial_periods ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(41,'fiscal_period_foundation','fiscal-period-foundation-0041-v1',CURRENT_TIMESTAMP);
