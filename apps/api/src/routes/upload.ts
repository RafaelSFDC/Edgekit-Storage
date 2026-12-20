import { Hono } from 'hono';
import type { AppContext } from '../env';
import { apiKeyAuth } from '../middleware/auth';
import { apiError, apiSuccess } from '../utils/response';
import { isMimeAllowed, resolveMimeType, getExtensionFromFilename } from '../utils/mime';
import { getMaxFileSizeBytes } from '../utils/config';
import {
  generateStorageKey,
  resolveFileUrl,
  buildPresignedUploadUrl,
  verifySignedUploadToken,
  sanitizeSegment,
  isPrivateStorageKey,
} from '../utils/keys';
import { dispatchWebhookEvent } from '../services/webhook-dispatcher';
import { recordObject, type StoredObjectMetadata } from '../db/objects';
import {
  createUploadIntent,
  getUploadIntent,
  markUploadIntentCompleted,
  markUploadIntentConfirmed,
  validateUploadIntent,
} from '../db/upload-intents';
import { randomHex } from '../utils/crypto';
import { getStorage } from '../storage';

export const uploadRouter = new Hono<AppContext>();

/**
 * 1. DIRECT UPLOAD: POST / (Requires API Key or Session Cookie)
 * Supports single file upload or file + pre-resized variants (e.g. variant_thumb, variant_medium).
 */
