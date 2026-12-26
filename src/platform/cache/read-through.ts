import type { CacheStore } from './cache-store.js';

/**
 * Read-through cache with single-flight loading: concurrent misses for one key share a single
 * load instead of stampeding the database. Values are JSON round-tripped, so callers get the same
 * shape on a hit as on a miss. A store failure degrades to loading directly.
 */
export class ReadThroughCache {
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly store: CacheStore,
    private readonly ttlSeconds: number,
    private readonly namespace: string,
  ) {}

  async get<T>(key: string, load: () => Promise<T>): Promise<T> {
    const full = `${this.namespace}:${key}`;
    const cached = await this.store.get(full).catch(() => null);
    if (cached !== null) return JSON.parse(cached) as T;

    const pending = this.inflight.get(full);
    if (pending) return pending as Promise<T>;

    const run = (async () => {
      try {
        const value = await load();
        const text = JSON.stringify(value);
        await this.store.set(full, text, this.ttlSeconds).catch(() => undefined);
        return JSON.parse(text) as T;
      } finally {
        this.inflight.delete(full);
      }
    })();
    this.inflight.set(full, run);
    return run;
  }

  async invalidate(key: string): Promise<void> {
    await this.store.del(`${this.namespace}:${key}`).catch(() => undefined);
  }
}
