-- An everyday till command reads only the records it concerns, not the restaurant's history
-- (src/server/database/command-record-query.ts). These indexes find them without going through
-- closed days: open payment requests, what was written recently, and payment codes and app order
-- numbers used before. Indexes only; no data changes. The conditions and expressions are repeated
-- word for word in the query so the planner can use them.
--
-- Optional, and outside the numbered migrations on purpose: the app gives the same answers without
-- them, only slower with a long history. A new schema version would stop branch PCs with an older
-- installer from connecting, for indexes they do not need.
CREATE INDEX IF NOT EXISTS idx_authoritative_records_open
  ON authoritative_records(tenant_id, entity_type, entity_id)
  WHERE (entity_type = 'state:paymentIntents' AND (status IS NULL OR status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED'))) OR (entity_type = 'payments:intents' AND (status IS NULL OR status NOT IN ('CONFIRMED', 'FAILED', 'CANCELLED', 'EXPIRED', 'REFUNDED')));
CREATE INDEX IF NOT EXISTS idx_authoritative_records_recent
  ON authoritative_records(tenant_id, updated_at)
  WHERE entity_type LIKE 'state:%' OR entity_type LIKE 'payments:%';
CREATE INDEX IF NOT EXISTS idx_authoritative_records_provider_code
  ON authoritative_records(tenant_id, entity_type, (upper(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(json_extract(payload_json, '$.providerTransactionId'), ' ', ''), '-', ''), '/', ''), '.', ''), '_', ''), '#', ''), ':', ''), '+', ''), '*', ''), '(', ''), ')', ''), ',', ''), '&', ''), '@', ''), '!', ''), '=', ''))))
  WHERE entity_type = 'payments:transactions';
CREATE INDEX IF NOT EXISTS idx_authoritative_records_customer_code
  ON authoritative_records(tenant_id, entity_type, (upper(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(json_extract(payload_json, '$.customerReference'), ' ', ''), '-', ''), '/', ''), '.', ''), '_', ''), '#', ''), ':', ''), '+', ''), '*', ''), '(', ''), ')', ''), ',', ''), '&', ''), '@', ''), '!', ''), '=', ''))))
  WHERE entity_type = 'payments:transactions';
CREATE INDEX IF NOT EXISTS idx_authoritative_records_app_order_code
  ON authoritative_records(tenant_id, entity_type, (upper(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(json_extract(payload_json, '$.externalSource.externalOrderId'), ' ', ''), '-', ''), '/', ''), '.', ''), '_', ''), '#', ''), ':', ''), '+', ''), '*', ''), '(', ''), ')', ''), ',', ''), '&', ''), '@', ''), '!', ''), '=', ''))))
  WHERE entity_type = 'state:orders';