uploadRouter.post('/', apiKeyAuth(), async (c) => {
  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch (err) {
    return apiError(
      c,
      'Invalid form data. Ensure Content-Type is multipart/form-data',
      400,
      err instanceof Error ? err.message : String(err)
    );
  }

  // Support "file" or "image" field as main original file
  const fileEntry = formData.get('file') || formData.get('image');

  if (!fileEntry || !(fileEntry instanceof File)) {
    return apiError(
      c,
      "No valid file provided in request body. Field must be named 'file' or 'image'",
      400
    );
  }

  const file = fileEntry as File;

  // Check file presence and empty payload
  if (file.size === 0) {
    return apiError(c, 'Uploaded file is empty (0 bytes)', 400);
  }

  // Calculate size limits (invalid env values fall back to the default)
  const maxBytes = getMaxFileSizeBytes(c.env);
  const maxMb = maxBytes / (1024 * 1024);
  const storage = getStorage(c.env);
  if (file.size > maxBytes) {
    return apiError(
      c,
      `File size (${(file.size / (1024 * 1024)).toFixed(2)} MB) exceeds maximum allowed limit of ${maxMb} MB`,
      413
    );
  }

  // Resolve and validate MIME type
  const mimeType = resolveMimeType(file.name, file.type);
  const allowedConfig = c.env.ALLOWED_MIME_TYPES || 'image/*,application/pdf';

  if (!isMimeAllowed(mimeType, allowedConfig)) {
    return apiError(
      c,
      `File MIME type '${mimeType}' is not allowed. Allowed formats: ${allowedConfig}`,
      415
    );
  }

  // Optional parameters from form data
  const folder = formData.get('folder')?.toString() || undefined;
  const customName = formData.get('customName')?.toString() || undefined;
  const preserveName = formData.get('preserveName') === 'true' || formData.get('preserveName') === '1';
  const isPrivate = formData.get('private') === 'true' || formData.get('private') === '1';

  // Check for pre-resized variants (fields starting with variant_ or variant[name])
  const variantEntries: { name: string; file: File; mimeType: string }[] = [];
  for (const [fieldName, value] of formData.entries()) {
    if (value instanceof File && value.size > 0) {
      let rawVariantName: string | null = null;
      if (fieldName.startsWith('variant_')) {
        rawVariantName = fieldName.slice('variant_'.length).trim();
      } else if (fieldName.startsWith('variant[') && fieldName.endsWith(']')) {
        rawVariantName = fieldName.slice('variant['.length, -1).trim();
      }
      if (rawVariantName) {
        const variantName = sanitizeSegment(rawVariantName);
        if (variantName) {
          if (value.size > maxBytes) {
            return apiError(
              c,
              `Variant '${variantName}' size (${(value.size / (1024 * 1024)).toFixed(2)} MB) exceeds maximum allowed limit of ${maxMb} MB`,
              413
            );
          }
          const variantMime = resolveMimeType(value.name, value.type);
          if (!isMimeAllowed(variantMime, allowedConfig)) {
            return apiError(
              c,
              `Variant '${variantName}' MIME type '${variantMime}' is not allowed. Allowed formats: ${allowedConfig}`,
              415
            );
          }
          variantEntries.push({ name: variantName, file: value, mimeType: variantMime });
        }
      }
    }
  }

  // Generate storage key for primary file
  const key = generateStorageKey({
    filename: file.name,
    folder,
    customName,
    preserveName,
    isPrivate,
  });

  // Privacy is derived from the final key, never from the client flag alone.
  const effectiveIsPrivate = isPrivateStorageKey(key);
  const writtenKeys: string[] = [];
  const metadataToRecord: StoredObjectMetadata[] = [];
  const uploadedAt = new Date().toISOString();

  try {
    // Save original to Cloudflare R2 (custom keys must not overwrite silently)
    const putResult = await storage.put(key, file.stream(), {
      onlyIfAbsent: Boolean(customName),
      contentType: mimeType,
      customMetadata: {
        originalName: file.name,
        uploadedAt,
        uploadedVia: 'direct',
      },
    });
    if (!putResult) {
      return apiError(c, 'A file already exists at this key', 409);
    }
    writtenKeys.push(key);
    metadataToRecord.push({
      key,
      size: file.size,
      mimeType,
      etag: putResult.etag,
      isPrivate: effectiveIsPrivate,
      originalName: file.name,
      uploadedAt,
    });

    const fileUrl = resolveFileUrl(key, c.req.url, c.env.PUBLIC_URL, effectiveIsPrivate);

    // Save pre-resized variants if provided
    const lastDot = key.lastIndexOf('.');
    const baseKey = lastDot !== -1 ? key.slice(0, lastDot) : key;
    const variantsData: Record<
      string,
      { key: string; url: string; size: number; mimeType: string }
    > = {};

    for (const variant of variantEntries) {
      const variantMime = resolveMimeType(variant.file.name, variant.file.type);
      const variantExt =
        getExtensionFromFilename(variant.file.name) ||
        (lastDot !== -1 ? key.slice(lastDot + 1) : '');
      const variantKey = `${baseKey}_${variant.name}${variantExt ? `.${variantExt}` : ''}`;

      const variantResult = await storage.put(variantKey, variant.file.stream(), {
        onlyIfAbsent: true,
        contentType: variantMime,
        customMetadata: {
          originalName: variant.file.name,
          variantOf: key,
          variantName: variant.name,
          uploadedAt,
          uploadedVia: 'direct',
        },
      });

      if (!variantResult) {
        throw new Error(`A variant file already exists at key '${variantKey}'`);
      }
      writtenKeys.push(variantKey);
      metadataToRecord.push({
        key: variantKey,
        size: variant.file.size,
        mimeType: variantMime,
        etag: variantResult.etag,
        isPrivate: effectiveIsPrivate,
        variantOf: key,
        variantName: variant.name,
        originalName: variant.file.name,
        uploadedAt,
      });

      const variantUrl = resolveFileUrl(variantKey, c.req.url, c.env.PUBLIC_URL, effectiveIsPrivate);
      variantsData[variant.name] = {
        key: variantKey,
        url: variantUrl,
        size: variant.file.size,
        mimeType: variantMime,
      };
    }

    // Mirror metadata in D1 (no-op when D1 is not configured).
    for (const meta of metadataToRecord) {
      await recordObject(c.env.DB, meta);
    }

    // Trigger file.uploaded webhook asynchronously via waitUntil
    dispatchWebhookEvent(c, 'file.uploaded', {
      key,
      url: fileUrl,
      size: file.size,
      mimeType,
      originalName: file.name,
      isPrivate: effectiveIsPrivate,
      uploadedAt: new Date().toISOString(),
      uploadedVia: 'direct',
      variants: Object.keys(variantsData).length > 0 ? variantsData : undefined,
    });

    return apiSuccess(
      c,
      {
        key,
        url: fileUrl,
        size: file.size,
        mimeType,
        originalName: file.name,
        isPrivate: effectiveIsPrivate,
        uploadedAt: new Date().toISOString(),
        ...(Object.keys(variantsData).length > 0 ? { variants: variantsData } : {}),
      },
      201
    );
  } catch (err) {
    // Roll back every object written by this request so no orphans remain.
    for (const writtenKey of writtenKeys) {
      await storage.delete(writtenKey).catch(() => {});
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[Upload Error] Failed storing key ${key}:`, err);
    if (message.includes('already exists')) {
      return apiError(c, message, 409);
    }
    return apiError(c, 'Failed storing file in R2 storage', 500, message);
  }
});

/**
 * 2. GENERATE PRESIGNED UPLOAD URL (HANDSHAKE): POST /presigned (Requires API Key)
 * Called by external backends to create temporary signed upload URLs for the main file and optional variants.
 */
uploadRouter.post('/presigned', apiKeyAuth(), async (c) => {
  let body: {
    filename?: string;
    mimeType?: string;
    folder?: string;
    preserveName?: boolean;
    customName?: string;
    isPrivate?: boolean;
    expiresInSeconds?: number;
    variants?: (string | { name: string; extension?: string })[];
  };

  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 'Invalid JSON body. Expected { filename: string, ... }', 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(c, 'Invalid JSON body. Expected { filename: string, ... }', 400);
  }

  const {
    filename,
    mimeType: reqMimeType,
    folder,
    preserveName = true,
    customName,
    isPrivate = false,
    expiresInSeconds = 600,
    variants: rawVariants,
  } = body;

  if (!filename || typeof filename !== 'string' || filename.trim() === '') {
    return apiError(c, 'Field "filename" is required', 400);
  }

  // Resolve and validate MIME type if specified
  const mimeType = resolveMimeType(filename, reqMimeType);
  const allowedConfig = c.env.ALLOWED_MIME_TYPES || 'image/*,application/pdf';

  if (!isMimeAllowed(mimeType, allowedConfig)) {
    return apiError(
      c,
      `File MIME type '${mimeType}' is not allowed. Allowed formats: ${allowedConfig}`,
      415
    );
  }

  const duration = Math.max(10, Math.min(Number(expiresInSeconds) || 600, 86400)); // 10s to 24h
  const maxBytes = getMaxFileSizeBytes(c.env);

  const cleanFolder = typeof folder === 'string' && folder.trim() ? sanitizeSegment(folder.trim()) : undefined;
  const cleanCustomName = typeof customName === 'string' && customName.trim() ? sanitizeSegment(customName.trim()) : undefined;

  const key = generateStorageKey({
    filename: filename.trim(),
    folder: cleanFolder,
    customName: cleanCustomName,
    preserveName: Boolean(preserveName),
    isPrivate: Boolean(isPrivate),
  });

  const effectiveIsPrivate = isPrivateStorageKey(key);
  const publicOrPrivateUrl = resolveFileUrl(key, c.req.url, c.env.PUBLIC_URL, effectiveIsPrivate);

  // Resolve requested variants first so the upload intent can track them.
  const lastDot = key.lastIndexOf('.');
  const baseKey = lastDot !== -1 ? key.slice(0, lastDot) : key;
  const originalExt = lastDot !== -1 ? key.slice(lastDot + 1) : '';

  const variantTargets: { name: string; key: string; mimeType: string }[] = [];
  if (Array.isArray(rawVariants) && rawVariants.length > 0) {
    for (const item of rawVariants) {
      const rawName =
        typeof item === 'string'
          ? item
          : typeof item === 'object' && typeof item?.name === 'string'
          ? item.name
          : null;
      if (!rawName) continue;
      const vName = sanitizeSegment(rawName);
      if (!vName) continue;

      const rawExt =
        typeof item === 'object' && typeof item?.extension === 'string'
          ? item.extension
          : null;
      const vExt = rawExt ? sanitizeSegment(rawExt) : originalExt || 'webp';
      const vKey = `${baseKey}_${vName}${vExt ? `.${vExt}` : ''}`;
      const vMime = resolveMimeType(vKey, rawExt ? `image/${rawExt}` : mimeType);

      if (!isMimeAllowed(vMime, allowedConfig)) {
        continue;
      }

      variantTargets.push({ name: vName, key: vKey, mimeType: vMime });
    }
  }

  // A pending intent makes the presigned URL single-use and lets the client
  // confirm the upload (records metadata and closes the URL for good).
  const intentId = c.env.DB ? `intent_${randomHex(16)}` : undefined;

  const { uploadUrl, expiresAt, token } = await buildPresignedUploadUrl({
    key,
    secret: c.env.API_KEY,
    requestUrl: c.req.url,
    expiresInSeconds: duration,
    intentId,
  });

  if (intentId && c.env.DB) {
    await createUploadIntent(c.env.DB, {
      id: intentId,
      key,
      token,
      maxSize: maxBytes,
      mimeType,
      variants: variantTargets.map((v) => ({ name: v.name, key: v.key })),
      expiresAt,
    });
  }

  const variantsPresigned: Record<
    string,
    { uploadUrl: string; method: string; key: string; url: string; mimeType: string }
  > = {};

  for (const variant of variantTargets) {
    const presignedV = await buildPresignedUploadUrl({
      key: variant.key,
      secret: c.env.API_KEY,
      requestUrl: c.req.url,
      expiresInSeconds: duration,
    });

    variantsPresigned[variant.name] = {
      uploadUrl: presignedV.uploadUrl,
      method: 'PUT',
      key: variant.key,
      url: resolveFileUrl(variant.key, c.req.url, c.env.PUBLIC_URL, effectiveIsPrivate),
      mimeType: variant.mimeType,
    };
  }

  const workerBase = new URL(c.req.url);
  const confirmUrl = intentId
    ? `${workerBase.protocol}//${workerBase.host}/api/upload/presigned/confirm?intent=${encodeURIComponent(
        intentId
      )}&token=${token}&expires=${expiresAt}`
    : undefined;

  return apiSuccess(
    c,
    {
      uploadUrl,
      method: 'PUT',
      key,
      url: publicOrPrivateUrl,
      expiresAt,
      expiresInSeconds: duration,
      mimeType,
      maxSizeBytes: maxBytes,
      isPrivate: effectiveIsPrivate,
      ...(intentId ? { intentId, confirmUrl } : {}),
      ...(Object.keys(variantsPresigned).length > 0 ? { variants: variantsPresigned } : {}),
    },
    201
  );
});

/**
 * 2.1 CONFIRM PRESIGNED UPLOAD: POST /presigned/confirm?intent=&token=&expires=
 * Records metadata (including variants) and closes the upload intent.
 * Registered before the wildcard PUT route on purpose.
 */
uploadRouter.post('/presigned/confirm', async (c) => {
  const intentId = c.req.query('intent');
  const token = c.req.query('token');
  const expires = c.req.query('expires');

  if (!intentId || !token || !expires) {
    return apiError(c, 'Missing intent, token or expires in query parameters', 400);
  }
  if (!c.env.DB) {
    return apiError(c, 'Upload intents require Cloudflare D1', 503);
  }

  const expiresNum = Number(expires);
  if (isNaN(expiresNum)) {
    return apiError(c, 'Invalid expiration parameter', 400);
  }

  const intent = await getUploadIntent(c.env.DB, intentId);
  if (!intent) {
    return apiError(c, 'Upload intent not found', 403);
  }

  const validation = await validateUploadIntent(c.env.DB, {
    intentId,
    key: intent.key,
    token,
    expiresAt: expiresNum,
    stage: 'confirm',
  });
  if ('error' in validation) {
    return apiError(c, validation.error, validation.status);
  }
  if (!intent.completed_at) {
    return apiError(c, 'Upload has not been completed yet', 409);
  }

  const storage = getStorage(c.env);
  const head = await storage.head(intent.key);
  if (!head) {
    return apiError(c, 'Uploaded object not found', 404);
  }
  if (head.size > intent.max_size) {
    await storage.delete(intent.key);
    return apiError(c, 'Uploaded file exceeds the maximum allowed size', 413);
  }

  const uploadedAt = new Date().toISOString();
  await recordObject(c.env.DB, {
    key: intent.key,
    size: head.size,
    mimeType: resolveMimeType(intent.key, head.contentType),
    etag: head.etag,
    isPrivate: isPrivateStorageKey(intent.key),
    originalName: head.customMetadata?.originalName ?? null,
    uploadedAt,
  });

  // Variants have their own presigned URLs; record the ones that arrived.
  // Entries are stored as { name, key } so names containing "_" or "." survive.
  let variantEntries: { name: string; key: string }[] = [];
  try {
    const parsed = intent.variants ? JSON.parse(intent.variants) : [];
    if (Array.isArray(parsed)) {
      variantEntries = parsed
        .map((item) =>
          typeof item === 'string'
            ? { name: item.split('/').pop() ?? item, key: item }
            : { name: String(item?.name ?? ''), key: String(item?.key ?? '') }
        )
        .filter((v) => v.key);
    }
  } catch {
    variantEntries = [];
  }

  let variantsRecorded = 0;
  for (const variant of variantEntries) {
    const variantHead = await storage.head(variant.key);
    if (!variantHead) continue;
    await recordObject(c.env.DB, {
      key: variant.key,
      size: variantHead.size,
      mimeType: resolveMimeType(variant.key, variantHead.contentType),
      etag: variantHead.etag,
      isPrivate: isPrivateStorageKey(variant.key),
      variantOf: intent.key,
      variantName: variant.name || null,
      originalName: variantHead.customMetadata?.originalName ?? null,
      uploadedAt,
    });
    variantsRecorded++;
  }

  await markUploadIntentConfirmed(c.env.DB, intentId);

  const isPrivate = isPrivateStorageKey(intent.key);
  return apiSuccess(c, {
    key: intent.key,
    url: resolveFileUrl(intent.key, c.req.url, c.env.PUBLIC_URL, isPrivate),
    size: head.size,
    mimeType: resolveMimeType(intent.key, head.contentType),
    isPrivate,
    confirmed: true,
    variantsRecorded,
  });
});

/**
 * 3. EXECUTE PRESIGNED UPLOAD: PUT /presigned/:key+ (Public endpoint validated via HMAC token)
 * Called directly by frontend/client browsers without exposing the master API Key.
 */
uploadRouter.put('/presigned/:key{.*}', async (c) => {
  const key = c.req.param('key');
  if (!key) {
    return apiError(c, 'Storage key is required in URL path', 400);
  }

  const token = c.req.query('token');
  const expires = c.req.query('expires');

  if (!token || !expires) {
    return apiError(c, 'Missing presigned token or expiration in query parameters', 403);
  }

  const expiresNum = Number(expires);
  if (isNaN(expiresNum)) {
    return apiError(c, 'Invalid expiration parameter', 400);
  }

  // The intent id is part of the signed message when present, so it cannot be dropped.
  const intentId = c.req.query('intent');
  const isValid = await verifySignedUploadToken(
    key,
    c.env.API_KEY,
    token,
    expiresNum,
    intentId ?? undefined
  );
  if (!isValid) {
    return apiError(c, 'Forbidden: Presigned upload token is invalid or expired', 403);
  }

  let intentMaxSize: number | undefined;
  if (intentId) {
    if (!c.env.DB) {
      return apiError(c, 'Upload intents require Cloudflare D1', 503);
    }
    const validation = await validateUploadIntent(c.env.DB, {
      intentId,
      key,
      token,
      expiresAt: expiresNum,
      stage: 'put',
    });
    if ('error' in validation) {
      return apiError(c, validation.error, validation.status);
    }
    intentMaxSize = validation.intent.max_size;
  }

  // Check payload size if Content-Length is provided
  const contentLengthHeader = c.req.header('content-length');
  const maxBytes = intentMaxSize ?? getMaxFileSizeBytes(c.env);
  const maxMb = maxBytes / (1024 * 1024);
  const storage = getStorage(c.env);

  if (contentLengthHeader) {
    const parsedLength = Number(contentLengthHeader);
    if (parsedLength === 0) {
      return apiError(c, 'Request body is empty (0 bytes received)', 400);
    }
    if (parsedLength > maxBytes) {
      return apiError(
        c,
        `File size (${(parsedLength / (1024 * 1024)).toFixed(2)} MB) exceeds maximum allowed limit of ${maxMb} MB`,
        413
      );
    }
  }

  if (!c.req.raw.body) {
    return apiError(c, 'Request body is empty (0 bytes received)', 400);
  }

  const contentType = c.req.header('content-type') || 'application/octet-stream';
  const resolvedMime = resolveMimeType(key, contentType);

  const allowedConfig = c.env.ALLOWED_MIME_TYPES || 'image/*,application/pdf';
  if (!isMimeAllowed(resolvedMime, allowedConfig)) {
    return apiError(
      c,
      `File MIME type '${resolvedMime}' is not allowed. Allowed formats: ${allowedConfig}`,
      415
    );
  }

  let totalBytes = 0;
  let exceededLimit = false;

  const countStream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        exceededLimit = true;
        controller.error(new Error('EXCEEDED_MAX_BYTES'));
        return;
      }
      controller.enqueue(chunk);
    },
  });

  const uploadStream = c.req.raw.body.pipeThrough(countStream);

  let wroteObject = false;

  try {
    const putResult = await storage.put(key, uploadStream, {
      // A presigned URL is reusable until it expires; never let it overwrite.
      onlyIfAbsent: true,
      contentType: resolvedMime,
      customMetadata: {
        originalName: key.split('/').pop() || key,
        uploadedAt: new Date().toISOString(),
        uploadedVia: 'presigned-handshake',
      },
    });

    if (!putResult) {
      return apiError(c, 'A file already exists at this key', 409);
    }
    wroteObject = true;

    if (totalBytes === 0) {
      await storage.delete(key);
      return apiError(c, 'Request body is empty (0 bytes received)', 400);
    }

    if (intentId && c.env.DB) {
      await markUploadIntentCompleted(c.env.DB, intentId);
    }

    const isPrivate = isPrivateStorageKey(key);
    const fileUrl = resolveFileUrl(key, c.req.url, c.env.PUBLIC_URL, isPrivate);
    const size = putResult?.size || totalBytes;

    await recordObject(c.env.DB, {
      key,
      size,
      mimeType: resolvedMime,
      etag: putResult.etag,
      isPrivate,
      originalName: key.split('/').pop() || key,
      uploadedAt: new Date().toISOString(),
    });

    // Trigger file.uploaded webhook asynchronously via waitUntil
    dispatchWebhookEvent(c, 'file.uploaded', {
      key,
      url: fileUrl,
      size,
      mimeType: resolvedMime,
      originalName: key.split('/').pop() || key,
      isPrivate,
      uploadedAt: new Date().toISOString(),
      uploadedVia: 'presigned-handshake',
    });

    return apiSuccess(
      c,
      {
        key,
        url: fileUrl,
        size,
        mimeType: resolvedMime,
        isPrivate,
        uploadedAt: new Date().toISOString(),
      },
      201
    );
  } catch (err: any) {
    if (exceededLimit || err?.message?.includes('EXCEEDED_MAX_BYTES')) {
      // R2 puts are atomic: a stream that errors leaves no object behind.
      // Only clean up if the put actually completed.
      if (wroteObject) {
        await storage.delete(key).catch(() => {});
      }
      return apiError(
        c,
        `File size (${(totalBytes / (1024 * 1024)).toFixed(2)} MB) exceeds maximum allowed limit of ${maxMb} MB`,
        413
      );
    }
    console.error(`[Presigned Upload Error] Failed storing key ${key}:`, err);
    return apiError(
      c,
      'Failed storing file in R2 storage',
      500,
      err instanceof Error ? err.message : String(err)
    );
  }
});
