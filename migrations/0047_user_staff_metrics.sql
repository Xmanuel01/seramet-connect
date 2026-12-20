-- Staff attendance uses users; historical attendance uses employees.
-- Keep the legacy read model and its FK intact; no historical data is rewritten.
CREATE TABLE daily_user_staff_metrics (
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  business_date TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  shift_count INTEGER NOT NULL DEFAULT 0,
  worked_minutes INTEGER NOT NULL DEFAULT 0,
  late_minutes INTEGER NOT NULL DEFAULT 0,
  labour_cost_minor INTEGER NOT NULL DEFAULT 0,
  orders_handled INTEGER NOT NULL DEFAULT 0,
  net_sales_minor INTEGER NOT NULL DEFAULT 0,
  average_order_value_minor INTEGER NOT NULL DEFAULT 0,
  average_service_ms INTEGER,
  void_requests INTEGER NOT NULL DEFAULT 0,
  approved_discounts INTEGER NOT NULL DEFAULT 0,
  refund_involvement INTEGER NOT NULL DEFAULT 0,
  quality TEXT NOT NULL CHECK (quality IN ('HIGH','MEDIUM','LOW','INSUFFICIENT_DATA')),
  quality_reasons_json TEXT NOT NULL DEFAULT '[]',
  calculated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id,branch_id,business_date,employee_id),
  FOREIGN KEY (tenant_id,branch_id) REFERENCES branches(tenant_id,id),
  FOREIGN KEY (tenant_id,employee_id) REFERENCES users(tenant_id,id)
);
CREATE INDEX idx_daily_user_staff_metrics_user_fk ON daily_user_staff_metrics(tenant_id,employee_id);
-- POSTGRES_ONLY: ALTER TABLE daily_user_staff_metrics ENABLE ROW LEVEL SECURITY;
INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(47,'user_staff_metrics','user-staff-metrics-0047-v1',CURRENT_TIMESTAMP);
