import { sha256Hex } from '../utils/crypto';

export interface UploadIntent {
  id: string;
  key: string;
  token_hash: string;
  max_size: number;
  mime_type: string;
  variants: string | null;
  created_at: string;
  expires_at: number;
  completed_at: string | null;
  confirmed_at: string | null;
}

export async function createUploadIntent(
  db: D1Database,
  input: {
    id: string;
    key: string;
    token: string;
    maxSize: number;
    mimeType: string;
    variants: { name: string; key: string }[];
    expiresAt: number;
  }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO upload_intents (id, key, token_hash, max_size, mime_type, variants, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      input.id,
      input.key,
      await sha256Hex(input.token),
      input.maxSize,
      input.mimeType,
      input.variants.length > 0 ? JSON.stringify(input.variants) : null,
      new Date().toISOString(),
      input.expiresAt
    )
    .run();
}

export async function getUploadIntent(
  db: D1Database,
  id: string
): Promise<UploadIntent | null> {
  return db
    .prepare(`SELECT * FROM upload_intents WHERE id = ?`)
    .bind(id)
    .first<UploadIntent>();
}

/** Validates the intent against the URL credentials and its lifecycle state. */
export async function validateUploadIntent(
  db: D1Database,
  input: {
    intentId: string;
    key: string;
    token: string;
    expiresAt: number;
    stage: 'put' | 'confirm';
  }
): Promise<{ intent: UploadIntent } | { error: string; status: 400 | 403 | 409 }> {
  const intent = await getUploadIntent(db, input.intentId);
  if (!intent) {
    return { error: 'Upload intent not found', status: 403 };
  }
  if (intent.key !== input.key) {
    return { error: 'Upload intent does not match this key', status: 403 };
  }
  if (intent.expires_at < Math.floor(Date.now() / 1000) || intent.expires_at !== input.expiresAt) {
    return { error: 'Upload intent expired', status: 403 };
  }

  const tokenHash = await sha256Hex(input.token);
  if (tokenHash !== intent.token_hash) {
    return { error: 'Upload intent token mismatch', status: 403 };
  }

  if (intent.confirmed_at) {
    return { error: 'Upload intent already confirmed', status: 409 };
  }
  if (input.stage === 'put' && intent.completed_at) {
    return { error: 'Upload intent already completed', status: 409 };
  }

  return { intent };
}

export async function markUploadIntentCompleted(db: D1Database, id: string): Promise<void> {
  await db
    .prepare(`UPDATE upload_intents SET completed_at = ? WHERE id = ? AND completed_at IS NULL`)
    .bind(new Date().toISOString(), id)
    .run();
}

export async function markUploadIntentConfirmed(db: D1Database, id: string): Promise<void> {
  await db
    .prepare(`UPDATE upload_intents SET confirmed_at = ? WHERE id = ? AND confirmed_at IS NULL`)
    .bind(new Date().toISOString(), id)
    .run();
}

/** Housekeeping called from the cron trigger. */
export async function pruneUploadIntents(db: D1Database): Promise<void> {
  await db
    .prepare(`DELETE FROM upload_intents WHERE expires_at < ?`)
    .bind(Math.floor(Date.now() / 1000) - 86400)
    .run();
}
