/**
 * Object metadata mirror in D1.
 * R2 remains the source of truth for bytes; this table makes statistics and
 * folder queries O(1) instead of walking the whole bucket.
 */

export interface StoredObjectMetadata {
  key: string;
  size: number;
  mimeType: string;
  etag?: string | null;
  isPrivate: boolean;
  variantOf?: string | null;
  variantName?: string | null;
  originalName?: string | null;
  uploadedAt: string;
}

export interface StorageStats {
  totalFiles: number;
  totalBytes: number;
  privateFiles: number;
  publicFiles: number;
  foldersCount: number;
}

/** Directory part of a key, matching the dashboard's folder semantics. */
export function folderFromKey(key: string): string | null {
  const slash = key.lastIndexOf('/');
  return slash === -1 ? null : key.slice(0, slash);
}

/**
 * Upserts metadata for a stored object. Never throws: metadata is derived
 * state and must not turn a successful R2 upload into an API error.
 */
export async function recordObject(db: D1Database | undefined, obj: StoredObjectMetadata): Promise<void> {
  if (!db) return;
  try {
    await db
      .prepare(
        `INSERT INTO objects (key, size, mime_type, etag, is_private, folder, variant_of, variant_name, original_name, uploaded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           size = excluded.size,
           mime_type = excluded.mime_type,
           etag = excluded.etag,
           is_private = excluded.is_private,
           folder = excluded.folder,
           variant_of = excluded.variant_of,
           variant_name = excluded.variant_name,
           original_name = excluded.original_name,
           uploaded_at = excluded.uploaded_at,
           -- A fresh upload must not be pruned by a concurrent sync run.
           last_seen_at = NULL`
      )
      .bind(
        obj.key,
        obj.size,
        obj.mimeType,
        obj.etag ?? null,
        obj.isPrivate ? 1 : 0,
        folderFromKey(obj.key),
        obj.variantOf ?? null,
        obj.variantName ?? null,
        obj.originalName ?? null,
        obj.uploadedAt
      )
      .run();
  } catch (err) {
    console.warn('[Object Metadata] Failed to record object:', obj.key, err);
  }
}

/**
 * Upserts metadata discovered by a reconciliation run and stamps it with the
 * run id, so objects that disappeared from R2 can be pruned at the end.
 */
function syncedObjectStatement(db: D1Database, obj: StoredObjectMetadata, runId: string) {
  return db
    .prepare(
      `INSERT INTO objects (key, size, mime_type, etag, is_private, folder, variant_of, variant_name, original_name, uploaded_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         size = excluded.size,
         mime_type = excluded.mime_type,
         etag = excluded.etag,
         is_private = excluded.is_private,
         folder = excluded.folder,
         -- R2 may not carry variant metadata; never erase what an upload recorded.
         variant_of = COALESCE(excluded.variant_of, objects.variant_of),
         variant_name = COALESCE(excluded.variant_name, objects.variant_name),
         original_name = COALESCE(excluded.original_name, objects.original_name),
         uploaded_at = excluded.uploaded_at,
         last_seen_at = excluded.last_seen_at`
    )
    .bind(
      obj.key,
      obj.size,
      obj.mimeType,
      obj.etag ?? null,
      obj.isPrivate ? 1 : 0,
      folderFromKey(obj.key),
      obj.variantOf ?? null,
      obj.variantName ?? null,
      obj.originalName ?? null,
      obj.uploadedAt,
      runId
    );
}

/**
 * Writes synced metadata in batched statements: D1 counts a batch as a single
 * query, so a full page of 1000 objects does not exhaust the per-invocation
 * query budget.
 */
export async function recordSyncedObjects(
  db: D1Database,
  objects: StoredObjectMetadata[],
  runId: string
): Promise<void> {
  for (let i = 0; i < objects.length; i += 200) {
    const chunk = objects.slice(i, i + 200);
    await db.batch(chunk.map((obj) => syncedObjectStatement(db, obj, runId)));
  }
}

const LAST_COMPLETE_SYNC_KEY = 'last_complete_sync';

/** Records that the mirror has been fully reconciled; stats may now trust it. */
export async function markMetadataSyncComplete(db: D1Database, runId: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO metadata_state (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(LAST_COMPLETE_SYNC_KEY, runId, new Date().toISOString())
    .run();
}

/** Returns the last complete sync run id, or null when the mirror was never synced. */
export async function getLastCompleteMetadataSync(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare(`SELECT value FROM metadata_state WHERE key = ?`)
    .bind(LAST_COMPLETE_SYNC_KEY)
    .first<{ value: string }>();
  return row?.value ?? null;
}

/**
 * Prunes metadata not seen by the given run. Rows with a NULL last_seen_at are
 * left alone so uploads racing with a sync are never deleted.
 */
export async function pruneUnseenObjects(db: D1Database, runId: string): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM objects WHERE last_seen_at IS NOT NULL AND last_seen_at <> ?`)
    .bind(runId)
    .run();
  return result.meta?.changes ?? 0;
}

/** Removes metadata for deleted keys in chunks that fit D1's bind limit. */
export async function deleteObjectMetadata(db: D1Database | undefined, keys: string[]): Promise<void> {
  if (!db || keys.length === 0) return;
  try {
    for (let i = 0; i < keys.length; i += 90) {
      const chunk = keys.slice(i, i + 90);
      const placeholders = chunk.map(() => '?').join(', ');
      await db
        .prepare(`DELETE FROM objects WHERE key IN (${placeholders})`)
        .bind(...chunk)
        .run();
    }
  } catch (err) {
    console.warn('[Object Metadata] Failed to delete object metadata:', err);
  }
}

/** Aggregate statistics computed by the database, not by listing R2. */
export async function getObjectStats(db: D1Database): Promise<StorageStats> {
  const totals = await db
    .prepare(
      `SELECT
         COUNT(*) AS total_files,
         COALESCE(SUM(size), 0) AS total_bytes,
         SUM(CASE WHEN is_private = 1 THEN 1 ELSE 0 END) AS private_files,
         SUM(CASE WHEN is_private = 0 THEN 1 ELSE 0 END) AS public_files
       FROM objects`
    )
    .first<{
      total_files: number;
      total_bytes: number;
      private_files: number | null;
      public_files: number | null;
    }>();

  const folders = await db
    .prepare(`SELECT COUNT(DISTINCT folder) AS folders_count FROM objects WHERE folder IS NOT NULL`)
    .first<{ folders_count: number }>();

  return {
    totalFiles: Number(totals?.total_files || 0),
    totalBytes: Number(totals?.total_bytes || 0),
    privateFiles: Number(totals?.private_files || 0),
    publicFiles: Number(totals?.public_files || 0),
    foldersCount: Number(folders?.folders_count || 0),
  };
}
