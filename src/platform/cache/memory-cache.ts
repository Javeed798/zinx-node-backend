import type { CacheStore } from './cache-store.js';

export class MemoryCache implements CacheStore {
  private readonly entries = new Map<string, { value: string; exp: number }>();

  async get(key: string): Promise<string | null> {
    const row = this.entries.get(key);
    if (row === undefined) {
      return null;
    }

    if (row.exp <= Date.now()) {
      this.entries.delete(key);
      return null;
    }

    return row.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.set(key, {
      value,
      exp: Date.now() + ttlSeconds * 1000,
    });
  }

  async del(key: string): Promise<void> {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}
