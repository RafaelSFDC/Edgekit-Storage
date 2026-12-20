import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppContext } from '../env';
import { apiError } from '../utils/response';
import { timingSafeEqualStr } from '../utils/keys';
import { verifySession } from '../services/sessions';
import { hasScope, verifyApiKey, type ApiKeyScope } from '../services/api-keys';
import { runInBackground } from '../utils/background';

export const AUTH_COOKIE_NAME = 'cf_storage_session';
export const CSRF_HEADER = 'X-Edgekit-Request';

/**
 * Scope required by a request: admin for sensitive management routes,
 * read for safe methods, write otherwise.
 */
function getRequiredScope(c: Parameters<MiddlewareHandler<AppContext>>[0]): ApiKeyScope {
  const path = c.req.path;
  if (
    path.startsWith('/api/webhooks') ||
    path.startsWith('/api/auth/keys') ||
    path.startsWith('/api/metadata')
  ) {
    return 'admin';
  }
  return c.req.method === 'GET' || c.req.method === 'HEAD' ? 'read' : 'write';
}

/** CSRF gate for cookie-authenticated mutations: custom header or same-origin. */
export function passesCsrfCheck(c: Parameters<MiddlewareHandler<AppContext>>[0]): boolean {
  if (c.req.header(CSRF_HEADER) === '1') return true;

  const origin = c.req.header('origin');
  if (!origin) return false;

  try {
    return new URL(origin).host === new URL(c.req.url).host;
  } catch {
    return false;
  }
}

/**
 * Middleware that validates the incoming request as either:
 * - Header: 'X-API-Key: <key>' or 'Authorization: Bearer <key>' (master key or scoped API key)
 * - HttpOnly Cookie: server-side session (dashboard), with CSRF protection on mutations
 */
export function apiKeyAuth(): MiddlewareHandler<AppContext> {
  return async (c, next) => {
    const configuredKey = c.env.API_KEY;

    if (!configuredKey || configuredKey.trim() === '') {
      console.error(
        '[Security Warning] API_KEY environment variable is not configured! All protected requests will be rejected.'
      );
      return apiError(c, 'Server authentication is not configured', 500);
    }

    // 1. Header-based credentials
    const xApiKey = c.req.header('X-API-Key');
    const authHeader = c.req.header('Authorization');
    const bearerToken =
      authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
    const presentedKey = xApiKey || bearerToken;

    if (presentedKey) {
      if (timingSafeEqualStr(presentedKey, configuredKey)) {
        return next();
      }

      const record = await verifyApiKey(c.env.DB, presentedKey);
      if (record) {
        const required = getRequiredScope(c);
        if (hasScope(record, required)) {
          const lastUsed = record.last_used_at ? Date.parse(record.last_used_at) : 0;
          if (Date.now() - lastUsed > 5 * 60_000 && c.env.DB) {
            runInBackground(
              c,
              c.env.DB.prepare(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`)
                .bind(new Date().toISOString(), record.id)
                .run()
                .catch(() => {})
            );
          }
          return next();
        }
        return apiError(c, `Forbidden: API key lacks the '${required}' scope`, 403);
      }

      return apiError(c, 'Unauthorized: Invalid API Key', 401);
    }

    // 2. HttpOnly session cookie (dashboard)
    const sessionCookie = getCookie(c, AUTH_COOKIE_NAME);
    if (sessionCookie && (await verifySession(c.env.DB, sessionCookie, configuredKey))) {
      const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method);
      if (isMutation && !passesCsrfCheck(c)) {
        return apiError(
          c,
          `CSRF validation failed: missing ${CSRF_HEADER} header or same-origin request`,
          403
        );
      }
      return next();
    }

    return apiError(c, 'Unauthorized: Invalid or missing API Key', 401);
  };
}
