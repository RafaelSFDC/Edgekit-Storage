import { Hono } from 'hono';
import type { AppContext } from '../env';
import { apiKeyAuth } from '../middleware/auth';
import { apiError, apiSuccess } from '../utils/response';
import { resolveFileUrl, verifySignedToken, buildSignedUrl, isPrivateStorageKey } from '../utils/keys';
import { resolveMimeType } from '../utils/mime';
import { dispatchWebhookEvent } from '../services/webhook-dispatcher';
import { streamStoredObject } from '../services/object-stream';
import { deleteObjectMetadata } from '../db/objects';
import { getStorage } from '../storage';

export const filesRouter = new Hono<AppContext>();

function normalizeObjectKey(raw: string): string {
  return raw.replace(/^\/+/, '');
}

const isPrivateObjectKey = isPrivateStorageKey;

// ==========================================
// 1. PUBLIC STREAM FALLBACK: GET /f/:key+
// ==========================================
filesRouter.on(['GET', 'HEAD'], '/f/:key{.*}', async (c) => {
  if (c.env.ENABLE_WORKER_FALLBACK_STREAM === 'false') {
    return apiError(
      c,
      'Direct worker streaming is disabled. Access the file through the public R2 domain.',
      403
    );
  }

  const key = c.req.param('key');
  if (!key) {
    return apiError(c, 'File key is required', 400);
  }

  // Prevent accessing files in private/ via the public route (case-insensitive)
  if (isPrivateObjectKey(key)) {
    return apiError(c, 'Access denied: File is private', 403);
  }

  return streamStoredObject(c, {
    key: normalizeObjectKey(key),
    isPrivate: false,
    cacheControl: 'public, max-age=31536000, immutable',
  });
});

// ==========================================
// 2. PROTECTED STREAM: GET /private/:key+
// Supports both signed URL tokens (?token=...&expires=...) and API key authentication.
// ==========================================
filesRouter.on(
  ['GET', 'HEAD'],
  '/private/:key{.*}',
  async (c, next) => {
    const token = c.req.query('token');
    const expires = c.req.query('expires');

    if (token && expires) {
      const key = c.req.param('key') || '';
      const fullKey = isPrivateObjectKey(key)
        ? normalizeObjectKey(key)
        : `private/${normalizeObjectKey(key)}`;
      const expiresNum = Number(expires);

      if (!isNaN(expiresNum)) {
        // Verify exactly one canonical form to avoid key-path ambiguity.
        const isValid = await verifySignedToken(fullKey, c.env.API_KEY, token, expiresNum);
        if (isValid) {
          return next();
        }
      }

      return apiError(c, 'Forbidden: Invalid or expired signed URL', 403);
    }

    // Fall back to standard API key authentication (headers or cookie)
    return apiKeyAuth()(c, next);
  },
  async (c) => {
    const key = c.req.param('key');
    if (!key) {
      return apiError(c, 'File key is required', 400);
    }

    // Auto-prepend private/ if not present
    const fullKey = isPrivateObjectKey(key)
      ? normalizeObjectKey(key)
      : `private/${normalizeObjectKey(key)}`;

    return streamStoredObject(c, {
      key: fullKey,
      isPrivate: true,
      cacheControl: 'private, no-cache, no-store',
    });
  }
);

// ==========================================
// 3. LIST FILES: GET /api/files
// ==========================================
filesRouter.get('/api/files', apiKeyAuth(), async (c) => {
  const rawLimit = parseInt(c.req.query('limit') || '20', 10);
  const limit = isNaN(rawLimit) ? 20 : Math.max(1, Math.min(rawLimit, 100));
  const cursor = c.req.query('cursor');
  const rawPrefix = c.req.query('prefix');
  const prefix = rawPrefix && rawPrefix.trim() !== '' ? rawPrefix.trim().replace(/^\/+/, '') : undefined;
  const rawDelimiter = c.req.query('delimiter');
  const delimiter = rawDelimiter && rawDelimiter.trim() !== '' ? rawDelimiter.trim() : undefined;

  try {
    const listed = await getStorage(c.env).list({
      limit,
      cursor,
      prefix,
      delimiter,
      includeMetadata: true,
    });

    const objects = listed.objects.map((obj) => {
      const isPrivate = isPrivateObjectKey(obj.key);
      const mimeType = resolveMimeType(obj.key, obj.contentType);
      return {
        key: obj.key,
        size: obj.size,
        uploadedAt: obj.uploaded.toISOString(),
        mimeType,
        url: resolveFileUrl(obj.key, c.req.url, c.env.PUBLIC_URL, isPrivate),
        etag: obj.etag,
        customMetadata: obj.customMetadata,
        isPrivate,
      };
    });

    return apiSuccess(c, {
      objects,
      truncated: listed.truncated,
      cursor: listed.truncated ? listed.cursor : null,
      delimitedPrefixes: listed.delimitedPrefixes,
    });
  } catch (err) {
    console.error('[List Error]:', err);
    return apiError(c, 'Failed to list files from R2 storage', 500);
  }
});

