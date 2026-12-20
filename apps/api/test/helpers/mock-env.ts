import type { Bindings } from '../../src/env';

export interface MockR2StoredObject {
  key: string;
  data: Uint8Array;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  uploaded: Date;
  httpEtag: string;
}

export function createMockR2Bucket() {
  const store = new Map<string, MockR2StoredObject>();
  const multipartUploads = new Map<string, { key: string; parts: Map<number, Uint8Array>; options?: any }>();

  async function readValue(value: any): Promise<Uint8Array> {
    if (value instanceof Uint8Array) return value;
    if (typeof value === 'string') return new TextEncoder().encode(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (value && typeof value.getReader === 'function') {
      const reader = value.getReader();
      const chunks: Uint8Array[] = [];
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        chunks.push(chunk);
      }
      const total = chunks.reduce((acc, c) => acc + c.length, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.length;
      }
      return merged;
    }
    if (value instanceof Blob || value instanceof File) {
      return new Uint8Array(await value.arrayBuffer());
    }
    return new Uint8Array();
  }

  const bucket: any = {
    _store: store,
    _multipartUploads: multipartUploads,
    async put(
      key: string,
      value: any,
      options?: {
        onlyIf?: { etagDoesNotMatch?: string; etagMatches?: string } | Headers;
        httpMetadata?: { contentType?: string };
        customMetadata?: Record<string, string>;
      }
    ) {
      // Honor conditional writes like real R2 (returns null on precondition failure)
      if (options?.onlyIf && !(options.onlyIf instanceof Headers)) {
        const existing = store.get(key);
        if (options.onlyIf.etagDoesNotMatch === '*' && existing) return null;
        if (options.onlyIf.etagMatches && (!existing || existing.httpEtag !== options.onlyIf.etagMatches)) {
          return null;
        }
      }

      const bytes = await readValue(value);

      const stored: MockR2StoredObject = {
        key,
        data: bytes,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
        uploaded: new Date(),
        httpEtag: `W/"mock-etag-${key}-${Date.now()}"`,
      };
      store.set(key, stored);

      return {
        key,
        size: bytes.length,
        httpEtag: stored.httpEtag,
        uploaded: stored.uploaded,
        httpMetadata: stored.httpMetadata,
        customMetadata: stored.customMetadata,
      };
    },

    async get(
      key: string,
      options?: {
        onlyIf?: Headers;
        range?: Headers | { offset?: number; length?: number; suffix?: number };
      }
    ) {
      const item = store.get(key);
      if (!item) return null;

      // Handle conditional request (If-None-Match)
      if (options?.onlyIf) {
        const ifNoneMatch = options.onlyIf.get('if-none-match');
        if (ifNoneMatch && (ifNoneMatch === item.httpEtag || ifNoneMatch === '*')) {
          return {
            key: item.key,
            size: item.data.length,
            httpEtag: item.httpEtag,
            uploaded: item.uploaded,
            httpMetadata: item.httpMetadata,
            customMetadata: item.customMetadata,
            writeHttpMetadata: (h: Headers) => {
              if (item.httpMetadata?.contentType) {
                h.set('content-type', item.httpMetadata.contentType);
              }
            },
          };
        }
      }

      // Apply a range request like real R2
      let data = item.data;
      let servedRange: { offset: number; length: number } | undefined;
      const range = options?.range;
      if (range && !(range instanceof Headers)) {
        const offset =
          range.offset !== undefined
            ? range.offset
            : Math.max(0, item.data.length - (range.suffix ?? 0));
        const requestedLength =
          range.length !== undefined ? range.length : item.data.length - offset;
        const length = Math.max(0, Math.min(requestedLength, item.data.length - offset));
        data = item.data.slice(offset, offset + length);
        servedRange = { offset, length };
      }

      // ReadableStream for body
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(data);
          controller.close();
        },
      });

      return {
        key: item.key,
        size: item.data.length,
        range: servedRange,
        httpEtag: item.httpEtag,
        uploaded: item.uploaded,
        httpMetadata: item.httpMetadata,
        customMetadata: item.customMetadata,
        body: stream,
        bytes: async () => data,
        text: async () => new TextDecoder().decode(data),
        arrayBuffer: async () => data.slice().buffer,
        writeHttpMetadata: (h: Headers) => {
          if (item.httpMetadata?.contentType) {
            h.set('content-type', item.httpMetadata.contentType);
          }
        },
      };
    },

    async head(key: string) {
      const item = store.get(key);
      if (!item) return null;
      return {
        key: item.key,
        size: item.data.length,
        httpEtag: item.httpEtag,
        uploaded: item.uploaded,
        httpMetadata: item.httpMetadata,
        customMetadata: item.customMetadata,
        writeHttpMetadata: (h: Headers) => {
          if (item.httpMetadata?.contentType) {
            h.set('content-type', item.httpMetadata.contentType);
          }
        },
      };
    },

    async delete(keys: string | string[]) {
      const toDelete = Array.isArray(keys) ? keys : [keys];
      for (const k of toDelete) {
        store.delete(k);
      }
    },

    async list(options?: {
      limit?: number;
      cursor?: string;
      prefix?: string;
      delimiter?: string;
    }) {
      const limit = options?.limit ?? 20;
      let all = Array.from(store.values());

      if (options?.prefix) {
        all = all.filter((o) => o.key.startsWith(options.prefix!));
      }

      const startIndex = options?.cursor ? parseInt(options.cursor, 10) : 0;
      const sliced = all.slice(startIndex, startIndex + limit);
      const isTruncated = startIndex + limit < all.length;
      const nextCursor = isTruncated ? String(startIndex + limit) : undefined;

      return {
        objects: sliced.map((item) => ({
          key: item.key,
          size: item.data.length,
          httpEtag: item.httpEtag,
          uploaded: item.uploaded,
          httpMetadata: item.httpMetadata,
          customMetadata: item.customMetadata,
        })),
        truncated: isTruncated,
        cursor: nextCursor,
        delimitedPrefixes: [] as string[],
      };
    },

    async createMultipartUpload(key: string, options?: any) {
      const uploadId = `mock-upload-${Math.random().toString(36).slice(2)}`;
      multipartUploads.set(uploadId, { key, parts: new Map(), options });
      return bucket.resumeMultipartUpload(key, uploadId);
    },

    resumeMultipartUpload(key: string, uploadId: string) {
      const upload = multipartUploads.get(uploadId);
      if (!upload || upload.key !== key) {
        throw new Error(`Multipart upload not found: ${uploadId}`);
      }
      return {
        key,
        uploadId,
        async uploadPart(partNumber: number, value: any) {
          const bytes = await readValue(value);
          upload.parts.set(partNumber, bytes);
          return { partNumber, etag: `mock-part-${partNumber}` };
        },
        async complete(parts: { partNumber: number; etag: string }[]) {
          const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
          const buffers = ordered.map((part) => {
            const data = upload.parts.get(part.partNumber);
            if (!data) throw new Error(`Missing part ${part.partNumber}`);
            return data;
          });
          const total = buffers.reduce((acc, b) => acc + b.length, 0);
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const b of buffers) {
            merged.set(b, offset);
            offset += b.length;
          }
          multipartUploads.delete(uploadId);
          return bucket.put(key, merged, {
            httpMetadata: upload.options?.httpMetadata,
            customMetadata: upload.options?.customMetadata,
          });
        },
        async abort() {
          multipartUploads.delete(uploadId);
        },
      };
    },
  };

  return bucket;
}

