import type { CacheStore } from './cache-store.js';

/**
 * Process-local cache with a hard entry cap. `Map` keeps insertion order, so re-inserting on
 * read makes the first key the least recently used one; eviction is O(1).
 */
export class LruMemoryCache implements CacheStore {
  private readonly entries = new Map<string, { value: string; exp: number }>();

  constructor(private readonly maxEntries = 1_000) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error('LruMemoryCache: maxEntries must be a positive integer');
  }

  get size(): number {
    return this.entries.size;
  }

  async get(key: string): Promise<string | null> {
    const row = this.entries.get(key);
    if (row === undefined) return null;
    this.entries.delete(key);
    if (row.exp <= Date.now()) return null;
    this.entries.set(key, row);
    return row.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.delete(key);
    this.entries.set(key, { value, exp: Date.now() + ttlSeconds * 1000 });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  async del(key: string): Promise<void> {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}
