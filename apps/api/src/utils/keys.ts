import { nanoid } from 'nanoid';
import { getExtensionFromFilename } from './mime';

export interface GenerateKeyOptions {
  filename: string;
  folder?: string;
  preserveName?: boolean;
  customName?: string;
  isPrivate?: boolean;
}

/**
 * Sanitizes a path component removing dangerous characters and path traversal attempts.
 */
export function sanitizeSegment(segment: string): string {
  return segment
    .replace(/\\/g, '/')
    .replace(/\.\.+/g, '') // remove ..
    .replace(/[^\w\d\-_./]/gi, '_') // only allow alphanumeric, dashes, underscores, dots, slashes
    .replace(/\/+/g, '/') // replace multiple slashes with single slash
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..')
    .map((part) => part.slice(0, 128)) // cap each segment to keep R2 keys bounded
    .join('/')
    .replace(/^\/+|\/+$/g, ''); // trim leading and trailing slashes
}

/**
 * Single source of truth for the reserved private prefix.
 * Some backends/proxies are case-insensitive, so the check is too.
 */
export function isPrivateStorageKey(key: string): boolean {
  return key.replace(/^\/+/, '').toLowerCase().startsWith('private/');
}

/**
 * Removes reserved leading segments from user-supplied paths.
 * `private/` is owned by the server: a public upload must never be stored
 * there, otherwise it is listed as private but served as public.
 */
function stripReservedPrefix(path: string, isPrivate: boolean): string {
  let segments = path.split('/').filter(Boolean);
  while (segments[0]?.toLowerCase() === 'private') {
    segments = segments.slice(1);
  }
  if (isPrivate) {
    segments = ['private', ...segments];
  }
  return segments.join('/');
}

/**
 * Generates a storage key for Cloudflare R2.
 * Structure: [private/][folder/][YYYY/MM/][id].[ext]
 */
export function generateStorageKey(options: GenerateKeyOptions): string {
  const parts: string[] = [];

  // Include custom folder if provided (reserved prefixes are stripped)
  if (options.folder) {
    const cleanFolder = stripReservedPrefix(sanitizeSegment(options.folder), false);
    if (cleanFolder) {
      parts.push(cleanFolder);
    }
  }

  // If a full customName is specified, use it directly (sanitized)
  if (options.customName) {
    const cleanCustom = stripReservedPrefix(sanitizeSegment(options.customName), false);
    if (cleanCustom) {
      parts.push(cleanCustom);
      return finalizeKey(parts, options.isPrivate);
    }
  }

  // Add date partition (YYYY/MM)
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  parts.push(`${year}/${month}`);

  const id = nanoid(10);
  const ext = getExtensionFromFilename(options.filename).slice(0, 16);
  const extSuffix = ext ? `.${ext}` : '';

  if (options.preserveName) {
    // Keep sanitized original base name with id prefix to prevent collisions
    const baseName = sanitizeSegment(options.filename.replace(/\.[^/.]+$/, '')).slice(0, 80);
    parts.push(baseName ? `${id}_${baseName}${extSuffix}` : `${id}${extSuffix}`);
  } else {
    parts.push(`${id}${extSuffix}`);
  }

  return finalizeKey(parts, options.isPrivate);
}

function finalizeKey(parts: string[], isPrivate?: boolean): string {
  const key = parts.filter(Boolean).join('/').slice(0, 512);
  return isPrivate ? `private/${key}` : key;
}

/**
 * Builds the full public or private URL for a given key.
 */
