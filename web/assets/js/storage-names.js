// Admin-only lookup of storage backends by id (files carry the backend id; admins see its name).
import { get } from './api.js';

let cache = null;

/** Promise<Map<id, BackendInfo>> from GET /api/admin/storage/backends (cached until invalidated). */
export function storageBackends() {
  if (!cache) {
    cache = get('/api/admin/storage/backends')
      .then((res) => new Map(res.items.map((b) => [b.id, b])))
      .catch((err) => {
        cache = null;
        throw err;
      });
  }
  return cache;
}

/** Drop the cache after backends were added, renamed or removed. */
export function invalidateStorageBackends() {
  cache = null;
}
