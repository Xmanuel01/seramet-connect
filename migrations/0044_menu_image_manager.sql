CREATE TABLE menu_image_searches (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  branch_id TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('QUEUED','SEARCHING','REVIEW','NO_MATCH','FAILED','CANCELLED','REJECTED','APPROVED')),
  candidates_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  FOREIGN KEY(tenant_id,item_id) REFERENCES menu_catalog_items(tenant_id,id)
);
CREATE INDEX idx_menu_image_search_item ON menu_image_searches(tenant_id,branch_id,item_id,created_at);
CREATE UNIQUE INDEX idx_menu_image_inflight ON menu_image_searches(tenant_id,item_id,branch_id) WHERE status IN ('QUEUED','SEARCHING');
CREATE TABLE menu_image_history (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  branch_id TEXT NOT NULL DEFAULT '',
  object_id TEXT,
  thumbnail_id TEXT,
  metadata_json TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  action TEXT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  FOREIGN KEY(tenant_id,item_id) REFERENCES menu_catalog_items(tenant_id,id),
  FOREIGN KEY(tenant_id,object_id) REFERENCES stored_objects(tenant_id,id),
  FOREIGN KEY(tenant_id,thumbnail_id) REFERENCES stored_objects(tenant_id,id)
);
CREATE INDEX idx_menu_image_history_item ON menu_image_history(tenant_id,branch_id,item_id,created_at);
CREATE TABLE menu_image_cache (
  tenant_id TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  candidates_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,cache_key)
);
CREATE TABLE menu_image_provider_usage (
  provider_key TEXT NOT NULL,
  period TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  blocked_until TEXT,
  remaining TEXT,
  PRIMARY KEY(provider_key,period)
);
-- Only authenticated Worker endpoints access these records. No Supabase Data API access.
-- POSTGRES_ONLY: ALTER TABLE menu_image_searches ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE menu_image_history ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE menu_image_cache ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE menu_image_provider_usage ENABLE ROW LEVEL SECURITY;
INSERT INTO permissions(code,description) VALUES
('menu.images.view','View menu photographs and attribution'),
('menu.images.search','Search permitted photo providers'),
('menu.images.upload','Upload menu photographs'),
('menu.images.approve','Approve menu photographs'),
('menu.images.replace','Replace and restore menu photographs'),
('menu.images.delete','Remove menu photograph assignments'),
('menu.images.bulk','Queue menu photograph searches')
ON CONFLICT(code) DO NOTHING;
INSERT INTO permissions(code,description) VALUES('platform.menu-images.view','View shared photo provider usage; also requires platform administrator allowlist') ON CONFLICT(code) DO NOTHING;
INSERT INTO role_permissions(tenant_id,role_id,permission_code)
SELECT DISTINCT r.tenant_id,r.role_id,p.code FROM role_permissions r CROSS JOIN permissions p
WHERE r.permission_code='setup.import' AND p.code LIKE 'menu.images.%'
ON CONFLICT DO NOTHING;
INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(44,'menu_image_manager','menu-image-manager-0044-v1',CURRENT_TIMESTAMP);
