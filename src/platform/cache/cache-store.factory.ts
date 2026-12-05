import type { RedisClient } from '../../cache/redis-client.js';
import type { CacheStore } from './cache-store.js';
import { MemoryCache } from './memory-cache.js';
import { RedisCacheAdapter } from './redis-cache-adapter.js';

export type CacheKind = 'memory' | 'redis';

/** Simple factory: one function, a kind, a store. */
export function createCacheStore(kind: CacheKind, redis: RedisClient): CacheStore {
  if (kind === 'memory') {
    return new MemoryCache();
  }

  return new RedisCacheAdapter(redis);
}
