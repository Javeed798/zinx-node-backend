import type { RedisClient } from '../../cache/redis-client.js';
import type { CacheStore } from './cache-store.js';

/** Adapter: CacheStore over the existing Redis client. */
export class RedisCacheAdapter implements CacheStore {
  constructor(private readonly redis: RedisClient) {}

  get(key: string): Promise<string | null> {
    return this.redis.get(key);
  }

  set(key: string, value: string, ttlSeconds: number): Promise<void> {
    return this.redis.set(key, value, ttlSeconds);
  }

  del(key: string): Promise<void> {
    return this.redis.del(key);
  }
}