export function createMockD1Database() {
  const webhooks = new Map<string, any>();
  const deliveries = new Map<string, any>();
  const objects = new Map<string, any>();
  const metadataState = new Map<string, any>();
  const sessions = new Map<string, any>();
  const apiKeys = new Map<string, any>();
  const attempts = new Map<string, any>();
  const uploadIntents = new Map<string, any>();

  function createStatement(sql: string, boundParams: any[] = []) {
    return {
      _sql: sql,
      bind(...params: any[]) {
        return createStatement(sql, params);
      },
      async all<T = any>() {
        const s = sql.trim().toUpperCase();
        if (s.includes('SELECT * FROM WEBHOOKS ORDER BY CREATED_AT DESC')) {
          const results = Array.from(webhooks.values()).sort(
            (a, b) => b.created_at.localeCompare(a.created_at)
          );
          return { results: results as T[], success: true };
        }
        if (s.includes('SELECT * FROM WEBHOOKS WHERE IS_ACTIVE = 1')) {
          const results = Array.from(webhooks.values()).filter((w) => w.is_active === 1);
          return { results: results as T[], success: true };
        }
        if (s.includes('FROM AUTH_ATTEMPTS WHERE ID = ?')) {
          const row = attempts.get(boundParams[0]);
          return { results: (row ? [row] : []) as T[], success: true };
        }
        if (s.includes('FROM API_KEYS ORDER BY CREATED_AT DESC')) {
          const results = Array.from(apiKeys.values()).sort((a, b) =>
            b.created_at.localeCompare(a.created_at)
          );
          return { results: results as T[], success: true };
        }
        if (s.includes('FROM WEBHOOK_DELIVERIES') && s.includes('GROUP BY WEBHOOK_ID')) {
          const map = new Map<string, any>();
          for (const d of deliveries.values()) {
            if (!map.has(d.webhook_id)) {
              map.set(d.webhook_id, {
                webhook_id: d.webhook_id,
                total_deliveries: 0,
                successful_deliveries: 0,
                failed_deliveries: 0,
                last_delivery_at: null,
              });
            }
            const st = map.get(d.webhook_id);
            st.total_deliveries++;
            if (d.success === 1) st.successful_deliveries++;
            else st.failed_deliveries++;
            if (!st.last_delivery_at || d.created_at > st.last_delivery_at) {
              st.last_delivery_at = d.created_at;
            }
          }
          return { results: Array.from(map.values()) as T[], success: true };
        }
        if (s.includes('FROM WEBHOOK_DELIVERIES') && s.includes('WHERE WEBHOOK_ID = ?')) {
          const whId = boundParams[0];
          const limit = boundParams[1] || 50;
          const matching = Array.from(deliveries.values())
            .filter((d) => d.webhook_id === whId)
            .sort((a, b) => b.created_at.localeCompare(a.created_at))
            .slice(0, limit);
          return { results: matching as T[], success: true };
        }
        return { results: [] as T[], success: true };
      },
      async first<T = any>() {
        const s = sql.trim().toUpperCase();
        if (s.includes('SELECT * FROM WEBHOOKS WHERE ID = ?')) {
          return (webhooks.get(boundParams[0]) || null) as T;
        }
        if (s.includes('SELECT ID FROM WEBHOOKS WHERE ID = ?')) {
          const wh = webhooks.get(boundParams[0]);
          return wh ? ({ id: wh.id } as T) : null;
        }
        if (s.includes('WHERE ID = ? AND WEBHOOK_ID = ?')) {
          const [dId, whId] = boundParams;
          const d = deliveries.get(dId);
          if (d && d.webhook_id === whId) return d as T;
          return null;
        }
        if (s.includes('FROM METADATA_STATE WHERE KEY = ?')) {
          return (metadataState.get(boundParams[0]) ?? null) as T;
        }
        if (s.includes('FROM SESSIONS WHERE ID = ?')) {
          return (sessions.get(boundParams[0]) ?? null) as T;
        }
        if (s.includes('SELECT * FROM API_KEYS WHERE ID = ?')) {
          return (apiKeys.get(boundParams[0]) ?? null) as T;
        }
        if (s.includes('SELECT ID, REVOKED_AT FROM API_KEYS WHERE ID = ?')) {
          const apiKey = apiKeys.get(boundParams[0]);
          return apiKey ? ({ id: apiKey.id, revoked_at: apiKey.revoked_at } as T) : null;
        }
        if (s.includes('FROM AUTH_ATTEMPTS WHERE ID = ?')) {
          return (attempts.get(boundParams[0]) ?? null) as T;
        }
        if (s.includes('FROM UPLOAD_INTENTS WHERE ID = ?')) {
          return (uploadIntents.get(boundParams[0]) ?? null) as T;
        }
        if (s.includes('FROM OBJECTS') && s.includes('COUNT(*)')) {
          const values = Array.from(objects.values());
          return {
            total_files: values.length,
            total_bytes: values.reduce((acc, o) => acc + Number(o.size || 0), 0),
            private_files: values.filter((o) => o.is_private === 1).length,
            public_files: values.filter((o) => o.is_private === 0).length,
          } as T;
        }
        if (s.includes('FROM OBJECTS') && s.includes('COUNT(DISTINCT FOLDER)')) {
          const folders = new Set(
            Array.from(objects.values())
              .map((o) => o.folder)
              .filter(Boolean)
          );
          return { folders_count: folders.size } as T;
        }
        return null;
      },
      async run() {
        const s = sql.trim().toUpperCase();
        if (s.startsWith('INSERT INTO WEBHOOKS')) {
          const [
            id,
            name,
            url,
            secret,
            events,
            filter_prefix,
            is_active,
            created_at,
            updated_at,
          ] = boundParams;
          webhooks.set(id, {
            id,
            name,
            url,
            secret,
            events,
            filter_prefix,
            is_active,
            created_at,
            updated_at,
          });
          return { success: true };
        }
        if (s.startsWith('UPDATE WEBHOOKS')) {
          const [
            name,
            url,
            secret,
            events,
            filter_prefix,
            is_active,
            updated_at,
            id,
          ] = boundParams;
          const existing = webhooks.get(id);
          if (existing) {
            webhooks.set(id, {
              ...existing,
              name,
              url,
              secret,
              events,
              filter_prefix,
              is_active,
              updated_at,
            });
          }
          return { success: true };
        }
        if (s.startsWith('DELETE FROM WEBHOOK_DELIVERIES WHERE WEBHOOK_ID = ?')) {
          const whId = boundParams[0];
          for (const [k, v] of Array.from(deliveries.entries())) {
            if (v.webhook_id === whId) deliveries.delete(k);
          }
          return { success: true };
        }
        if (s.startsWith('DELETE FROM WEBHOOKS WHERE ID = ?')) {
          webhooks.delete(boundParams[0]);
          return { success: true };
        }
        if (s.startsWith('INSERT INTO SESSIONS')) {
          const [id, token_hash, created_at, expires_at, user_agent, ip] = boundParams;
          sessions.set(id, { id, token_hash, created_at, expires_at, user_agent, ip, revoked_at: null });
          return { success: true };
        }
        if (s.startsWith('UPDATE SESSIONS SET REVOKED_AT')) {
          const [revoked_at, id] = boundParams;
          const existing = sessions.get(id);
          if (existing && !existing.revoked_at) sessions.set(id, { ...existing, revoked_at });
          return { success: true };
        }
        if (s.startsWith('INSERT INTO API_KEYS')) {
          const [id, name, prefix, key_hash, scopes, created_at] = boundParams;
          apiKeys.set(id, { id, name, prefix, key_hash, scopes, created_at, last_used_at: null, revoked_at: null });
          return { success: true };
        }
        if (s.startsWith('UPDATE API_KEYS SET REVOKED_AT')) {
          const [revoked_at, id] = boundParams;
          const existing = apiKeys.get(id);
          if (existing) apiKeys.set(id, { ...existing, revoked_at });
          return { success: true };
        }
        if (s.startsWith('INSERT INTO AUTH_ATTEMPTS')) {
          const [id, window_start] = boundParams;
          const existing = attempts.get(id);
          attempts.set(id, {
            id,
            count: existing ? Number(existing.count) + 1 : 1,
            window_start,
          });
          return { success: true };
        }
        if (s.startsWith('UPDATE API_KEYS SET LAST_USED_AT')) {
          const [last_used_at, id] = boundParams;
          const existing = apiKeys.get(id);
          if (existing) apiKeys.set(id, { ...existing, last_used_at });
          return { success: true };
        }
        if (s.startsWith('DELETE FROM AUTH_ATTEMPTS')) {
          const cutoff = boundParams[0];
          for (const [k, v] of Array.from(attempts.entries())) {
            if (v.window_start < cutoff) attempts.delete(k);
          }
          return { success: true };
        }
        if (s.startsWith('INSERT INTO UPLOAD_INTENTS')) {
          const [id, key, token_hash, max_size, mime_type, variants, created_at, expires_at] =
            boundParams;
          uploadIntents.set(id, {
            id,
            key,
            token_hash,
            max_size,
            mime_type,
            variants,
            created_at,
            expires_at,
            completed_at: null,
            confirmed_at: null,
          });
          return { success: true };
        }
        if (s.startsWith('UPDATE UPLOAD_INTENTS SET COMPLETED_AT')) {
          const [completed_at, id] = boundParams;
          const existing = uploadIntents.get(id);
          if (existing && !existing.completed_at) {
            uploadIntents.set(id, { ...existing, completed_at });
          }
          return { success: true };
        }
        if (s.startsWith('UPDATE UPLOAD_INTENTS SET CONFIRMED_AT')) {
          const [confirmed_at, id] = boundParams;
          const existing = uploadIntents.get(id);
          if (existing && !existing.confirmed_at) {
            uploadIntents.set(id, { ...existing, confirmed_at });
          }
          return { success: true };
        }
        if (s.startsWith('DELETE FROM UPLOAD_INTENTS')) {
          const cutoff = boundParams[0];
          for (const [k, v] of Array.from(uploadIntents.entries())) {
            if (v.expires_at < cutoff) uploadIntents.delete(k);
          }
          return { success: true };
        }
        if (s.startsWith('INSERT INTO METADATA_STATE')) {
          const [key, value, updated_at] = boundParams;
          metadataState.set(key, { key, value, updated_at });
          return { success: true };
        }
        if (s.startsWith('INSERT INTO OBJECTS')) {
          const [
            key,
            size,
            mime_type,
            etag,
            is_private,
            folder,
            variant_of,
            variant_name,
            original_name,
            uploaded_at,
            last_seen_at,
          ] = boundParams;
          objects.set(key, {
            key,
            size,
            mime_type,
            etag,
            is_private,
            folder,
            variant_of,
            variant_name,
            original_name,
            uploaded_at,
            last_seen_at: last_seen_at ?? null,
          });
          return { success: true };
        }
        if (s.startsWith('DELETE FROM OBJECTS')) {
          if (s.includes('LAST_SEEN_AT')) {
            const runId = boundParams[0];
            let changes = 0;
            for (const [k, o] of Array.from(objects.entries())) {
              if (o.last_seen_at !== null && o.last_seen_at !== undefined && o.last_seen_at !== runId) {
                objects.delete(k);
                changes++;
              }
            }
            return { success: true, meta: { changes } };
          }
          for (const k of boundParams) {
            objects.delete(k);
          }
          return { success: true };
        }
        if (s.startsWith('INSERT INTO WEBHOOK_DELIVERIES')) {
          const [
            id,
            webhook_id,
            event_id,
            event_type,
            payload,
            status_code,
            response_body,
            duration_ms,
            success,
            error_message,
            attempt,
            created_at,
          ] = boundParams;
          deliveries.set(id, {
            id,
            webhook_id,
            event_id,
            event_type,
            payload,
            status_code,
            response_body,
            duration_ms,
            success,
            error_message,
            attempt,
            created_at,
          });
          return { success: true };
        }
        return { success: true };
      },
    };
  }

  return {
    _webhooks: webhooks,
    _deliveries: deliveries,
    _objects: objects,
    _metadataState: metadataState,
    _sessions: sessions,
    _apiKeys: apiKeys,
    _attempts: attempts,
    _uploadIntents: uploadIntents,
    prepare(sql: string) {
      return createStatement(sql);
    },
    async batch(statements: any[]) {
      const results = [];
      for (const stmt of statements) {
        const s = String(stmt._sql || '').trim().toUpperCase();
        results.push(s.startsWith('SELECT') ? await stmt.all() : await stmt.run());
      }
      return results;
    },
  };
}

export function createMockExecutionContext() {
  const promises: Promise<any>[] = [];
  return {
    waitUntil(promise: Promise<any>) {
      promises.push(promise);
    },
    async drain() {
      await Promise.allSettled(promises);
    },
  };
}

export function createMockEnv(overrides?: Partial<Bindings>): Bindings {
  return {
    BUCKET: createMockR2Bucket() as any,
    DB: createMockD1Database() as any,
    API_KEY: 'test-api-key-12345',
    PUBLIC_URL: 'http://localhost:8787/f',
    ALLOWED_MIME_TYPES: 'image/*,application/pdf',
    MAX_FILE_SIZE_MB: '25',
    ENABLE_WORKER_FALLBACK_STREAM: 'true',
    ALLOWED_ORIGINS: 'http://localhost:3000,http://localhost:5173',
    ...overrides,
  };
}
