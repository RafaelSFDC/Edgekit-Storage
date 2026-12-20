import { Hono } from 'hono';
import type { AppContext } from '../env';
import { apiKeyAuth } from '../middleware/auth';
import { apiError, apiSuccess } from '../utils/response';
import { getStorage } from '../storage';
import { generateStorageKey, resolveFileUrl, isPrivateStorageKey } from '../utils/keys';
import { isMimeAllowed, resolveMimeType } from '../utils/mime';
import { getMaxFileSizeBytes, getMaxPartSizeBytes } from '../utils/config';
import { recordObject } from '../db/objects';
import { dispatchWebhookEvent } from '../services/webhook-dispatcher';

export const multipartRouter = new Hono<AppContext>();

multipartRouter.use('*', apiKeyAuth());

const UPLOAD_ID_PATTERN = /^[A-Za-z0-9+/=_.-]{8,512}$/;
const MAX_PART_NUMBER = 10000;

function validateKeyAndUploadId(key: string | undefined, uploadId: string) {
  if (!key || key.trim() === '') return 'Query parameter "key" is required';
  if (key.length > 512) return 'Query parameter "key" is too long';
  if (!UPLOAD_ID_PATTERN.test(uploadId)) return 'Invalid uploadId';
  return null;
}

/**
 * POST /api/upload/multipart
 * Starts a multipart upload for large files.
 * Body: { filename, mimeType, folder?, private?, customName?, preserveName? }
 */
multipartRouter.post('/', async (c) => {
  const storage = getStorage(c.env);
  if (!storage.createMultipartUpload) {
    return apiError(c, 'Multipart uploads are not supported by the configured storage', 501);
  }

  let body: {
    filename?: string;
    mimeType?: string;
    folder?: string;
    private?: boolean | string;
    customName?: string;
    preserveName?: boolean | string;
  };
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 'Invalid JSON body', 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(c, 'Invalid JSON body', 400);
  }
  if (!body.filename || typeof body.filename !== 'string') {
    return apiError(c, 'Field "filename" is required', 400);
  }

  const mimeType = resolveMimeType(body.filename, body.mimeType);
  const allowedConfig = c.env.ALLOWED_MIME_TYPES || 'image/*,application/pdf';
  if (!isMimeAllowed(mimeType, allowedConfig)) {
    return apiError(
      c,
      `File MIME type '${mimeType}' is not allowed. Allowed formats: ${allowedConfig}`,
      415
    );
  }

  const isPrivate = body.private === true || body.private === 'true';
  const key = generateStorageKey({
    filename: body.filename,
    isPrivate,
    folder: typeof body.folder === 'string' ? body.folder : undefined,
    customName: typeof body.customName === 'string' ? body.customName : undefined,
    preserveName: body.preserveName === true || body.preserveName === 'true',
  });

  try {
    const upload = await storage.createMultipartUpload(key, {
      contentType: mimeType,
      customMetadata: {
        originalName: body.filename,
        uploadedAt: new Date().toISOString(),
        uploadedVia: 'multipart',
      },
    });

    return apiSuccess(
      c,
      {
        uploadId: upload.uploadId,
        key: upload.key,
        partSizeHint: 8 * 1024 * 1024,
        maxParts: MAX_PART_NUMBER,
      },
      201
    );
  } catch (err) {
    console.error('[Multipart Init Error]:', err);
    return apiError(c, 'Failed to start multipart upload', 500);
  }
});

/**
 * PUT /api/upload/multipart/:uploadId/part/:partNumber?key=<key>
 * Uploads one part. Returns its etag for the completion call.
 */
multipartRouter.put('/:uploadId/part/:partNumber', async (c) => {
  const storage = getStorage(c.env);
  if (!storage.uploadPart) {
    return apiError(c, 'Multipart uploads are not supported by the configured storage', 501);
  }

  const uploadId = c.req.param('uploadId');
  const key = c.req.query('key');
  const partNumber = Number(c.req.param('partNumber'));

  const validationError = validateKeyAndUploadId(key, uploadId);
  if (validationError) return apiError(c, validationError, 400);

  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PART_NUMBER) {
    return apiError(c, `Part number must be an integer between 1 and ${MAX_PART_NUMBER}`, 400);
  }

  const maxPartBytes = getMaxPartSizeBytes(c.env);
  const contentLength = c.req.header('content-length');
  if (contentLength && Number(contentLength) > maxPartBytes) {
    return apiError(c, `Part exceeds the maximum size of ${maxPartBytes} bytes`, 413);
  }

  if (!c.req.raw.body) {
    return apiError(c, 'Request body is empty', 400);
  }

  // Chunked bodies have no Content-Length: count bytes while streaming.
  let partBytes = 0;
  let exceededLimit = false;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      partBytes += chunk.byteLength;
      if (partBytes > maxPartBytes) {
        exceededLimit = true;
        controller.error(new Error('EXCEEDED_MAX_PART_BYTES'));
        return;
      }
      controller.enqueue(chunk);
    },
  });

  try {
    const part = await storage.uploadPart(key!, uploadId, partNumber, c.req.raw.body.pipeThrough(limiter));
    return apiSuccess(c, part);
  } catch (err) {
    if (exceededLimit) {
      return apiError(c, `Part exceeds the maximum size of ${maxPartBytes} bytes`, 413);
    }
    console.error('[Multipart Part Error]:', err);
    return apiError(c, 'Failed to upload part', 500);
  }
});

