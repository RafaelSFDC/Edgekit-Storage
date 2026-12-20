import { describe, it, expect, vi, afterEach } from 'vitest';
import app from '../src/index';
import { createMockEnv, createMockExecutionContext } from './helpers/mock-env';
import { processWebhookQueue } from '../src/services/webhook-queue';
import type { WebhookQueueMessage } from '../src/env';

const API_KEY = 'test-api-key-12345';

function apiHeaders(): Record<string, string> {
  return { 'X-API-Key': API_KEY };
}

function seedWebhook(env: ReturnType<typeof createMockEnv>, id = 'wh_test_1') {
  (env.DB as any)._webhooks.set(id, {
    id,
    name: 'test',
    url: 'https://example.com/hook',
    secret: 'whsec_test',
    events: '["*"]',
    filter_prefix: null,
    is_active: 1,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  return id;
}

function fakeMessage(body: WebhookQueueMessage, attempts = 1) {
  const state = { acked: false, retries: [] as unknown[] };
  return {
    body,
    attempts,
    ack: () => {
      state.acked = true;
    },
    retry: (options: unknown) => {
      state.retries.push(options);
    },
    _state: state,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Webhook Queue', () => {
  it('enqueues deliveries instead of calling fetch when the queue binding exists', async () => {
    const sent: any[] = [];
    const env = createMockEnv({
      WEBHOOK_QUEUE: {
        sendBatch: async (messages: any[]) => {
          sent.push(...messages);
        },
        send: async (message: any) => {
          sent.push(message);
        },
      } as any,
    });
    const ctx = createMockExecutionContext();
    seedWebhook(env);

    const formData = new FormData();
    formData.append('file', new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' }));

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const res = await app.fetch(
      new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: apiHeaders(),
        body: formData,
      }),
      env,
      ctx
    );
    expect(res.status).toBe(201);
    await ctx.drain();

    expect(sent).toHaveLength(1);
    expect(sent[0].body.webhookId).toBe('wh_test_1');
    expect(sent[0].body.eventType).toBe('file.uploaded');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('falls back to inline delivery when the queue send fails', async () => {
    const env = createMockEnv({
      WEBHOOK_QUEUE: {
        sendBatch: async () => {
          throw new Error('queue unavailable');
        },
        send: async () => {
          throw new Error('queue unavailable');
        },
      } as any,
    });
    const ctx = createMockExecutionContext();
    seedWebhook(env);

    const fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const formData = new FormData();
    formData.append('file', new File([new Uint8Array([1])], 'a.png', { type: 'image/png' }));

    const res = await app.fetch(
      new Request('http://localhost/api/upload', {
        method: 'POST',
        headers: apiHeaders(),
        body: formData,
      }),
      env,
      ctx
    );
    expect(res.status).toBe(201);
    await ctx.drain();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('drops inactive webhooks and events the subscription no longer matches', async () => {
    const env = createMockEnv();
    const inactiveId = seedWebhook(env, 'wh_inactive');
    (env.DB as any)._webhooks.get(inactiveId).is_active = 0;

    const otherId = seedWebhook(env, 'wh_other');
    (env.DB as any)._webhooks.get(otherId).events = '["file.deleted"]';

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const inactive = fakeMessage({
      webhookId: inactiveId,
      eventId: 'e1',
      eventType: 'file.uploaded',
      payloadData: { key: 'a.png' },
    });
    const unmatched = fakeMessage({
      webhookId: otherId,
      eventId: 'e2',
      eventType: 'file.uploaded',
      payloadData: { key: 'a.png' },
    });

    await processWebhookQueue(
      { messages: [inactive, unmatched], retryAll: () => {} } as any,
      env
    );

    expect(inactive._state.acked).toBe(true);
    expect(unmatched._state.acked).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('acks successful deliveries and retries failed ones with backoff', async () => {
    const env = createMockEnv();
    const webhookId = seedWebhook(env);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok', { status: 200 }))
    );

    const success = fakeMessage({
      webhookId,
      eventId: 'evt_1',
      eventType: 'file.uploaded',
      payloadData: { key: 'a.png' },
    });
    const missing = fakeMessage({
      webhookId: 'wh_missing',
      eventId: 'evt_2',
      eventType: 'file.uploaded',
      payloadData: { key: 'b.png' },
    });

    await processWebhookQueue(
      { messages: [success, missing], retryAll: () => {} } as any,
      env
    );

    expect(success._state.acked).toBe(true);
    expect(success._state.retries).toHaveLength(0);
    expect(missing._state.acked).toBe(true); // unknown webhook is dropped

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('boom', { status: 500 }))
    );

    const failing = fakeMessage(
      { webhookId, eventId: 'evt_3', eventType: 'file.uploaded', payloadData: { key: 'c.png' } },
      2
    );
    await processWebhookQueue({ messages: [failing], retryAll: () => {} } as any, env);

    expect(failing._state.acked).toBe(false);
    expect(failing._state.retries).toEqual([{ delaySeconds: 120 }]);
  });
});
