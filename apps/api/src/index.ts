import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { AppContext, Bindings, WebhookQueueMessage } from './env';
import { healthRouter } from './routes/health';
import { authRouter } from './routes/auth';
import { uploadRouter } from './routes/upload';
import { filesRouter } from './routes/files';
import { webhooksRouter } from './routes/webhooks';
import { statsRouter } from './routes/stats';
import { metadataRouter } from './routes/metadata';
import { multipartRouter } from './routes/multipart';
import { apiError } from './utils/response';
import { redactSecrets } from './utils/http';
import { pruneOldWebhookDeliveries } from './services/webhook-dispatcher';
import { pruneExpiredAuthData } from './services/sessions';
import { pruneUploadIntents } from './db/upload-intents';
import { processWebhookQueue } from './services/webhook-queue';

const app = new Hono<AppContext>();

// Structured request log with a stable request id (echoed to the client).
app.use('*', async (c, next) => {
  const requestId = c.req.header('cf-ray')?.split('-')[0] || crypto.randomUUID();
  const startedAt = Date.now();
  c.header('X-Request-Id', requestId);
  c.set('requestId', requestId);

  // Errors also reach app.onError, which logs them with this request id.
  await next();

  const durationMs = Date.now() - startedAt;
  const path = c.req.path;
  const shouldLog =
    path === '/health' ||
    path === '/api' ||
    path.startsWith('/api/') ||
    path === '/upload' ||
    path.startsWith('/upload/') ||
    path.startsWith('/f/') ||
    path.startsWith('/private/');

  if (shouldLog) {
    console.log(
      JSON.stringify({
        level: 'info',
        requestId,
        method: c.req.method,
        path,
        status: c.res.status,
        durationMs,
      })
    );
  }
});

// Global CORS Middleware
app.use(
  '*',
  cors({
    origin: (origin, c) => {
      if (!origin) return '*';
      const allowedOrigins = c.env.ALLOWED_ORIGINS?.split(',')
        .map((o: string) => o.trim())
        .filter(Boolean);

      if (allowedOrigins && allowedOrigins.length > 0) {
        return allowedOrigins.includes(origin) ? origin : null;
      }

      // If ALLOWED_ORIGINS is not configured, safely allow only same-origin,
      // or localhost origins when the API itself is running on localhost.
      try {
        const originUrl = new URL(origin);
        const requestUrl = new URL(c.req.url);
        const requestIsLocal =
          requestUrl.hostname === 'localhost' ||
          requestUrl.hostname === '127.0.0.1' ||
          requestUrl.hostname === '[::1]';
        const originIsLocal =
          originUrl.hostname === 'localhost' ||
          originUrl.hostname === '127.0.0.1' ||
          originUrl.hostname === '[::1]';

        if (originUrl.host === requestUrl.host || (requestIsLocal && originIsLocal)) {
          return origin;
        }
      } catch {
        return null;
      }

      return null;
    },
    credentials: true,
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'X-Edgekit-Request', 'Content-Length', 'Range', 'Cache-Control', 'X-Requested-With'],
    exposeHeaders: ['Content-Length', 'Content-Type', 'ETag', 'Content-Range', 'Accept-Ranges', 'X-Request-Id'],
    maxAge: 86400,
  })
);

// Mount route modules
app.route('/api/auth', authRouter);
app.route('/api/webhooks', webhooksRouter);
app.route('/api/stats', statsRouter);
app.route('/api/metadata', metadataRouter);
app.route('/api/upload/multipart', multipartRouter);
app.route('/api/upload', uploadRouter);
// Documented legacy paths (/upload, /upload/presigned) kept as aliases.
app.route('/upload/multipart', multipartRouter);
app.route('/upload', uploadRouter);
app.route('/', healthRouter);
app.route('/', filesRouter);

// Root route: serve frontend SPA dashboard or redirect to API info if Accept is JSON
app.get('/', async (c) => {
  if (c.req.header('Accept')?.includes('application/json')) {
    return c.redirect('/api');
  }
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.redirect('/api');
});

// Fallback to static assets (SPA Dashboard) or 404
app.notFound(async (c) => {
  const path = c.req.path;

  // Reserve API prefixes first: with the SPA asset handler these paths would
  // otherwise return index.html with status 200 instead of a JSON 404.
  const isReservedPath = ['/api', '/upload', '/f', '/private', '/health'].some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`)
  );

  if (isReservedPath) {
    return apiError(c, `Route not found: ${c.req.method} ${path}`, 404);
  }

  if (c.env.ASSETS) {
    const assetResponse = await c.env.ASSETS.fetch(c.req.raw);
    if (assetResponse.status !== 404) {
      return assetResponse;
    }

    // SPA fallback for frontend client-side routing (GET only, never with a body)
    const url = new URL(c.req.url);
    url.pathname = '/';
    return c.env.ASSETS.fetch(
      new Request(url.toString(), { method: 'GET', headers: c.req.raw.headers })
    );
  }

  return apiError(c, `Route not found: ${c.req.method} ${path}`, 404);
});

// Global Error Handler
app.onError((err, c) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(
    JSON.stringify({
      level: 'error',
      requestId: c.get('requestId') || 'unknown',
      message: redactSecrets(message),
      stack: err instanceof Error && err.stack ? redactSecrets(err.stack) : undefined,
    })
  );
  // Never leak internal error details to the client.
  return apiError(c, 'Internal server error', 500);
});

// Scheduled Cron Trigger Handler (Automated D1 Retention Pruning)
const scheduledHandler = async (event: any, env: any) => {
  if (env?.DB) {
    try {
      await pruneOldWebhookDeliveries(env.DB, 30);
      await pruneExpiredAuthData(env.DB);
      await pruneUploadIntents(env.DB);
    } catch (err) {
      console.error('[Cron Error] Failed to prune old data:', err);
    }
  }
};

// Queue Consumer Handler (asynchronous webhook delivery with retries/DLQ)
const queueHandler = async (batch: MessageBatch<WebhookQueueMessage>, env: Bindings) => {
  await processWebhookQueue(batch, env);
};

Object.assign(app, { scheduled: scheduledHandler, queue: queueHandler });

export default app;
