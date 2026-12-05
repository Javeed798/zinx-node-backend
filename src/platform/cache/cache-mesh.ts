import type { CacheStore } from './cache-store.js';
import type { MemoryCache } from './memory-cache.js';

type Envelope = { v: string; exp: number };

/**
 * Composite: L1 memory in front of L2 Redis.
 * A hit in a deeper layer is copied back up so the next read stays local.
 */
export class CacheMesh implements CacheStore {
  constructor(
    private readonly memory: MemoryCache,
    private readonly redis: CacheStore,
  ) {}

  async get(key: string): Promise<string | null> {
    const local = unwrap(await this.memory.get(key));
    if (local !== null) {
      return local;
    }

    const shared = await this.redis.get(key);
    const value = unwrap(shared);
    if (value === null || shared === null) {
      return null;
    }

    const ttl = remainingTtl(shared);
    if (ttl > 0) {
      await this.memory.set(key, shared, ttl);
    }

    return value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    const raw = JSON.stringify({
      v: value,
      exp: Date.now() + ttlSeconds * 1000,
    } satisfies Envelope);
    await this.redis.set(key, raw, ttlSeconds);
    await this.memory.set(key, raw, ttlSeconds);
  }

  async del(key: string): Promise<void> {
    await this.redis.del(key);
    await this.memory.del(key);
  }

  clearLocal(): void {
    this.memory.clear();
  }
}

function unwrap(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Envelope;
    if (typeof parsed.v !== 'string' || typeof parsed.exp !== 'number') {
      return null;
    }
    if (parsed.exp <= Date.now()) {
      return null;
    }
    return parsed.v;
  } catch {
    return null;
  }
}

function remainingTtl(raw: string): number {
  try {
    const parsed = JSON.parse(raw) as Envelope;
    return Math.max(1, Math.ceil((parsed.exp - Date.now()) / 1000));
  } catch {
    return 0;
  }
}