/**
 * POST /api/upload/multipart/:uploadId/complete
 * Body: { key, parts: [{ partNumber, etag }] }
 */
multipartRouter.post('/:uploadId/complete', async (c) => {
  const storage = getStorage(c.env);
  if (!storage.completeMultipartUpload) {
    return apiError(c, 'Multipart uploads are not supported by the configured storage', 501);
  }

  const uploadId = c.req.param('uploadId');

  let body: { key?: string; parts?: { partNumber?: number; etag?: string }[] };
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 'Invalid JSON body', 400);
  }

  const key = body?.key;
  const validationError = validateKeyAndUploadId(key, uploadId);
  if (validationError) return apiError(c, validationError, 400);

  if (!Array.isArray(body.parts) || body.parts.length === 0) {
    return apiError(c, 'Field "parts" must be a non-empty array', 400);
  }
  if (body.parts.length > MAX_PART_NUMBER) {
    return apiError(c, `Too many parts (max ${MAX_PART_NUMBER})`, 400);
  }

  const parts: { partNumber: number; etag: string }[] = [];
  const seen = new Set<number>();
  for (const part of body.parts) {
    const partNumber = Number(part?.partNumber);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PART_NUMBER) {
      return apiError(c, 'Each part needs a valid partNumber', 400);
    }
    if (seen.has(partNumber)) {
      return apiError(c, `Duplicate partNumber ${partNumber}`, 400);
    }
    if (!part?.etag || typeof part.etag !== 'string' || part.etag.length > 200) {
      return apiError(c, 'Each part needs a valid etag', 400);
    }
    seen.add(partNumber);
    parts.push({ partNumber, etag: part.etag });
  }

  try {
    const object = await storage.completeMultipartUpload(key!, uploadId, parts);

    const maxBytes = getMaxFileSizeBytes(c.env);
    if (object.size > maxBytes) {
      await storage.delete(object.key);
      return apiError(c, 'Completed file exceeds the maximum allowed size', 413);
    }

    const isPrivate = isPrivateStorageKey(object.key);
    const mimeType = resolveMimeType(object.key, object.contentType);
    const fileUrl = resolveFileUrl(object.key, c.req.url, c.env.PUBLIC_URL, isPrivate);
    const uploadedAt = new Date().toISOString();

    await recordObject(c.env.DB, {
      key: object.key,
      size: object.size,
      mimeType,
      etag: object.etag,
      isPrivate,
      originalName: object.customMetadata?.originalName ?? null,
      uploadedAt,
    });

    dispatchWebhookEvent(c, 'file.uploaded', {
      key: object.key,
      url: fileUrl,
      size: object.size,
      mimeType,
      originalName: object.customMetadata?.originalName,
      isPrivate,
      uploadedAt,
      uploadedVia: 'multipart',
    });

    return apiSuccess(
      c,
      {
        key: object.key,
        url: fileUrl,
        size: object.size,
        mimeType,
        isPrivate,
        uploadedAt,
      },
      201
    );
  } catch (err) {
    console.error('[Multipart Complete Error]:', err);
    return apiError(c, 'Failed to complete multipart upload', 500);
  }
});

/**
 * DELETE /api/upload/multipart/:uploadId?key=<key>
 * Aborts an in-progress multipart upload.
 */
multipartRouter.delete('/:uploadId', async (c) => {
  const storage = getStorage(c.env);
  if (!storage.abortMultipartUpload) {
    return apiError(c, 'Multipart uploads are not supported by the configured storage', 501);
  }

  const uploadId = c.req.param('uploadId');
  const key = c.req.query('key');
  const validationError = validateKeyAndUploadId(key, uploadId);
  if (validationError) return apiError(c, validationError, 400);

  try {
    await storage.abortMultipartUpload(key!, uploadId);
    return apiSuccess(c, { aborted: true, uploadId });
  } catch (err) {
    console.error('[Multipart Abort Error]:', err);
    return apiError(c, 'Failed to abort multipart upload', 500);
  }
});
