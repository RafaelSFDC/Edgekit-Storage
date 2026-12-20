import { describe, it, expect } from 'vitest';
import app from '../src/index';
import { createMockEnv, createMockExecutionContext } from './helpers/mock-env';
import { generateSignedToken } from '../src/utils/keys';
import { buildContentDisposition } from '../src/utils/http';

const API_KEY = 'test-api-key-12345';

function apiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'X-API-Key': API_KEY, ...extra };
}

function futureExpiry(seconds = 60): number {
  return Math.floor(Date.now() / 1000) + seconds;
}

describe('Backend hardening (Phase 0)', () => {
  describe('upload size limit', () => {
    it('falls back to the default limit when MAX_FILE_SIZE_MB is invalid', async () => {
      const env = createMockEnv({ MAX_FILE_SIZE_MB: 'abc' });
      const ctx = createMockExecutionContext();
      const formData = new FormData();
      formData.append('file', new File([new Uint8Array(1024)], 'small.png', { type: 'image/png' }));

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
    });

    it('still enforces a tiny but valid limit', async () => {
      const env = createMockEnv({ MAX_FILE_SIZE_MB: '0.0001' }); // ~104 bytes
      const ctx = createMockExecutionContext();
      const formData = new FormData();
      formData.append('file', new File([new Uint8Array(200)], 'too-big.png', { type: 'image/png' }));

      const res = await app.fetch(
        new Request('http://localhost/api/upload', {
          method: 'POST',
          headers: apiHeaders(),
          body: formData,
        }),
        env,
        ctx
      );

      expect(res.status).toBe(413);
    });
  });

  describe('object streaming', () => {
    const content = '0123456789';

    async function seed() {
      const env = createMockEnv();
      await env.BUCKET.put('docs/range.txt', new TextEncoder().encode(content), {
        httpMetadata: { contentType: 'text/plain' },
      });
      return env;
    }

    it('returns 206 with Content-Range for a byte range', async () => {
      const env = await seed();
      const res = await app.fetch(
        new Request('http://localhost/f/docs/range.txt', { headers: { Range: 'bytes=2-5' } }),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe('bytes 2-5/10');
      expect(res.headers.get('content-length')).toBe('4');
      expect(await res.text()).toBe('2345');
    });

    it('supports suffix ranges', async () => {
      const env = await seed();
      const res = await app.fetch(
        new Request('http://localhost/f/docs/range.txt', { headers: { Range: 'bytes=-3' } }),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe('bytes 7-9/10');
      expect(await res.text()).toBe('789');
    });

    it('returns 416 for an unsatisfiable range', async () => {
      const env = await seed();
      const res = await app.fetch(
        new Request('http://localhost/f/docs/range.txt', { headers: { Range: 'bytes=99-' } }),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(416);
      expect(res.headers.get('content-range')).toBe('bytes */10');
    });

    it('answers HEAD with headers and no body', async () => {
      const env = await seed();
      const res = await app.fetch(
        new Request('http://localhost/f/docs/range.txt', { method: 'HEAD' }),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('content-length')).toBe('10');
      expect(res.body).toBeNull();
    });
  });

  describe('signed URL binding', () => {
    it('does not let a token minted for a public key unlock the private one', async () => {
      const env = createMockEnv();
      await env.BUCKET.put('private/foo.txt', new TextEncoder().encode('secret'), {
        httpMetadata: { contentType: 'text/plain' },
      });
      const expires = futureExpiry();
      const publicToken = await generateSignedToken('foo.txt', API_KEY, expires);

      const res = await app.fetch(
        new Request(`http://localhost/private/foo.txt?token=${publicToken}&expires=${expires}`),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(403);
    });

    it('accepts a token minted for the canonical private key', async () => {
      const env = createMockEnv();
      await env.BUCKET.put('private/foo.txt', new TextEncoder().encode('secret'), {
        httpMetadata: { contentType: 'text/plain' },
      });
      const expires = futureExpiry();
      const token = await generateSignedToken('private/foo.txt', API_KEY, expires);

      const res = await app.fetch(
        new Request(`http://localhost/private/foo.txt?token=${token}&expires=${expires}`),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(200);
      expect(await res.text()).toBe('secret');
    });

    it('fails closed when API_KEY is not configured', async () => {
      const env = createMockEnv({ API_KEY: undefined as any });
      const expires = futureExpiry();

      const res = await app.fetch(
        new Request(`http://localhost/private/foo.txt?token=deadbeef&expires=${expires}`),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(403);
    });
  });

  describe('key handling', () => {
    it('never stores a public upload under the reserved private/ prefix', async () => {
      const env = createMockEnv();
      const formData = new FormData();
      formData.append('file', new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' }));
      formData.append('folder', 'private');

      const res = await app.fetch(
        new Request('http://localhost/api/upload', {
          method: 'POST',
          headers: apiHeaders(),
          body: formData,
        }),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(201);
      const json: any = await res.json();
      expect(json.data.key.startsWith('private/')).toBe(false);
      expect(json.data.isPrivate).toBe(false);
    });

    it('treats the reserved prefix case-insensitively (folder=Private)', async () => {
      const env = createMockEnv();
      const formData = new FormData();
      formData.append('file', new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' }));
      formData.append('folder', 'Private');

      const res = await app.fetch(
        new Request('http://localhost/api/upload', {
          method: 'POST',
          headers: apiHeaders(),
          body: formData,
        }),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(201);
      const json: any = await res.json();
      expect(json.data.key.toLowerCase().startsWith('private/')).toBe(false);
      expect(json.data.isPrivate).toBe(false);

      // The URL advertised by the upload must actually be servable.
      const served = await app.fetch(
        new Request(`http://localhost/f/${json.data.key}`),
        env,
        createMockExecutionContext()
      );
      expect(served.status).toBe(200);
    });

    it('escapes backslashes in Content-Disposition', () => {
      const header = buildContentDisposition('report\\final.txt');
      expect(header).toContain('filename="report_final.txt"');
      expect(header).not.toContain('\\\\"');
    });
  });

  describe('write preconditions', () => {
    it('rejects a second presigned upload to the same key without overwriting', async () => {
      const env = createMockEnv();
      const ctx = createMockExecutionContext();

      const handshakeRes = await app.fetch(
        new Request('http://localhost/api/upload/presigned', {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ filename: 'race.png', mimeType: 'image/png' }),
        }),
        env,
        ctx
      );
      expect(handshakeRes.status).toBe(201);
      const handshake: any = await handshakeRes.json();
      const uploadPath = new URL(handshake.data.uploadUrl);

      const first = await app.fetch(
        new Request(`http://localhost${uploadPath.pathname}${uploadPath.search}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'image/png' },
          body: new Uint8Array([1, 1, 1]),
        }),
        env,
        ctx
      );
      expect(first.status).toBe(201);

      const second = await app.fetch(
        new Request(`http://localhost${uploadPath.pathname}${uploadPath.search}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'image/png' },
          body: new Uint8Array([2, 2, 2]),
        }),
        env,
        ctx
      );
      expect(second.status).toBe(409);

      const stored = await env.BUCKET.get(handshake.data.key);
      expect(Array.from(await stored!.bytes())).toEqual([1, 1, 1]);
    });

    it('returns 404 when deleting a key that does not exist', async () => {
      const env = createMockEnv();
      const res = await app.fetch(
        new Request('http://localhost/api/files/does-not-exist.txt', {
          method: 'DELETE',
          headers: apiHeaders(),
        }),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(404);
    });
  });

  describe('routing', () => {
    it('returns a JSON 404 for unknown API paths even when the SPA asset handler is bound', async () => {
      const env = createMockEnv({
        ASSETS: {
          fetch: async () => new Response('<html>index</html>', { status: 200 }),
        } as any,
      });

      const res = await app.fetch(
        new Request('http://localhost/api/unknown-endpoint'),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
    });
  });

  describe('webhook input validation', () => {
    it('rejects the string "false" for isActive', async () => {
      const env = createMockEnv();
      const res = await app.fetch(
        new Request('http://localhost/api/webhooks', {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ name: 'x', url: 'https://example.com/hook', isActive: 'false' }),
        }),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(400);
    });

    it('rejects unknown event names', async () => {
      const env = createMockEnv();
      const res = await app.fetch(
        new Request('http://localhost/api/webhooks', {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ name: 'x', url: 'https://example.com/hook', events: ['file.exploded'] }),
        }),
        env,
        createMockExecutionContext()
      );

      expect(res.status).toBe(400);
    });
  });
});
