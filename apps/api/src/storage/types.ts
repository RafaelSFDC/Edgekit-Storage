/**
 * Storage abstraction: routes depend on this interface, not on the R2 binding.
 * An S3-compatible adapter (presigned URLs, other providers) can be added
 * without touching the HTTP layer.
 */

export interface StoredObjectMeta {
  key: string;
  size: number;
  etag: string;
  uploaded: Date;
  contentType?: string;
  customMetadata?: Record<string, string>;
  writeHttpMetadata(headers: Headers): void;
}

export interface StoredObjectBody extends StoredObjectMeta {
  body: ReadableStream;
  range?: { offset: number; length: number };
}

export interface StoragePutOptions {
  contentType?: string;
  customMetadata?: Record<string, string>;
  /** Write only when no object exists at the key (returns null otherwise). */
  onlyIfAbsent?: boolean;
}

export interface StorageListOptions {
  limit?: number;
  cursor?: string;
  prefix?: string;
  delimiter?: string;
  includeMetadata?: boolean;
}

export interface StorageListResult {
  objects: StoredObjectMeta[];
  truncated: boolean;
  cursor?: string;
  delimitedPrefixes: string[];
}

export type PutValue = ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob;

export interface MultipartUploadHandle {
  uploadId: string;
  key: string;
}

export interface UploadedPart {
  partNumber: number;
  etag: string;
}

export interface Storage {
  head(key: string): Promise<StoredObjectMeta | null>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<StoredObjectBody | null>;
  put(key: string, value: PutValue, options?: StoragePutOptions): Promise<StoredObjectMeta | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: StorageListOptions): Promise<StorageListResult>;

  createMultipartUpload?(key: string, options?: StoragePutOptions): Promise<MultipartUploadHandle>;
  uploadPart?(
    key: string,
    uploadId: string,
    partNumber: number,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob
  ): Promise<UploadedPart>;
  completeMultipartUpload?(
    key: string,
    uploadId: string,
    parts: UploadedPart[],
    options?: StoragePutOptions
  ): Promise<StoredObjectMeta>;
  abortMultipartUpload?(key: string, uploadId: string): Promise<void>;
}
