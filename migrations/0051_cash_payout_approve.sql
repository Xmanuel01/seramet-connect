-- "Approve till pay-outs" (cash.payout.approve) is its own permission, so a business chooses which
-- roles approve cashier pay-outs. Roles that approved them before (reconciliation.approve) keep it.
INSERT INTO permissions (code,description) VALUES
  ('cash.payout.approve','Approve cashier pay-outs and petty cash above the branch limit')
ON CONFLICT(code) DO NOTHING;

INSERT INTO role_permissions (tenant_id,role_id,permission_code)
SELECT DISTINCT tenant_id,role_id,'cash.payout.approve'
FROM role_permissions
WHERE permission_code='reconciliation.approve'
ON CONFLICT DO NOTHING;

INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(51,'cash_payout_approve','cash-payout-approve-0051-v1',CURRENT_TIMESTAMP);
