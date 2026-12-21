CREATE TABLE menu_image_provider_settings (
  provider TEXT PRIMARY KEY CHECK(provider IN ('openverse','commons','pexels','unsplash','ai')),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  priority INTEGER NOT NULL CHECK(priority BETWEEN 1 AND 5),
  updated_at TEXT NOT NULL,
  CHECK(provider NOT IN ('unsplash','ai') OR enabled=0)
);
INSERT INTO menu_image_provider_settings VALUES
('openverse',1,1,CURRENT_TIMESTAMP),('commons',1,2,CURRENT_TIMESTAMP),
('pexels',0,3,CURRENT_TIMESTAMP),('unsplash',0,4,CURRENT_TIMESTAMP),('ai',0,5,CURRENT_TIMESTAMP);
-- Contains only externally sourced, verified open photographs, never uploads or menu data.
CREATE TABLE menu_image_library (
  id TEXT PRIMARY KEY,
  source_key TEXT NOT NULL UNIQUE,
  candidate_json TEXT NOT NULL,
  owner_tenant_id TEXT NOT NULL,
  object_id TEXT NOT NULL,
  thumbnail_id TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  FOREIGN KEY(owner_tenant_id,object_id) REFERENCES stored_objects(tenant_id,id),
  FOREIGN KEY(owner_tenant_id,thumbnail_id) REFERENCES stored_objects(tenant_id,id)
);
CREATE INDEX idx_menu_image_library_active ON menu_image_library(active,created_at);
-- Worker-only access; exposing these tables via Data API would leak ownership metadata.
-- POSTGRES_ONLY: ALTER TABLE menu_image_provider_settings ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE menu_image_library ENABLE ROW LEVEL SECURITY;
-- Byte telemetry can exceed 2 GB per day; SQLite INTEGER is already 64-bit.
-- POSTGRES_ONLY: ALTER TABLE menu_image_provider_usage ALTER COLUMN request_count TYPE BIGINT;
INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(45,'shared_menu_images','shared-menu-images-0045-v1',CURRENT_TIMESTAMP);
