import { Hono } from 'hono';
import { setCookie, deleteCookie, getCookie } from 'hono/cookie';
import type { AppContext } from '../env';
import { apiKeyAuth, passesCsrfCheck, AUTH_COOKIE_NAME } from '../middleware/auth';
import { apiError, apiSuccess } from '../utils/response';
import { timingSafeEqualStr } from '../utils/keys';
import { createSession, revokeSession, SESSION_MAX_AGE_SECONDS } from '../services/sessions';
import { checkLoginRateLimit, getClientIp } from '../services/rate-limit';
import { authKeysRouter } from './auth-keys';

export const authRouter = new Hono<AppContext>();

function getCookieOptions(c: any) {
  const requestUrl = new URL(c.req.url);
  const isLocalhost =
    requestUrl.hostname === 'localhost' ||
    requestUrl.hostname === '127.0.0.1' ||
    requestUrl.hostname === '[::1]';

  const originHeader = c.req.header('origin');
  let isCrossOrigin = false;
  if (originHeader) {
    try {
      const originUrl = new URL(originHeader);
      if (originUrl.host !== requestUrl.host) {
        isCrossOrigin = true;
      }
    } catch {}
  }

  return {
    path: '/',
    secure: !isLocalhost || (isCrossOrigin && originHeader?.startsWith('https:')),
    sameSite: (isCrossOrigin && !isLocalhost ? 'None' : 'Lax') as 'None' | 'Lax',
  };
}

// Scoped API key management lives under /api/auth/keys (admin scope).
authRouter.route('/keys', authKeysRouter);

/**
 * POST /api/auth/login
 * Validates the provided API key and creates a revocable server-side session.
 */
authRouter.post('/login', async (c) => {
  const rate = await checkLoginRateLimit(c);
  if (!rate.allowed) {
    c.header('Retry-After', String(rate.retryAfterSeconds));
    return apiError(c, 'Too many login attempts. Try again later.', 429);
  }

  let body: { apiKey?: string };
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 'Invalid JSON body. Expected { apiKey: string }', 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(c, 'Invalid JSON body. Expected { apiKey: string }', 400);
  }

  const { apiKey } = body;
  if (!apiKey || typeof apiKey !== 'string' || apiKey.trim() === '') {
    return apiError(c, 'Field "apiKey" is required', 400);
  }

  const configuredKey = c.env.API_KEY;
  if (!configuredKey || configuredKey.trim() === '') {
    return apiError(c, 'Server authentication is not configured', 500);
  }

  if (!timingSafeEqualStr(apiKey.trim(), configuredKey)) {
    return apiError(c, 'Invalid API Key', 401);
  }

  const sessionToken = await createSession(c.env.DB, configuredKey, {
    userAgent: c.req.header('user-agent'),
    ip: getClientIp(c),
    maxAgeSeconds: SESSION_MAX_AGE_SECONDS,
  });
  const cookieOpts = getCookieOptions(c);

  setCookie(c, AUTH_COOKIE_NAME, sessionToken, {
    ...cookieOpts,
    httpOnly: true,
    maxAge: SESSION_MAX_AGE_SECONDS,
  });

  return apiSuccess(c, {
    authenticated: true,
    message: 'Authentication successful. HttpOnly session cookie established.',
  });
});

/**
 * POST /api/auth/logout
 * Revokes the server-side session (if D1 is configured) and clears the cookie.
 */
authRouter.post('/logout', async (c) => {
  const sessionToken = getCookie(c, AUTH_COOKIE_NAME);

  // Logout is a cookie-authenticated mutation: require the CSRF marker too.
  if (sessionToken && !passesCsrfCheck(c)) {
    return apiError(c, 'CSRF validation failed: missing X-Edgekit-Request header or same-origin request', 403);
  }

  if (sessionToken) {
    await revokeSession(c.env.DB, sessionToken);
  }

  const cookieOpts = getCookieOptions(c);
  deleteCookie(c, AUTH_COOKIE_NAME, cookieOpts);

  return apiSuccess(c, {
    authenticated: false,
    message: 'Logged out successfully.',
  });
});

/**
 * GET /api/auth/me
 * Verifies if current session cookie or authorization header is valid.
 */
authRouter.get('/me', apiKeyAuth(), (c) => {
  return apiSuccess(c, {
    authenticated: true,
  });
});
