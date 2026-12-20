-- Metadata mirror reconciliation state.
-- last_seen_at is stamped by POST /api/metadata/sync so rows whose R2 object
-- is gone can be pruned after a complete walk.
ALTER TABLE objects ADD COLUMN last_seen_at TEXT;

CREATE INDEX IF NOT EXISTS idx_objects_last_seen_at ON objects(last_seen_at);

-- Watermark: stats may only trust the mirror after a complete sync.
CREATE TABLE IF NOT EXISTS metadata_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
