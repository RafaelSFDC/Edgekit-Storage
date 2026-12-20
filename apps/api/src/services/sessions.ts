import { randomHex, sha256Hex } from '../utils/crypto';
import { generateSessionToken, timingSafeEqualStr, verifySessionToken } from '../utils/keys';

export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7; // 7 days

/**
 * Creates a server-side session and returns the cookie value `<id>.<secret>`.
 * The secret is stored only as a SHA-256 hash. Without D1 it falls back to the
 * legacy stateless HMAC token so the product still works without a database.
 */
export async function createSession(
  db: D1Database | undefined,
  signingSecret: string,
  options: { userAgent?: string; ip?: string; maxAgeSeconds?: number } = {}
): Promise<string> {
  if (!db) {
    return generateSessionToken(signingSecret);
  }

  const id = randomHex(16);
  const secret = randomHex(32);
  const maxAge = options.maxAgeSeconds ?? SESSION_MAX_AGE_SECONDS;

  await db
    .prepare(
      `INSERT INTO sessions (id, token_hash, created_at, expires_at, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      await sha256Hex(secret),
      new Date().toISOString(),
      Math.floor(Date.now() / 1000) + maxAge,
      options.userAgent ?? null,
      options.ip ?? null
    )
    .run();

  return `${id}.${secret}`;
}

/**
 * Verifies a session cookie. DB-backed sessions are checked for expiry and
 * revocation; the legacy HMAC format is still accepted during migration.
 */
export async function verifySession(
  db: D1Database | undefined,
  token: string,
  signingSecret: string
): Promise<boolean> {
  if (db && token.includes('.')) {
    const dot = token.indexOf('.');
    const id = token.slice(0, dot);
    const secret = token.slice(dot + 1);

    if (id && secret) {
      const row = await db
        .prepare(`SELECT token_hash, expires_at, revoked_at FROM sessions WHERE id = ?`)
        .bind(id)
        .first<{ token_hash: string; expires_at: number; revoked_at: string | null }>();

      if (row) {
        // A known session id is authoritative: never let a revoked, expired
        // or hash-mismatched session fall through to the legacy verifier.
        if (row.revoked_at || Number(row.expires_at) <= Math.floor(Date.now() / 1000)) {
          return false;
        }
        return timingSafeEqualStr(await sha256Hex(secret), row.token_hash);
      }
    }
  }

  // Legacy stateless token (also the no-D1 fallback).
  return verifySessionToken(token, signingSecret);
}

/**
 * Housekeeping for auth tables: expired/revoked sessions and old rate-limit
 * windows. Runs from the scheduled cron trigger.
 */
export async function pruneExpiredAuthData(db: D1Database): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  try {
    await db.batch([
      db
        .prepare(`DELETE FROM sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)`)
        .bind(now - SESSION_MAX_AGE_SECONDS, new Date(Date.now() - 7 * 86400_000).toISOString()),
      db.prepare(`DELETE FROM auth_attempts WHERE window_start < ?`).bind(now - 3600),
    ]);
  } catch (err) {
    console.warn('[Sessions] Failed to prune auth data:', err);
  }
}

/** Revokes the session referenced by the cookie value, if any. */
export async function revokeSession(db: D1Database | undefined, token: string): Promise<void> {
  if (!db || !token.includes('.')) return;
  const id = token.slice(0, token.indexOf('.'));
  if (!id) return;

  try {
    await db
      .prepare(`UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .bind(new Date().toISOString(), id)
      .run();
  } catch (err) {
    console.warn('[Sessions] Failed to revoke session:', err);
  }
}
