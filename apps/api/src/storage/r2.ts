import type {
  MultipartUploadHandle,
  PutValue,
  Storage,
  StorageListOptions,
  StorageListResult,
  StoragePutOptions,
  StoredObjectBody,
  StoredObjectMeta,
  UploadedPart,
} from './types';

function toMeta(object: R2Object): StoredObjectMeta {
  return {
    key: object.key,
    size: object.size,
    etag: object.httpEtag,
    uploaded: object.uploaded,
    contentType: object.httpMetadata?.contentType,
    customMetadata: object.customMetadata,
    writeHttpMetadata: (headers) => object.writeHttpMetadata(headers),
  };
}

function toPutOptions(options?: StoragePutOptions): R2PutOptions | undefined {
  if (!options) return undefined;
  return {
    ...(options.onlyIfAbsent ? { onlyIf: { etagDoesNotMatch: '*' } } : {}),
    ...(options.contentType ? { httpMetadata: { contentType: options.contentType } } : {}),
    ...(options.customMetadata ? { customMetadata: options.customMetadata } : {}),
  };
}

/** Cloudflare R2 binding adapter. */
export class R2Storage implements Storage {
  constructor(private readonly bucket: R2Bucket) {}

  async head(key: string): Promise<StoredObjectMeta | null> {
    const object = await this.bucket.head(key);
    return object ? toMeta(object) : null;
  }

  async get(
    key: string,
    options?: { range?: { offset: number; length: number } }
  ): Promise<StoredObjectBody | null> {
    const object = await this.bucket.get(
      key,
      options?.range ? { range: options.range } : undefined
    );
    if (!object) return null;
    return {
      ...toMeta(object),
      body: object.body,
      // The Storage interface only issues explicit offset/length ranges.
      range: options?.range
        ? { offset: options.range.offset, length: options.range.length }
        : undefined,
    };
  }

  async put(key: string, value: PutValue, options?: StoragePutOptions): Promise<StoredObjectMeta | null> {
    const object = await this.bucket.put(key, value as any, toPutOptions(options));
    return object ? toMeta(object) : null;
  }

  async delete(keys: string | string[]): Promise<void> {
    await this.bucket.delete(keys);
  }

  async list(options?: StorageListOptions): Promise<StorageListResult> {
    const listed = await this.bucket.list({
      limit: options?.limit,
      cursor: options?.cursor,
      prefix: options?.prefix,
      delimiter: options?.delimiter,
      include: options?.includeMetadata ? ['httpMetadata', 'customMetadata'] : undefined,
    });
    return {
      objects: listed.objects.map(toMeta),
      truncated: listed.truncated,
      cursor: listed.truncated ? listed.cursor : undefined,
      delimitedPrefixes: listed.delimitedPrefixes,
    };
  }

  async createMultipartUpload(
    key: string,
    options?: StoragePutOptions
  ): Promise<MultipartUploadHandle> {
    const upload = await this.bucket.createMultipartUpload(key, toPutOptions(options));
    return { uploadId: upload.uploadId, key: upload.key };
  }

  async uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob
  ): Promise<UploadedPart> {
    const upload = this.bucket.resumeMultipartUpload(key, uploadId);
    const part = await upload.uploadPart(partNumber, value as any);
    return { partNumber: part.partNumber, etag: part.etag };
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: UploadedPart[],
    options?: StoragePutOptions
  ): Promise<StoredObjectMeta> {
    void options;
    const upload = this.bucket.resumeMultipartUpload(key, uploadId);
    const object = await upload.complete(parts as R2UploadedPart[]);
    return toMeta(object);
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    const upload = this.bucket.resumeMultipartUpload(key, uploadId);
    await upload.abort();
  }
}
