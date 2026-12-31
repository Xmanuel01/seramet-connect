-- Portions and goods counted by hand (docs/ITEM_COUNTS.md). A count is one pot of food or one kind
-- of bought drink at a branch; the menu items linked to it take from it when they are sold. The
-- sale and its movement are written in the same database transaction as the order.
PRAGMA foreign_keys = ON;

CREATE TABLE item_counts (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('FOOD', 'GOODS')),
  name TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0,
  -- Warn below this many; NULL uses the branch's setting.
  low_below INTEGER CHECK (low_below IS NULL OR low_below >= 0),
  level TEXT NOT NULL DEFAULT 'OK' CHECK (level IN ('OK', 'LOW', 'OUT')),
  level_since TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)
);
CREATE INDEX idx_item_counts_branch ON item_counts(tenant_id, branch_id, active);

CREATE TABLE item_count_items (
  tenant_id TEXT NOT NULL,
  count_id TEXT NOT NULL,
  menu_item_id TEXT NOT NULL,
  -- How many one sale takes: 1 plate, or 25 shots for a bottle counted in shots.
  units_per_sale INTEGER NOT NULL DEFAULT 1 CHECK (units_per_sale > 0),
  PRIMARY KEY (tenant_id, count_id, menu_item_id),
  FOREIGN KEY (tenant_id, count_id) REFERENCES item_counts(tenant_id, id)
);
CREATE INDEX idx_item_count_items_menu ON item_count_items(tenant_id, menu_item_id);

CREATE TABLE item_count_movements (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  count_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('ADDED', 'COUNTED', 'REMOVED', 'SALE', 'SALE_RETURNED')),
  quantity_change INTEGER NOT NULL,
  quantity_after INTEGER NOT NULL,
  order_id TEXT,
  -- For a sale: the item sold and how many one took, so a cancellation gives back exactly that.
  menu_item_id TEXT,
  units_per_sale INTEGER,
  note TEXT,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, count_id, idempotency_key),
  FOREIGN KEY (tenant_id, count_id) REFERENCES item_counts(tenant_id, id)
);
CREATE INDEX idx_item_count_movements_recent ON item_count_movements(tenant_id, count_id, created_at);
CREATE INDEX idx_item_count_movements_order ON item_count_movements(tenant_id, order_id);

CREATE TABLE item_count_settings (
  tenant_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  food_low_below INTEGER NOT NULL DEFAULT 5 CHECK (food_low_below >= 0),
  goods_low_below INTEGER NOT NULL DEFAULT 5 CHECK (goods_low_below >= 0),
  stop_at_zero INTEGER NOT NULL DEFAULT 1 CHECK (stop_at_zero IN (0, 1)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, branch_id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches(tenant_id, id)
);

-- POSTGRES_ONLY: ALTER TABLE item_counts ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE item_count_items ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE item_count_movements ENABLE ROW LEVEL SECURITY;
-- POSTGRES_ONLY: ALTER TABLE item_count_settings ENABLE ROW LEVEL SECURITY;

-- Entering portions is its own permission, so an owner can give it to the chef or dispatch only.
-- Whoever works the kitchen screen starts with it. Choosing which dishes share a count, and
-- everything about bought goods, stays with whoever may adjust stock.
INSERT INTO permissions (code,description) VALUES
  ('kitchen.portions.record','Enter how many portions of a dish are ready')
ON CONFLICT(code) DO NOTHING;

INSERT INTO role_permissions (tenant_id,role_id,permission_code)
SELECT DISTINCT tenant_id,role_id,'kitchen.portions.record'
FROM role_permissions
WHERE permission_code IN ('kitchen.operate','inventory.adjust')
ON CONFLICT DO NOTHING;

INSERT INTO schema_migrations(version,name,checksum,applied_at)
VALUES(52,'item_counts','item-counts-0052-v1',CURRENT_TIMESTAMP);
