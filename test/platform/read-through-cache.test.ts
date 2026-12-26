import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CacheStore } from '../../src/platform/cache/cache-store.js';
import { LruMemoryCache } from '../../src/platform/cache/lru-memory-cache.js';
import { ReadThroughCache } from '../../src/platform/cache/read-through.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('LruMemoryCache', () => {
  it('evicts the least recently used entry once full', async () => {
    const c = new LruMemoryCache(2);
    await c.set('a', '1', 60);
    await c.set('b', '2', 60);
    expect(await c.get('a')).toBe('1');
    await c.set('c', '3', 60);
    expect(await c.get('b')).toBeNull();
    expect(await c.get('a')).toBe('1');
    expect(await c.get('c')).toBe('3');
    expect(c.size).toBe(2);
  });

  it('expires entries by TTL and frees their slot', async () => {
    vi.useFakeTimers();
    const c = new LruMemoryCache(5);
    await c.set('a', '1', 1);
    vi.advanceTimersByTime(1_001);
    expect(await c.get('a')).toBeNull();
    expect(c.size).toBe(0);
  });
});

describe('ReadThroughCache', () => {
  it('loads once for concurrent misses and serves hits from the store', async () => {
    const cache = new ReadThroughCache(new LruMemoryCache(10), 60, 't');
    let calls = 0;
    const load = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { n: calls, at: new Date(0) };
    };
    const results = await Promise.all([cache.get('k', load), cache.get('k', load), cache.get('k', load)]);
    expect(calls).toBe(1);
    expect(results.every((r) => r.n === 1)).toBe(true);
    // Hits and misses share the JSON shape (dates become strings either way).
    expect(results[0]!.at).toBe('1970-01-01T00:00:00.000Z');
    expect(await cache.get('k', load)).toEqual(results[0]);
    expect(calls).toBe(1);
  });

  it('does not cache failures and lets the next caller retry', async () => {
    const cache = new ReadThroughCache(new LruMemoryCache(10), 60, 't');
    await expect(cache.get('k', async () => { throw new Error('db down'); })).rejects.toThrow('db down');
    expect(await cache.get('k', async () => 42)).toBe(42);
  });

  it('falls back to loading when the store itself fails', async () => {
    const broken: CacheStore = {
      get: async () => { throw new Error('redis down'); },
      set: async () => { throw new Error('redis down'); },
      del: async () => undefined,
    };
    const cache = new ReadThroughCache(broken, 60, 't');
    expect(await cache.get('k', async () => 'fresh')).toBe('fresh');
  });

  it('namespaces keys and supports invalidation', async () => {
    const store = new LruMemoryCache(10);
    const cache = new ReadThroughCache(store, 60, 'ns');
    await cache.get('k', async () => 1);
    expect(await store.get('ns:k')).toBe('1');
    await cache.invalidate('k');
    expect(await cache.get('k', async () => 2)).toBe(2);
  });
});