export function resolveFileUrl(
  key: string,
  requestUrl: string,
  publicUrlConfig?: string,
  isPrivate?: boolean
): string {
  const parsedRequest = new URL(requestUrl);
  const workerBase = `${parsedRequest.protocol}//${parsedRequest.host}`;

  // If the file is private, it must be accessed via Worker private route
  if (isPrivate) {
    const cleanKey = key.replace(/^\/+/, '').replace(/^private\//, '');
    return `${workerBase}/private/${cleanKey}`;
  }

  // If a direct public URL is configured (R2 custom domain or r2.dev), use it!
  if (publicUrlConfig && publicUrlConfig.trim() !== '') {
    const base = publicUrlConfig.trim().replace(/\/+$/, '');
    return `${base}/${key}`;
  }

  // Fallback: worker public stream route
  return `${workerBase}/f/${key}`;
}

/**
 * Constant-time string comparison to prevent timing attacks and length leakage.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const maxLen = Math.max(a.length, b.length);
  let mismatch = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    const charA = i < a.length ? a.charCodeAt(i) : 0;
    const charB = i < b.length ? b.charCodeAt(i) : 0;
    mismatch |= charA ^ charB;
  }
  return mismatch === 0;
}

/**
 * Generates an HMAC-SHA256 signature token for a file key and expiration timestamp.
 */
export async function generateSignedToken(
  key: string,
  secret: string,
  expiresAt: number
): Promise<string> {
  if (!secret) {
    throw new Error('Signing secret is not configured');
  }
  const enc = new TextEncoder();
  const keyData = enc.encode(secret);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  // v2 binds the full canonical key (including private/) so a token minted
  // for a public key can never unlock the private one.
  const cleanKey = key.replace(/^\/+/, '');
  const data = enc.encode(`v2:${cleanKey}:${expiresAt}`);
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, data);

  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Legacy (pre-v2) token format, kept only to verify links issued before the
 * upgrade until they expire.
 */
async function generateLegacySignedToken(
  key: string,
  secret: string,
  expiresAt: number
): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const cleanKey = key.replace(/^\/+/, '').replace(/^private\//, '');
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(`${cleanKey}:${expiresAt}`));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Verifies an HMAC-SHA256 signature token and checks expiration.
 */
export async function verifySignedToken(
  key: string,
  secret: string,
  token: string,
  expiresAt: number
): Promise<boolean> {
  if (!secret || !token) {
    return false;
  }

  const now = Math.floor(Date.now() / 1000);
  if (now > expiresAt) {
    return false;
  }

  const expectedToken = await generateSignedToken(key, secret, expiresAt);
  if (timingSafeEqualStr(token, expectedToken)) {
    return true;
  }

  // Backwards compatibility for links issued before the v2 binding.
  const legacyToken = await generateLegacySignedToken(key, secret, expiresAt);
  return timingSafeEqualStr(token, legacyToken);
}

/**
 * Builds a signed URL for a private file with an expiration timestamp.
 */
export async function buildSignedUrl(
  key: string,
  secret: string,
  requestUrl: string,
  expiresInSeconds = 3600
): Promise<{ url: string; expiresAt: number; token: string }> {
  const expiresAt = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const token = await generateSignedToken(key, secret, expiresAt);

  const parsedRequest = new URL(requestUrl);
  const workerBase = `${parsedRequest.protocol}//${parsedRequest.host}`;
  const cleanKey = key.replace(/^\/+/, '').replace(/^private\//, '');
  const url = `${workerBase}/private/${cleanKey}?token=${token}&expires=${expiresAt}`;

  return { url, expiresAt, token };
}

/**
 * Generates an HMAC-SHA256 signature token specifically for presigned uploads.
 * Uses an 'upload:' domain prefix to prevent download tokens from being reused as upload tokens.
 */
export async function generateSignedUploadToken(
  key: string,
  secret: string,
  expiresAt: number,
  intentId?: string
): Promise<string> {
  if (!secret) {
    throw new Error('Signing secret is not configured');
  }
  const enc = new TextEncoder();
  const keyData = enc.encode(secret);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const cleanKey = key.replace(/^\/+/, '');
  // Binding the intent id into the signature prevents dropping the param.
  const data = enc.encode(`upload:${cleanKey}:${expiresAt}${intentId ? `:${intentId}` : ''}`);
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, data);

  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Verifies an HMAC-SHA256 signature token for presigned uploads.
 */
export async function verifySignedUploadToken(
  key: string,
  secret: string,
  token: string,
  expiresAt: number,
  intentId?: string
): Promise<boolean> {
  if (!secret || !token) {
    return false;
  }

  const now = Math.floor(Date.now() / 1000);
  if (now > expiresAt) {
    return false;
  }

  const expectedToken = await generateSignedUploadToken(key, secret, expiresAt, intentId);
  return timingSafeEqualStr(token, expectedToken);
}

/**
 * Builds a presigned upload URL for direct client-to-storage uploads.
 */
export async function buildPresignedUploadUrl(options: {
  key: string;
  secret: string;
  requestUrl: string;
  expiresInSeconds?: number;
  intentId?: string;
}): Promise<{ uploadUrl: string; expiresAt: number; token: string }> {
  const { key, secret, requestUrl, expiresInSeconds = 600, intentId } = options;
  const expiresAt = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const cleanKey = key.replace(/^\/+/, '');
  const token = await generateSignedUploadToken(cleanKey, secret, expiresAt, intentId);

  const parsedRequest = new URL(requestUrl);
  const workerBase = `${parsedRequest.protocol}//${parsedRequest.host}`;
  const intentQuery = intentId ? `&intent=${encodeURIComponent(intentId)}` : '';
  const uploadUrl = `${workerBase}/api/upload/presigned/${cleanKey}?token=${token}&expires=${expiresAt}${intentQuery}`;

  return { uploadUrl, expiresAt, token };
}

/**
 * Generates an HMAC-SHA256 signed session token (<timestamp>.<signatureHex>)
 */
export async function generateSessionToken(secret: string): Promise<string> {
  if (!secret) {
    throw new Error('Signing secret is not configured');
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const keyData = enc.encode(secret);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const data = enc.encode(`session:${timestamp}`);
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, data);
  const signatureHex = Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return `${timestamp}.${signatureHex}`;
}

/**
 * Verifies an HMAC-SHA256 signed session token (<timestamp>.<signatureHex>)
 */
export async function verifySessionToken(
  token: string,
  secret: string,
  maxAgeSeconds = 60 * 60 * 24 * 7 // 7 days
): Promise<boolean> {
  if (!secret || !token || typeof token !== 'string') return false;

  const dotIdx = token.indexOf('.');
  if (dotIdx === -1) return false;

  const timestampStr = token.slice(0, dotIdx);
  const signatureHex = token.slice(dotIdx + 1);

  const timestamp = Number(timestampStr);
  if (isNaN(timestamp) || !signatureHex) return false;

  const now = Math.floor(Date.now() / 1000);
  // Allow up to 60s clock skew, and reject if older than maxAgeSeconds
  if (now < timestamp - 60 || now > timestamp + maxAgeSeconds) {
    return false;
  }

  const enc = new TextEncoder();
  const keyData = enc.encode(secret);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const data = enc.encode(`session:${timestamp}`);
  const expectedSignature = await crypto.subtle.sign('HMAC', cryptoKey, data);
  const expectedHex = Array.from(new Uint8Array(expectedSignature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return timingSafeEqualStr(signatureHex, expectedHex);
}
