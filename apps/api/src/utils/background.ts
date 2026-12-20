import type { Context } from 'hono';


/**
 * Schedules work after the response without crashing when the context has no
 * ExecutionContext (e.g. unit tests calling the app directly).
 */
export function runInBackground(c: Context, promise: Promise<unknown>): void {
  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    void promise.catch(() => {});
  }
}
