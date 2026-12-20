import { randomHex, sha256Hex } from '../utils/crypto';
import { timingSafeEqualStr } from '../utils/keys';

export type ApiKeyScope = 'read' | 'write' | 'admin';

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  key_hash: string;
  scopes: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface CreatedApiKey {
  id: string;
  name: string;
  key: string;
  prefix: string;
  scopes: ApiKeyScope[];
  createdAt: string;
}

// ek_<16 hex id>_<64 hex secret>
const KEY_PATTERN = /^ek_([0-9a-f]{16})_([0-9a-f]{64})$/;
const ALLOWED_SCOPES: ApiKeyScope[] = ['read', 'write', 'admin'];

export function parseScopes(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    // Fail closed: a corrupt scope value must never grant access.
    return Array.isArray(parsed) ? parsed.filter((s) => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

export function normalizeScopes(raw: unknown): ApiKeyScope[] {
  if (!Array.isArray(raw) || raw.length === 0) return ['read'];
  const scopes = raw
    .map((s) => String(s).trim().toLowerCase())
    .filter((s): s is ApiKeyScope => ALLOWED_SCOPES.includes(s as ApiKeyScope));
  return scopes.length > 0 ? [...new Set(scopes)] : ['read'];
}

export function hasScope(record: ApiKeyRecord, required: ApiKeyScope): boolean {
  const scopes = parseScopes(record.scopes);
  if (scopes.includes('*') || scopes.includes('admin')) return true;
  if (required === 'read') return scopes.includes('read') || scopes.includes('write');
  return scopes.includes(required);
}

/**
 * Creates a scoped API key. The full key is returned exactly once; only its
 * SHA-256 hash is stored.
 */
export async function createApiKey(
  db: D1Database,
  input: { name: string; scopes?: unknown }
): Promise<CreatedApiKey> {
  const id = randomHex(8);
  const secret = randomHex(32);
  const scopes = normalizeScopes(input.scopes);
  const createdAt = new Date().toISOString();
  const prefix = `ek_${id}`;

  await db
    .prepare(
      `INSERT INTO api_keys (id, name, prefix, key_hash, scopes, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(id, input.name, prefix, await sha256Hex(secret), JSON.stringify(scopes), createdAt)
    .run();

  return { id, name: input.name, key: `${prefix}_${secret}`, prefix, scopes, createdAt };
}

/** Resolves a presented key to its record, or null when invalid/revoked. */
export async function verifyApiKey(
  db: D1Database | undefined,
  presented: string
): Promise<ApiKeyRecord | null> {
  if (!db) return null;

  const match = KEY_PATTERN.exec(presented);
  if (!match) return null;

  const [, id, secret] = match;
  const record = await db
    .prepare(`SELECT * FROM api_keys WHERE id = ?`)
    .bind(id)
    .first<ApiKeyRecord>();

  if (!record || record.revoked_at) return null;
  if (!timingSafeEqualStr(await sha256Hex(secret), record.key_hash)) return null;

  return record;
}

export async function listApiKeys(db: D1Database) {
  const result = await db
    .prepare(`SELECT id, name, prefix, scopes, created_at, last_used_at, revoked_at FROM api_keys ORDER BY created_at DESC`)
    .all<Omit<ApiKeyRecord, 'key_hash'>>();

  return (result.results || []).map((row) => ({
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: parseScopes(row.scopes),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  }));
}

export async function revokeApiKey(db: D1Database, id: string): Promise<boolean> {
  const existing = await db
    .prepare(`SELECT id, revoked_at FROM api_keys WHERE id = ?`)
    .bind(id)
    .first<{ id: string; revoked_at: string | null }>();

  if (!existing) return false;
  if (existing.revoked_at) return true;

  await db
    .prepare(`UPDATE api_keys SET revoked_at = ? WHERE id = ?`)
    .bind(new Date().toISOString(), id)
    .run();
  return true;
}
