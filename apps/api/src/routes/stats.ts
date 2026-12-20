import { Hono } from 'hono';
import type { AppContext } from '../env';
import { apiKeyAuth } from '../middleware/auth';
import { apiSuccess, apiError } from '../utils/response';
import { getObjectStats, getLastCompleteMetadataSync } from '../db/objects';
import { isPrivateStorageKey } from '../utils/keys';
import { getStorage } from '../storage';

export const statsRouter = new Hono<AppContext>();

/**
 * Maximum R2 pages walked when D1 is not configured (1000 objects per page).
 * Keeps the fallback bounded instead of exhausting CPU/subrequests.
 */
const MAX_FALLBACK_PAGES = 100;

/**
 * GET /api/stats
 * Aggregates file and storage statistics.
 * Uses the D1 metadata mirror when available (O(1)); otherwise scans R2 with a
 * bounded page cap and reports whether the scan was truncated.
 * Requires API Key authentication.
 */
statsRouter.get('/', apiKeyAuth(), async (c) => {
  try {
    let metadataStale = false;

    if (c.env.DB) {
      // The mirror is only trustworthy after a complete sync (watermark).
      const lastCompleteSync = await getLastCompleteMetadataSync(c.env.DB);
      if (lastCompleteSync) {
        return apiSuccess(c, await getObjectStats(c.env.DB));
      }

      // Never report zero (or partial numbers) when R2 actually has objects.
      // POST /api/metadata/sync backfills the mirror.
      const probe = await getStorage(c.env).list({ limit: 1 });
      if (probe.objects.length === 0) {
        return apiSuccess(c, await getObjectStats(c.env.DB));
      }
      metadataStale = true;
    }

    let totalFiles = 0;
    let totalBytes = 0;
    let privateFiles = 0;
    let publicFiles = 0;
    const folders = new Set<string>();

    let truncated = true;
    let cursor: string | undefined = undefined;
    let pages = 0;

    while (truncated && pages < MAX_FALLBACK_PAGES) {
      const listed = await getStorage(c.env).list({
        limit: 1000,
        cursor,
      });
      pages++;

      for (const obj of listed.objects) {
        totalFiles++;
        totalBytes += obj.size;
        if (isPrivateStorageKey(obj.key)) {
          privateFiles++;
        } else {
          publicFiles++;
        }

        const slashIdx = obj.key.lastIndexOf('/');
        if (slashIdx !== -1) {
          folders.add(obj.key.slice(0, slashIdx));
        }
      }

      truncated = listed.truncated;
      cursor = listed.truncated ? listed.cursor : undefined;
    }

    return apiSuccess(c, {
      totalFiles,
      totalBytes,
      privateFiles,
      publicFiles,
      foldersCount: folders.size,
      ...(truncated ? { scanTruncated: true } : {}),
      ...(metadataStale ? { metadataStale: true } : {}),
    });
  } catch (err) {
    console.error('[Stats Error]:', err);
    return apiError(c, 'Failed to compute storage statistics', 500);
  }
});
