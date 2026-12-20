import { Hono } from 'hono';
import type { AppContext } from '../env';
import { apiKeyAuth } from '../middleware/auth';
import { apiError, apiSuccess } from '../utils/response';
import { createApiKey, listApiKeys, revokeApiKey } from '../services/api-keys';

export const authKeysRouter = new Hono<AppContext>();

// All key-management routes require authentication (admin scope, see getRequiredScope).
authKeysRouter.use('*', apiKeyAuth());

function requireDb(c: any) {
  if (!c.env.DB) {
    return apiError(
      c,
      'Cloudflare D1 is not configured. API key management requires the "DB" binding.',
      503
    );
  }
  return null;
}

/** GET /api/auth/keys - lists keys without their secrets. */
authKeysRouter.get('/', async (c) => {
  const dbError = requireDb(c);
  if (dbError) return dbError;

  try {
    return apiSuccess(c, { keys: await listApiKeys(c.env.DB!) });
  } catch (err) {
    console.error('[API Keys List Error]:', err);
    return apiError(c, 'Failed to list API keys', 500);
  }
});

/** POST /api/auth/keys - creates a scoped key; the full key is shown once. */
authKeysRouter.post('/', async (c) => {
  const dbError = requireDb(c);
  if (dbError) return dbError;

  let body: { name?: string; scopes?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 'Invalid JSON body. Expected { name: string, scopes?: string[] }', 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(c, 'Invalid JSON body. Expected { name: string, scopes?: string[] }', 400);
  }

  if (!body.name || typeof body.name !== 'string' || body.name.trim() === '') {
    return apiError(c, 'Field "name" is required', 400);
  }
  if (body.name.trim().length > 100) {
    return apiError(c, 'Field "name" must be at most 100 characters', 400);
  }

  try {
    const created = await createApiKey(c.env.DB!, {
      name: body.name.trim(),
      scopes: body.scopes,
    });
    return apiSuccess(c, created, 201);
  } catch (err) {
    console.error('[API Key Create Error]:', err);
    return apiError(c, 'Failed to create API key', 500);
  }
});

/** DELETE /api/auth/keys/:id - revokes a key. */
authKeysRouter.delete('/:id', async (c) => {
  const dbError = requireDb(c);
  if (dbError) return dbError;

  const id = c.req.param('id');
  try {
    const revoked = await revokeApiKey(c.env.DB!, id);
    if (!revoked) {
      return apiError(c, 'API key not found', 404);
    }
    return apiSuccess(c, { revoked: true, id });
  } catch (err) {
    console.error('[API Key Revoke Error]:', err);
    return apiError(c, 'Failed to revoke API key', 500);
  }
});