// ==========================================
// 4. FILE METADATA: GET /api/files/:key+/meta
// ==========================================
filesRouter.get('/api/files/:key{.*}/meta', apiKeyAuth(), async (c) => {
  const key = c.req.param('key');
  if (!key) {
    return apiError(c, 'File key is required', 400);
  }

  try {
    const head = await getStorage(c.env).head(key);
    if (!head) {
      return apiError(c, 'File not found', 404);
    }

    const isPrivate = isPrivateObjectKey(head.key);
    const mimeType = resolveMimeType(head.key, head.contentType);
    return apiSuccess(c, {
      key: head.key,
      size: head.size,
      uploadedAt: head.uploaded.toISOString(),
      mimeType,
      url: resolveFileUrl(head.key, c.req.url, c.env.PUBLIC_URL, isPrivate),
      etag: head.etag,
      customMetadata: head.customMetadata,
      isPrivate,
    });
  } catch (err) {
    console.error('[Metadata Error]:', err);
    return apiError(c, 'Failed to read file metadata', 500);
  }
});

// ==========================================
// 5. DELETE FILE: DELETE /api/files/:key+
// ==========================================
filesRouter.delete('/api/files/:key{.*}', apiKeyAuth(), async (c) => {
  const key = c.req.param('key');
  if (!key) {
    return apiError(c, 'File key is required', 400);
  }

  try {
    const storage = getStorage(c.env);
    const head = await storage.head(key);
    if (!head) {
      return apiError(c, 'File not found', 404);
    }

    await storage.delete(key);
    await deleteObjectMetadata(c.env.DB, [key]);
    dispatchWebhookEvent(c, 'file.deleted', { key });
    return apiSuccess(c, {
      message: 'File deleted successfully',
      key,
    });
  } catch (err) {
    console.error(`[Delete Error] Failed deleting key ${key}:`, err);
    return apiError(c, 'Failed to delete file from R2 storage', 500);
  }
});

// ==========================================
// 6. BATCH DELETE: POST /api/files/batch-delete
// ==========================================
filesRouter.post('/api/files/batch-delete', apiKeyAuth(), async (c) => {
  let body: { keys?: string[] };
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 'Invalid JSON body. Expected { keys: string[] }', 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(c, 'Invalid JSON body. Expected { keys: string[] }', 400);
  }

  const { keys } = body;
  if (!Array.isArray(keys) || keys.length === 0) {
    return apiError(c, 'Field "keys" must be a non-empty array of file keys', 400);
  }

  const validKeys = keys.filter((k) => typeof k === 'string' && k.trim() !== '');
  if (validKeys.length === 0) {
    return apiError(c, 'No valid file keys provided', 400);
  }

  if (validKeys.length > 1000) {
    return apiError(c, 'Batch size exceeds maximum limit of 1000 keys', 400);
  }

  try {
    await getStorage(c.env).delete(validKeys);
    await deleteObjectMetadata(c.env.DB, validKeys);
    for (const k of validKeys) {
      dispatchWebhookEvent(c, 'file.deleted', { key: k });
    }
    return apiSuccess(c, {
      message: 'Files deleted successfully',
      count: validKeys.length,
      keys: validKeys,
    });
  } catch (err) {
    console.error('[Batch Delete Error]:', err);
    return apiError(c, 'Failed to delete files from R2 storage', 500);
  }
});

// ==========================================
// 7. GENERATE SIGNED URL: POST /api/signed-url
// ==========================================
filesRouter.post('/api/signed-url', apiKeyAuth(), async (c) => {
  let body: { key?: string; expiresInSeconds?: number };
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 'Invalid JSON body. Expected { key: string, expiresInSeconds?: number }', 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(c, 'Invalid JSON body. Expected { key: string, expiresInSeconds?: number }', 400);
  }

  const { key, expiresInSeconds = 3600 } = body;
  if (!key || typeof key !== 'string' || key.trim() === '') {
    return apiError(c, 'Field "key" is required', 400);
  }

  const duration = Math.max(10, Math.min(Number(expiresInSeconds) || 3600, 604800)); // between 10s and 7 days
  const cleanKey = key.trim().replace(/^\/+/, '');
  const fullKey = isPrivateObjectKey(cleanKey) ? cleanKey : `private/${cleanKey}`;

  try {
    const signedData = await buildSignedUrl(fullKey, c.env.API_KEY, c.req.url, duration);

    return apiSuccess(c, {
      url: signedData.url,
      key: fullKey,
      expiresAt: signedData.expiresAt,
      expiresInSeconds: duration,
    });
  } catch (err) {
    console.error('[Signed URL Error]:', err);
    return apiError(c, 'Failed to generate signed URL', 500);
  }
});
