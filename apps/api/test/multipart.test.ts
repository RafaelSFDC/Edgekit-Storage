import { describe, it, expect } from 'vitest';
import app from '../src/index';
import { createMockEnv, createMockExecutionContext } from './helpers/mock-env';

const API_KEY = 'test-api-key-12345';
const headers = { 'X-API-Key': API_KEY };

function initUpload(
  env: ReturnType<typeof createMockEnv>,
  body: Record<string, unknown> = { filename: 'big.png', mimeType: 'image/png' }
) {
  return app.fetch(
    new Request('http://localhost/api/upload/multipart', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
    createMockExecutionContext()
  );
}

function uploadPart(
  env: ReturnType<typeof createMockEnv>,
  uploadId: string,
  key: string,
  partNumber: number,
  body: string
) {
  return app.fetch(
    new Request(
      `http://localhost/api/upload/multipart/${uploadId}/part/${partNumber}?key=${encodeURIComponent(key)}`,
      { method: 'PUT', headers, body }
    ),
    env,
    createMockExecutionContext()
  );
}

describe('Multipart Upload', () => {
  it('uploads parts and completes the object', async () => {
    const env = createMockEnv();
    const ctx = createMockExecutionContext();

    const init = await initUpload(env);
    expect(init.status).toBe(201);
    const started: any = await init.json();
    const { uploadId, key } = started.data;

    const part1 = await uploadPart(env, uploadId, key, 1, 'hello ');
    expect(part1.status).toBe(200);
    const etag1 = ((await part1.json()) as any).data.etag;

    const part2 = await uploadPart(env, uploadId, key, 2, 'world');
    expect(part2.status).toBe(200);
    const etag2 = ((await part2.json()) as any).data.etag;

    const complete = await app.fetch(
      new Request(`http://localhost/api/upload/multipart/${uploadId}/complete`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key,
          parts: [
            { partNumber: 1, etag: etag1 },
            { partNumber: 2, etag: etag2 },
          ],
        }),
      }),
      env,
      ctx
    );
    expect(complete.status).toBe(201);
    const completed: any = await complete.json();
    expect(completed.data.key).toBe(key);
    expect(completed.data.size).toBe(11);

    const download = await app.fetch(new Request(`http://localhost/f/${key}`), env, ctx);
    expect(download.status).toBe(200);
    expect(await download.text()).toBe('hello world');
  });

  it('aborts an in-progress upload', async () => {
    const env = createMockEnv();
    const init = await initUpload(env);
    const { uploadId, key } = ((await init.json()) as any).data;

    const abort = await app.fetch(
      new Request(
        `http://localhost/api/upload/multipart/${uploadId}?key=${encodeURIComponent(key)}`,
        { method: 'DELETE', headers }
      ),
      env,
      createMockExecutionContext()
    );
    expect(abort.status).toBe(200);

    const part = await uploadPart(env, uploadId, key, 1, 'data');
    expect(part.status).toBe(500); // upload no longer exists
  });

  it('rejects invalid part numbers and missing keys', async () => {
    const env = createMockEnv();
    const init = await initUpload(env);
    const { uploadId, key } = ((await init.json()) as any).data;

    const zero = await uploadPart(env, uploadId, key, 0, 'data');
    expect(zero.status).toBe(400);

    const noKey = await app.fetch(
      new Request(`http://localhost/api/upload/multipart/${uploadId}/part/1`, {
        method: 'PUT',
        headers,
        body: 'data',
      }),
      env,
      createMockExecutionContext()
    );
    expect(noKey.status).toBe(400);
  });

  it('enforces the part size limit for chunked bodies without Content-Length', async () => {
    const env = createMockEnv({ MAX_PART_SIZE_MB: '0.0001' }); // ~104 bytes
    const init = await initUpload(env);
    const { uploadId, key } = ((await init.json()) as any).data;

    const chunkedBody = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(200));
        controller.close();
      },
    });

    const res = await app.fetch(
      new Request(
        `http://localhost/api/upload/multipart/${uploadId}/part/1?key=${encodeURIComponent(key)}`,
        { method: 'PUT', headers, body: chunkedBody, duplex: 'half' } as any
      ),
      env,
      createMockExecutionContext()
    );

    expect(res.status).toBe(413);
  });

  it('rejects disallowed MIME types at init', async () => {
    const env = createMockEnv();
    const res = await initUpload(env, { filename: 'evil.exe', mimeType: 'application/x-msdownload' });
    expect(res.status).toBe(415);
  });
});
