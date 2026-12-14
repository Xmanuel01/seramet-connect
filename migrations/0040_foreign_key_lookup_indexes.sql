-- Indexes for foreign keys that had no index starting with their columns
-- (production audit 2026-12-13; Supabase performance advisor "unindexed foreign keys").
-- Without them, deleting or re-keying a parent row (a branch, menu item, account, role,
-- channel or invoice) scans the whole child table under lock, and joins from the parent
-- side fall back to sequential scans.
--
-- Ranked by the live production database on 2026-12-13 (read-only pg_stat_user_tables):
-- the tables with the most rows, writes or sequential scans first. Low-volume foreign keys
-- the advisor also lists are left for a later migration once traffic shows they matter.
-- The database is small (about 134 MB), so a plain CREATE INDEX inside the migration
-- transaction finishes quickly; the runner holds one transaction and cannot use CONCURRENTLY.

-- Highest write volume.
CREATE INDEX IF NOT EXISTS idx_worker_jobs_tenant_branch_fk
  ON worker_jobs(tenant_id, branch_id);
CREATE INDEX IF NOT EXISTS idx_setup_readiness_results_tenant_branch_fk
  ON setup_readiness_results(tenant_id, branch_id);
CREATE INDEX IF NOT EXISTS idx_setup_stage_snapshots_tenant_branch_fk
  ON setup_stage_snapshots(tenant_id, branch_id);
CREATE INDEX IF NOT EXISTS idx_daily_station_metrics_tenant_station_fk
  ON daily_station_metrics(tenant_id, station_id);
CREATE INDEX IF NOT EXISTS idx_management_recalculation_events_tenant_branch_fk
  ON management_recalculation_events(tenant_id, branch_id);

-- Most sequential scans.
CREATE INDEX IF NOT EXISTS idx_role_permissions_permission_code_fk
  ON role_permissions(permission_code);
CREATE INDEX IF NOT EXISTS idx_setup_account_mappings_tenant_account_fk
  ON setup_account_mappings(tenant_id, account_id);
CREATE INDEX IF NOT EXISTS idx_daily_channel_metrics_tenant_channel_fk
  ON daily_channel_metrics(tenant_id, channel_id);

-- Financial and order paths.
CREATE INDEX IF NOT EXISTS idx_journal_lines_tenant_account_fk
  ON journal_lines(tenant_id, account_id);
CREATE INDEX IF NOT EXISTS idx_accounts_tenant_branch_fk
  ON accounts(tenant_id, branch_id);
CREATE INDEX IF NOT EXISTS idx_orders_tenant_channel_fk
  ON orders(tenant_id, channel_id);
CREATE INDEX IF NOT EXISTS idx_payment_transactions_tenant_intent_fk
  ON payment_transactions(tenant_id, intent_id);
CREATE INDEX IF NOT EXISTS idx_payment_transactions_tenant_original_fk
  ON payment_transactions(tenant_id, original_transaction_id);
CREATE INDEX IF NOT EXISTS idx_receipts_tenant_invoice_fk
  ON receipts(tenant_id, invoice_id);
CREATE INDEX IF NOT EXISTS idx_payment_methods_tenant_provider_connection_fk
  ON payment_methods(tenant_id, provider_connection_id);
CREATE INDEX IF NOT EXISTS idx_inventory_gl_reconciliations_tenant_warehouse_fk
  ON inventory_gl_reconciliations(tenant_id, warehouse_id);

-- Menu, access and setup.
CREATE INDEX IF NOT EXISTS idx_menu_item_branch_settings_tenant_item_fk
  ON menu_item_branch_settings(tenant_id, menu_item_id);
CREATE INDEX IF NOT EXISTS idx_menu_import_staged_branch_settings_tenant_branch_fk
  ON menu_import_staged_branch_settings(tenant_id, branch_id);
CREATE INDEX IF NOT EXISTS idx_user_branches_tenant_branch_fk
  ON user_branches(tenant_id, branch_id);
CREATE INDEX IF NOT EXISTS idx_user_roles_tenant_role_fk
  ON user_roles(tenant_id, role_id);
CREATE INDEX IF NOT EXISTS idx_enterprise_readiness_results_tenant_branch_fk
  ON enterprise_readiness_results(tenant_id, branch_id);

INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(40,'foreign_key_lookup_indexes','foreign-key-lookup-indexes-0040-v1',CURRENT_TIMESTAMP);
