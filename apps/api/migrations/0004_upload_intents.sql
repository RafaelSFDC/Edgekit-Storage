-- Presigned upload intents: a URL is pending until the PUT completes and the
-- client confirms, which records metadata and closes the URL for good.

CREATE TABLE IF NOT EXISTS upload_intents (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  max_size INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  variants TEXT,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  completed_at TEXT,
  confirmed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_upload_intents_key ON upload_intents(key);
CREATE INDEX IF NOT EXISTS idx_upload_intents_expires ON upload_intents(expires_at);
