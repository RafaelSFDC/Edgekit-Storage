-- EdgeKit Storage - initial D1 schema
-- Applied with: pnpm --filter @edgekit/api db:migrate:local | db:migrate:remote

-- Webhook subscriptions
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events TEXT NOT NULL DEFAULT '["*"]',
  filter_prefix TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhooks_is_active ON webhooks(is_active);

-- Webhook delivery audit log
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status_code INTEGER,
  response_body TEXT,
  duration_ms INTEGER,
  success INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  FOREIGN KEY (webhook_id) REFERENCES webhooks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_id ON webhook_deliveries(webhook_id);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_created_at ON webhook_deliveries(created_at DESC);

-- Object metadata mirror of the R2 bucket (R2 stays the source of bytes).
-- Enables O(1) statistics, folder/search queries and auditability.
CREATE TABLE IF NOT EXISTS objects (
  key TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  etag TEXT,
  is_private INTEGER NOT NULL DEFAULT 0,
  folder TEXT,
  variant_of TEXT,
  variant_name TEXT,
  original_name TEXT,
  uploaded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_objects_uploaded_at ON objects(uploaded_at DESC);
CREATE INDEX IF NOT EXISTS idx_objects_private ON objects(is_private);
CREATE INDEX IF NOT EXISTS idx_objects_folder ON objects(folder);
CREATE INDEX IF NOT EXISTS idx_objects_variant_of ON objects(variant_of);
