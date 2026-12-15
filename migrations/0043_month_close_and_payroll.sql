-- Month close and payroll posting.
-- A finance user closes a month once every trading day in it is closed and its books balance.
-- From then on nothing can be booked into it: the journal lock below refuses any entry dated in
-- a closed month, whatever records it, and a closed day inside it cannot be reopened. Reopening
-- the month takes finance permission and a reason, and is kept in the close's history.
-- Payroll runs book a month's wages (debit wages, credit wages payable, and credit staff
-- advances that are deducted) and, when paid, clear what is payable. Salary advances paid
-- during the month are booked when given and deducted at the next approved payroll.
PRAGMA foreign_keys = ON;

CREATE TABLE period_closes (
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL CHECK (period_end >= period_start),
  status TEXT NOT NULL CHECK (status IN ('CLOSED','REOPENED')),
  closed_by TEXT NOT NULL,
  closed_at TEXT NOT NULL,
  reopened_by TEXT,
  reopened_at TEXT,
  reopen_reason TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  snapshot_json TEXT NOT NULL,
  history_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (tenant_id,branch_id,period_start),
  FOREIGN KEY (tenant_id,branch_id) REFERENCES branches(tenant_id,id)
);

CREATE TRIGGER period_close_journal_lock
BEFORE INSERT ON journal_entries
WHEN EXISTS (
  SELECT 1 FROM period_closes
  WHERE tenant_id = NEW.tenant_id
    AND (NEW.branch_id IS NULL OR branch_id = NEW.branch_id)
    AND status = 'CLOSED'
    AND NEW.business_date >= period_start AND NEW.business_date <= period_end
)
BEGIN
  SELECT RAISE(ABORT, 'PERIOD_CLOSED');
END;

CREATE TRIGGER period_close_journal_post_lock
BEFORE UPDATE ON journal_entries
WHEN NEW.status = 'POSTED' AND OLD.status <> 'POSTED' AND EXISTS (
  SELECT 1 FROM period_closes
  WHERE tenant_id = NEW.tenant_id
    AND (NEW.branch_id IS NULL OR branch_id = NEW.branch_id)
    AND status = 'CLOSED'
    AND NEW.business_date >= period_start AND NEW.business_date <= period_end
)
BEGIN
  SELECT RAISE(ABORT, 'PERIOD_CLOSED');
END;

CREATE TRIGGER period_close_day_reopen_lock
BEFORE UPDATE ON day_closes
WHEN OLD.status = 'CLOSED' AND NEW.status <> 'CLOSED' AND EXISTS (
  SELECT 1 FROM period_closes
  WHERE tenant_id = OLD.tenant_id AND branch_id = OLD.branch_id AND status = 'CLOSED'
    AND OLD.business_date >= period_start AND OLD.business_date <= period_end
)
BEGIN
  SELECT RAISE(ABORT, 'PERIOD_CLOSED');
END;

CREATE TABLE payroll_runs (
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  month TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('APPROVED','PAID')),
  currency TEXT NOT NULL,
  gross_minor INTEGER NOT NULL CHECK (gross_minor >= 0),
  deductions_minor INTEGER NOT NULL CHECK (deductions_minor >= 0),
  advances_minor INTEGER NOT NULL CHECK (advances_minor >= 0),
  net_minor INTEGER NOT NULL CHECK (net_minor >= 0),
  lines_json TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  accrual_journal_id TEXT NOT NULL,
  paid_by TEXT,
  paid_at TEXT,
  payment_source TEXT CHECK (payment_source IN ('CASH','PAYMENT_CLEARING')),
  payment_reference TEXT,
  payment_journal_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id,branch_id,month),
  FOREIGN KEY (tenant_id,branch_id) REFERENCES branches(tenant_id,id)
);

CREATE TABLE staff_advances (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL,
  business_date TEXT NOT NULL,
  reason TEXT NOT NULL,
  payment_source TEXT NOT NULL CHECK (payment_source IN ('CASH','PAYMENT_CLEARING')),
  payment_reference TEXT,
  status TEXT NOT NULL CHECK (status IN ('OUTSTANDING','DEDUCTED')),
  payroll_month TEXT,
  journal_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,branch_id) REFERENCES branches(tenant_id,id)
);
CREATE INDEX idx_staff_advances_branch_status ON staff_advances(tenant_id,branch_id,status);

-- POSTGRES_ONLY: ALTER TABLE period_closes ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE payroll_runs ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE staff_advances ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(43,'month_close_and_payroll','month-close-and-payroll-0043-v1',CURRENT_TIMESTAMP);
