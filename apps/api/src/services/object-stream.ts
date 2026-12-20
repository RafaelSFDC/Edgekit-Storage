import type { Context } from 'hono';
import type { AppContext } from '../env';
import { apiError } from '../utils/response';
import { resolveMimeType } from '../utils/mime';
import { resolveFileUrl } from '../utils/keys';
import { buildContentDisposition } from '../utils/http';
import { dispatchWebhookEvent } from './webhook-dispatcher';
import { getStorage, type StoredObjectMeta } from '../storage';

/**
 * MIME types safe to render inline. Everything else is served as an attachment
 * with a sandboxed CSP, so stored SVG/XML/HTML can never execute in our origin.
 */
const INLINE_SAFE_MIME =
  /^(?:image\/(?:jpeg|jpg|png|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|application\/pdf|text\/plain)$/i;

const SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

export interface ByteRange {
  offset: number;
  length: number;
}

/**
 * Parses a single `bytes=` range. Returns null when the header is absent,
 * malformed or multi-range (callers then serve the full object), and
 * 'unsatisfiable' when the range cannot be fulfilled (RFC 9110 -> 416).
 */
export function parseByteRange(
  header: string | undefined,
  size: number
): ByteRange | 'unsatisfiable' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;

  const [, startRaw, endRaw] = match;
  if (!startRaw && !endRaw) return null;

  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix)) return null;
    if (suffix <= 0 || size === 0) return 'unsatisfiable';
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }

  const start = Number(startRaw);
  if (!Number.isFinite(start) || start >= size) return 'unsatisfiable';

  const end = endRaw ? Math.min(Number(endRaw), size - 1) : size - 1;
  if (!Number.isFinite(end) || end < start) return 'unsatisfiable';

  return { offset: start, length: end - start + 1 };
}

function normalizeEtag(tag: string): string {
  return tag.trim().replace(/^W\//, '');
}

function matchesIfNoneMatch(header: string, etag: string): boolean {
  if (header.trim() === '*') return true;
  const normalized = normalizeEtag(etag);
  return header
    .split(',')
    .map((part) => normalizeEtag(part))
    .includes(normalized);
}

/**
 * Streams an R2 object with correct HEAD/Range/conditional semantics,
 * hardening headers and webhook dispatch shared by /f and /private.
 */
export async function streamStoredObject(
  c: Context<AppContext>,
  options: { key: string; isPrivate: boolean; cacheControl: string }
): Promise<Response> {
  const { key, isPrivate, cacheControl } = options;
  const notFoundMessage = isPrivate ? 'Private file not found' : 'File not found';
  const storage = getStorage(c.env);

  let head: StoredObjectMeta | null;
  try {
    head = await storage.head(key);
  } catch {
    head = null;
  }
  if (!head) {
    return apiError(c, notFoundMessage, 404);
  }

  const etag = head.etag;
  const ifNoneMatch = c.req.header('if-none-match');
  if (ifNoneMatch && matchesIfNoneMatch(ifNoneMatch, etag)) {
    return new Response(null, {
      status: 304,
      headers: { etag, 'cache-control': cacheControl },
    });
  }

  const resolvedMime = resolveMimeType(key, head.contentType);
  const baseMime = resolvedMime.split(';')[0].trim().toLowerCase();
  const rangeHeader = c.req.header('range');
  const range = parseByteRange(rangeHeader, head.size);

  if (range === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: {
        'content-range': `bytes */${head.size}`,
        'accept-ranges': 'bytes',
      },
    });
  }

  const isHeadRequest = c.req.method === 'HEAD';

  // HEAD is metadata-only: never pull the object body from R2 for it.
  let object: Awaited<ReturnType<typeof storage.get>> = null;
  if (!isHeadRequest) {
    try {
      object = await storage.get(
        key,
        range ? { range: { offset: range.offset, length: range.length } } : undefined
      );
    } catch {
      object = null;
    }
    if (!object) {
      return apiError(c, notFoundMessage, 404);
    }
  }

  const metadata: StoredObjectMeta = object ?? head;
  const headers = new Headers();
  metadata.writeHttpMetadata(headers);
  headers.set('etag', metadata.etag);
  headers.set('cache-control', cacheControl);
  headers.set('x-content-type-options', 'nosniff');
  headers.set('accept-ranges', 'bytes');

  if (!headers.get('content-type') || headers.get('content-type') === 'application/octet-stream') {
    headers.set('content-type', resolvedMime);
  }

  const displayName = head.customMetadata?.originalName || key.split('/').pop() || 'download';

  if (!INLINE_SAFE_MIME.test(baseMime)) {
    headers.set('content-security-policy', SANDBOX_CSP);
    headers.set('content-disposition', buildContentDisposition(displayName, 'attachment'));
  }

  const isDownload = c.req.query('download') === 'true' || c.req.query('download') === '1';
  const customFilename = c.req.query('filename');
  if (isDownload || customFilename) {
    headers.set(
      'content-disposition',
      buildContentDisposition(customFilename || displayName, 'attachment')
    );
  }

  let status = 200;
  if (range) {
    status = 206;
    headers.set('content-length', String(range.length));
    headers.set(
      'content-range',
      `bytes ${range.offset}-${range.offset + range.length - 1}/${head.size}`
    );
  } else {
    headers.set('content-length', String(head.size));
  }

  const isGet = !isHeadRequest;

  // Avoid webhook amplification: ranged requests (video seeking, download
  // managers) do not emit an event per chunk, only full-object reads do.
  if (isGet && !rangeHeader) {
    dispatchWebhookEvent(c, 'file.downloaded', {
      key,
      size: head.size,
      mimeType: resolvedMime,
      isPrivate,
      url: resolveFileUrl(key, c.req.url, c.env.PUBLIC_URL, isPrivate),
      isSignedUrl: Boolean(c.req.query('token') && c.req.query('expires')),
      expiresAt: c.req.query('expires') ? Number(c.req.query('expires')) : undefined,
      customMetadata: head.customMetadata,
    });
  }

  return new Response(isGet ? object!.body : null, { status, headers });
}
