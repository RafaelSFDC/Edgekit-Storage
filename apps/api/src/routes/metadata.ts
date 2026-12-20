import { Hono } from 'hono';
import type { AppContext } from '../env';
import { apiKeyAuth } from '../middleware/auth';
import { apiError, apiSuccess } from '../utils/response';
import { resolveMimeType } from '../utils/mime';
import { isPrivateStorageKey } from '../utils/keys';
import { getStorage } from '../storage';
import {
  recordSyncedObjects,
  pruneUnseenObjects,
  markMetadataSyncComplete,
  type StoredObjectMetadata,
} from '../db/objects';

export const metadataRouter = new Hono<AppContext>();

/**
 * POST /api/metadata/sync
 * Reconciles the D1 metadata mirror with the R2 bucket (the source of truth).
 * Use it once after upgrading an existing deployment, or after objects were
 * written to R2 by another tool.
 *
 * Query params:
 * - runId:  continue a previous run (returned when the run is incomplete)
 * - cursor: R2 listing cursor (returned when the run is incomplete)
 * - maxPages: pages of 1000 objects per request (default 5, max 50)
 *
 * Requires API Key authentication.
 */
metadataRouter.post('/sync', apiKeyAuth(), async (c) => {
  if (!c.env.DB) {
    return apiError(c, 'Cloudflare D1 is not configured. Metadata sync requires the "DB" binding.', 503);
  }

  const runId = c.req.query('runId') || `sync_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  let cursor = c.req.query('cursor') || undefined;
  const rawMaxPages = parseInt(c.req.query('maxPages') || '5', 10);
  const maxPages = Number.isNaN(rawMaxPages) ? 5 : Math.max(1, Math.min(rawMaxPages, 50));

  let synced = 0;
  let pages = 0;
  let truncated = false;

  try {
    const storage = getStorage(c.env);

    while (pages < maxPages) {
      const listed = await storage.list({
        limit: 1000,
        cursor,
        includeMetadata: true,
      });

      const pageMetadata: StoredObjectMetadata[] = listed.objects.map((obj) => ({
        key: obj.key,
        size: obj.size,
        mimeType: resolveMimeType(obj.key, obj.contentType),
        etag: obj.etag,
        isPrivate: isPrivateStorageKey(obj.key),
        originalName: obj.customMetadata?.originalName ?? null,
        variantOf: obj.customMetadata?.variantOf ?? null,
        variantName: obj.customMetadata?.variantName ?? null,
        uploadedAt: obj.uploaded.toISOString(),
      }));

      // Batched: one D1 query per batch, not per object.
      await recordSyncedObjects(c.env.DB, pageMetadata, runId);
      synced += pageMetadata.length;

      pages++;
      truncated = listed.truncated;
      cursor = listed.truncated ? listed.cursor : undefined;
      if (!truncated) break;
    }

    // Only prune and trust the mirror when the whole bucket was walked.
    let pruned = 0;
    if (!truncated) {
      pruned = await pruneUnseenObjects(c.env.DB, runId);
      await markMetadataSyncComplete(c.env.DB, runId);
    }

    return apiSuccess(c, {
      runId,
      synced,
      pruned,
      complete: !truncated,
      cursor: truncated ? cursor : null,
    });
  } catch (err) {
    console.error('[Metadata Sync Error]:', err);
    return apiError(c, 'Failed to synchronize object metadata', 500);
  }
});
