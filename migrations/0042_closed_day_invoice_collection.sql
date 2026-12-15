-- A bill left unpaid when its business day closes is carried over and collected later. The
-- closed-day lock refused every change to that invoice row, so the carried-over bill could never
-- be paid. Keep what the closed day reported fixed (branch, date, number, currency, total, and
-- no voiding or lowering what was paid) and allow later collection against it. The money
-- collected is booked on the day it is received.
DROP TRIGGER IF EXISTS closed_day_financial_lock_invoice;

CREATE TRIGGER closed_day_financial_lock_invoice
BEFORE UPDATE ON invoices
WHEN EXISTS (
  SELECT 1 FROM day_closes
  WHERE tenant_id = OLD.tenant_id AND branch_id = OLD.branch_id
    AND business_date = OLD.business_date AND status = 'CLOSED'
) AND (
  NEW.branch_id <> OLD.branch_id OR
  NEW.business_date <> OLD.business_date OR
  NEW.invoice_number <> OLD.invoice_number OR
  NEW.currency <> OLD.currency OR
  NEW.total_minor <> OLD.total_minor OR
  NEW.paid_minor < OLD.paid_minor OR
  NEW.status NOT IN ('OPEN', 'PARTIAL', 'PENDING', 'PAID', 'PROVIDER_RECEIVABLE')
)
BEGIN
  SELECT RAISE(ABORT, 'BUSINESS_DATE_CLOSED');
END;

INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(42,'closed_day_invoice_collection','closed-day-invoice-collection-0042-v1',CURRENT_TIMESTAMP);
