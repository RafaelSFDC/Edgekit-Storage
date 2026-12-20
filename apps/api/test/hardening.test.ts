import { describe, it, expect, vi } from 'vitest';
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

  describe('D1 metadata mirror', () => {
    async function upload(
      env: ReturnType<typeof createMockEnv>,
      name: string,
      isPrivate: boolean,
      folder?: string
    ): Promise<any> {
      const formData = new FormData();
      formData.append('file', new File([new Uint8Array(100)], name, { type: 'image/png' }));
      if (folder) formData.append('folder', folder);
      if (isPrivate) formData.append('private', 'true');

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
      return res.json();
    }

    it('records uploads and serves stats from D1 after a complete sync', async () => {
      const env = createMockEnv();
      await upload(env, 'a.png', false, 'avatars');
      await upload(env, 'b.png', true);

      // Without a completed sync the mirror must not be trusted.
      const before: any = await (
        await app.fetch(new Request('http://localhost/api/stats', { headers: apiHeaders() }), env, createMockExecutionContext())
      ).json();
      expect(before.data.metadataStale).toBe(true);

      const sync = await app.fetch(
        new Request('http://localhost/api/metadata/sync', { method: 'POST', headers: apiHeaders() }),
        env,
        createMockExecutionContext()
      );
      expect(sync.status).toBe(200);

      const res = await app.fetch(
        new Request('http://localhost/api/stats', { headers: apiHeaders() }),
        env,
        createMockExecutionContext()
      );
      expect(res.status).toBe(200);
      const json: any = await res.json();
      expect(json.data).toEqual({
        totalFiles: 2,
        totalBytes: 200,
        privateFiles: 1,
        publicFiles: 1,
        foldersCount: 2,
      });
    });

    it('preserves variant linkage across a sync', async () => {
      const env = createMockEnv();
      const formData = new FormData();
      formData.append('file', new File([new Uint8Array(10)], 'main.png', { type: 'image/png' }));
      formData.append('variant_thumb', new File([new Uint8Array(5)], 'main_thumb.png', { type: 'image/png' }));

      const uploadRes = await app.fetch(
        new Request('http://localhost/api/upload', {
          method: 'POST',
          headers: apiHeaders(),
          body: formData,
        }),
        env,
        createMockExecutionContext()
      );
      expect(uploadRes.status).toBe(201);
      const uploaded: any = await uploadRes.json();

      await app.fetch(
        new Request('http://localhost/api/metadata/sync', { method: 'POST', headers: apiHeaders() }),
        env,
        createMockExecutionContext()
      );

      const variant = (env.DB as any)._objects.get(uploaded.data.variants.thumb.key);
      expect(variant.variant_of).toBe(uploaded.data.key);
      expect(variant.variant_name).toBe('thumb');
    });

    it('removes metadata when an object is deleted', async () => {
      const env = createMockEnv();
      const uploaded = await upload(env, 'c.png', false);

      const del = await app.fetch(
        new Request(`http://localhost/api/files/${uploaded.data.key}`, {
          method: 'DELETE',
          headers: apiHeaders(),
        }),
        env,
        createMockExecutionContext()
      );
      expect(del.status).toBe(200);

      const objects = (env.DB as any)._objects as Map<string, unknown>;
      expect(objects.has(uploaded.data.key)).toBe(false);
    });
  });

  describe('metadata sync', () => {
    it('backfills from R2 and prunes objects that disappeared', async () => {
      const env = createMockEnv();
      const ctx = createMockExecutionContext();
      await env.BUCKET.put('images/old.png', new Uint8Array(10));
      await env.BUCKET.put('private/old.bin', new Uint8Array(20));

      const first = await app.fetch(
        new Request('http://localhost/api/metadata/sync', { method: 'POST', headers: apiHeaders() }),
        env,
        ctx
      );
      expect(first.status).toBe(200);
      expect((await first.json() as any).data).toMatchObject({ synced: 2, pruned: 0, complete: true });

      const stats = await app.fetch(
        new Request('http://localhost/api/stats', { headers: apiHeaders() }),
        env,
        ctx
      );
      expect((await stats.json() as any).data).toMatchObject({
        totalFiles: 2,
        totalBytes: 30,
        privateFiles: 1,
      });

      await env.BUCKET.delete('images/old.png');
      const second = await app.fetch(
        new Request('http://localhost/api/metadata/sync', { method: 'POST', headers: apiHeaders() }),
        env,
        ctx
      );
      expect((await second.json() as any).data).toMatchObject({ synced: 1, pruned: 1, complete: true });
    });

    it('falls back to R2 when the mirror is empty but R2 is not', async () => {
      const env = createMockEnv();
      await env.BUCKET.put('uploads/a.png', new Uint8Array(5));

      const res = await app.fetch(
        new Request('http://localhost/api/stats', { headers: apiHeaders() }),
        env,
        createMockExecutionContext()
      );
      const json: any = await res.json();
      expect(json.data.totalFiles).toBe(1);
      expect(json.data.metadataStale).toBe(true);
    });
  });

  describe('presigned upload intents', () => {
    async function handshake(env: ReturnType<typeof createMockEnv>, variants?: string[]) {
      const res = await app.fetch(
        new Request('http://localhost/api/upload/presigned', {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ filename: 'photo.png', mimeType: 'image/png', variants }),
        }),
        env,
        createMockExecutionContext()
      );
      expect(res.status).toBe(201);
      return (await res.json() as any).data;
    }

    function put(
      env: ReturnType<typeof createMockEnv>,
      url: string,
      body: Uint8Array = new Uint8Array([1, 2, 3])
    ) {
      const parsed = new URL(url);
      return app.fetch(
        new Request(`http://localhost${parsed.pathname}${parsed.search}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'image/png' },
          body,
        }),
        env,
        createMockExecutionContext()
      );
    }

    it('accepts one PUT, then requires confirmation and closes the URL', async () => {
      const env = createMockEnv();
      const data = await handshake(env, ['thumb_2x']);

      expect(data.confirmUrl).toBeTruthy();

      const first = await put(env, data.uploadUrl);
      expect(first.status).toBe(201);

      const second = await put(env, data.uploadUrl);
      expect(second.status).toBe(409);

      const variantPut = await put(env, data.variants.thumb_2x.uploadUrl, new Uint8Array([9]));
      expect(variantPut.status).toBe(201);

      const confirm = await app.fetch(
        new Request(data.confirmUrl, { method: 'POST' }),
        env,
        createMockExecutionContext()
      );
      expect(confirm.status).toBe(200);
      expect((await confirm.json() as any).data.confirmed).toBe(true);

      const variantRecord = (env.DB as any)._objects.get(data.variants.thumb_2x.key);
      expect(variantRecord.variant_of).toBe(data.key);
      // Names containing "_" must survive confirmation intact.
      expect(variantRecord.variant_name).toBe('thumb_2x');

      const confirmAgain = await app.fetch(
        new Request(data.confirmUrl, { method: 'POST' }),
        env,
        createMockExecutionContext()
      );
      expect(confirmAgain.status).toBe(409);
    });

    it('refuses confirmation before the upload completes', async () => {
      const env = createMockEnv();
      const data = await handshake(env);

      const confirm = await app.fetch(
        new Request(data.confirmUrl, { method: 'POST' }),
        env,
        createMockExecutionContext()
      );
      expect(confirm.status).toBe(409);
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

  describe('sessions, CSRF and scoped keys', () => {
    function sessionCookieFrom(res: Response): string {
      return (res.headers.get('set-cookie') || '').split(';')[0];
    }

    async function login(env: ReturnType<typeof createMockEnv>): Promise<string> {
      const res = await app.fetch(
        new Request('http://localhost/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: API_KEY }),
        }),
        env,
        createMockExecutionContext()
      );
      expect(res.status).toBe(200);
      return sessionCookieFrom(res);
    }

    it('creates a server-side session that can be revoked by logout', async () => {
      const env = createMockEnv();
      const cookie = await login(env);

      const meBefore = await app.fetch(
        new Request('http://localhost/api/auth/me', { headers: { Cookie: cookie } }),
        env,
        createMockExecutionContext()
      );
      expect(meBefore.status).toBe(200);

      const logout = await app.fetch(
        new Request('http://localhost/api/auth/logout', {
          method: 'POST',
          headers: { Cookie: cookie, 'X-Edgekit-Request': '1' },
        }),
        env,
        createMockExecutionContext()
      );
      expect(logout.status).toBe(200);

      const meAfter = await app.fetch(
        new Request('http://localhost/api/auth/me', { headers: { Cookie: cookie } }),
        env,
        createMockExecutionContext()
      );
      expect(meAfter.status).toBe(401);
    });

    it('requires the CSRF header for cookie-authenticated mutations', async () => {
      const env = createMockEnv();
      const cookie = await login(env);
      const body = JSON.stringify({ keys: ['some-key'] });

      const withoutHeader = await app.fetch(
        new Request('http://localhost/api/files/batch-delete', {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body,
        }),
        env,
        createMockExecutionContext()
      );
      expect(withoutHeader.status).toBe(403);

      const withHeader = await app.fetch(
        new Request('http://localhost/api/files/batch-delete', {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Edgekit-Request': '1' },
          body,
        }),
        env,
        createMockExecutionContext()
      );
      expect(withHeader.status).toBe(200);
    });

    it('enforces API key scopes and revocation', async () => {
      const env = createMockEnv();
      const ctx = createMockExecutionContext();

      const create = await app.fetch(
        new Request('http://localhost/api/auth/keys', {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ name: 'reader', scopes: ['read'] }),
        }),
        env,
        ctx
      );
      expect(create.status).toBe(201);
      const created: any = await create.json();
      const readKey = created.data.key as string;

      const list = await app.fetch(
        new Request('http://localhost/api/files', { headers: { 'X-API-Key': readKey } }),
        env,
        ctx
      );
      expect(list.status).toBe(200);

      const write = await app.fetch(
        new Request('http://localhost/api/files/x.txt', {
          method: 'DELETE',
          headers: { 'X-API-Key': readKey },
        }),
        env,
        ctx
      );
      expect(write.status).toBe(403);

      const admin = await app.fetch(
        new Request('http://localhost/api/webhooks', { headers: { 'X-API-Key': readKey } }),
        env,
        ctx
      );
      expect(admin.status).toBe(403);

      const revoke = await app.fetch(
        new Request(`http://localhost/api/auth/keys/${created.data.id}`, {
          method: 'DELETE',
          headers: apiHeaders(),
        }),
        env,
        ctx
      );
      expect(revoke.status).toBe(200);

      const afterRevoke = await app.fetch(
        new Request('http://localhost/api/files', { headers: { 'X-API-Key': readKey } }),
        env,
        ctx
      );
      expect(afterRevoke.status).toBe(401);
    });

    it('throttles repeated failed logins', async () => {
      const env = createMockEnv();
      const ctx = createMockExecutionContext();

      const attempt = () =>
        app.fetch(
          new Request('http://localhost/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ apiKey: 'wrong-key' }),
          }),
          env,
          ctx
        );

      for (let i = 0; i < 10; i++) {
        expect((await attempt()).status).toBe(401);
      }
      expect((await attempt()).status).toBe(429);
    });
  });

  describe('observability', () => {
    it('echoes a request id and never logs query strings', async () => {
      const env = createMockEnv();
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      try {
        const res = await app.fetch(
          new Request('http://localhost/health?token=supersecret'),
          env,
          createMockExecutionContext()
        );
        expect(res.headers.get('x-request-id')).toBeTruthy();

        const logged = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
        expect(logged).not.toContain('supersecret');
        expect(logged).not.toContain('token=');
      } finally {
        logSpy.mockRestore();
      }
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
