import type { Bindings } from '../env';
import { R2Storage } from './r2';
import type { Storage } from './types';

export type { Storage, StoredObjectMeta, StoredObjectBody, StoragePutOptions } from './types';

/**
 * Resolves the storage adapter for the current bindings.
 * Today there is a single R2 adapter; S3-compatible adapters can be added here
 * (e.g. when R2 S3 credentials are configured) without changing the routes.
 */
export function getStorage(env: Bindings): Storage {
  return new R2Storage(env.BUCKET);
}
