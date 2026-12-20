import type { Context } from 'hono';
import type { AppContext } from '../env';
import { runInBackground } from '../utils/background';

const WINDOW_SECONDS = 60;
const MAX_ATTEMPTS_PER_WINDOW = 10;

// Best-effort per-isolate fallback when D1 is not configured.
const memoryAttempts = new Map<string, { count: number; windowStart: number }>();

export function getClientIp(c: Context<AppContext>): string {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-real-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

/**
 * Fixed-window login throttle, atomically counted in D1 when available.
 * Returns whether the attempt may proceed and how long until the window resets.
 */
export async function checkLoginRateLimit(
  c: Context<AppContext>
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % WINDOW_SECONDS);
  const retryAfterSeconds = WINDOW_SECONDS - (now % WINDOW_SECONDS);
  const id = `${getClientIp(c)}:${windowStart}`;

  if (c.env.DB) {
    try {
      // One atomic batch: increment, then read the resulting count.
      const results = await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO auth_attempts (id, count, window_start) VALUES (?, 1, ?)
           ON CONFLICT(id) DO UPDATE SET count = auth_attempts.count + 1, window_start = excluded.window_start`
        ).bind(id, windowStart),
        c.env.DB.prepare(`SELECT count FROM auth_attempts WHERE id = ?`).bind(id),
      ]);

      const count = Number((results[1] as any)?.results?.[0]?.count ?? 1);
      if (count > MAX_ATTEMPTS_PER_WINDOW) {
        return { allowed: false, retryAfterSeconds };
      }

      // Opportunistic cleanup of old windows.
      if (count === 1) {
        runInBackground(
          c,
          c.env.DB.prepare(`DELETE FROM auth_attempts WHERE window_start < ?`)
            .bind(windowStart - 3600)
            .run()
            .catch(() => {})
        );
      }

      return { allowed: true, retryAfterSeconds };
    } catch (err) {
      console.warn('[Rate Limit] D1 unavailable, using in-memory fallback:', err);
    }
  }

  const entry = memoryAttempts.get(id);
  const count = entry && entry.windowStart === windowStart ? entry.count + 1 : 1;
  memoryAttempts.set(id, { count, windowStart });

  if (memoryAttempts.size > 1000) {
    for (const [key, value] of memoryAttempts) {
      if (value.windowStart < windowStart) memoryAttempts.delete(key);
    }
  }

  return { allowed: count <= MAX_ATTEMPTS_PER_WINDOW, retryAfterSeconds };
}
