import { Redis } from 'ioredis';

import type { Logger } from '../../common/logger.js';
import { GCRA_LUA, gcra, type RateDecision, type RatePolicy } from './gcra.js';

export interface RateLimiter {
  consume(key: string, policy: RatePolicy, cost?: number): Promise<RateDecision>;
}

export type RateLimitStats = {
  backend: 'redis' | 'memory';
  /** True while Redis is unreachable and limits are enforced per instance. */
  degraded: boolean;
  /** Requests refused on this instance in the current hour, per policy. */
  limited: Record<string, number>;
};

/** Per-process GCRA. Used in tests, single-node setups, and as the Redis fallback. */
export class MemoryRateLimiter implements RateLimiter {
  private readonly tats = new Map<string, { tat: number; expiresAt: number }>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 50_000,
  ) {}

  async consume(key: string, policy: RatePolicy, cost = 1): Promise<RateDecision> {
    const now = this.now();
    const id = `${policy.name}:${key}`;
    const entry = this.tats.get(id);
    const { decision, tat } = gcra(entry && entry.expiresAt > now ? entry.tat : null, now, policy, cost);
    if (decision.allowed) {
      this.tats.delete(id);
      this.tats.set(id, { tat, expiresAt: tat });
      if (this.tats.size > this.maxKeys) this.evict(now);
    }
    return decision;
  }

  /** Drops expired keys, then the oldest inserted, so a key flood cannot exhaust memory. */
  private evict(now: number) {
    for (const [id, entry] of this.tats) if (entry.expiresAt <= now) this.tats.delete(id);
    for (const id of this.tats.keys()) {
      if (this.tats.size <= this.maxKeys * 0.9) break;
      this.tats.delete(id);
    }
  }
}

/**
 * Cluster-wide GCRA in Redis (one atomic script per decision). If Redis is unreachable it falls
 * back to per-instance limits instead of failing open entirely or blocking traffic.
 */
export class RedisRateLimiter implements RateLimiter {
  private readonly redis: Redis;
  private degradedSince: number | null = null;
  private connecting: Promise<void> | null = null;

  constructor(
    redisUrl: string,
    private readonly fallback: RateLimiter,
    private readonly logger: Logger,
    private readonly prefix = 'zinx:rl:',
  ) {
    this.redis = new Redis(redisUrl, { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 250 });
    this.redis.on('error', () => undefined);
  }

  get degraded(): boolean {
    return this.degradedSince !== null;
  }

  async consume(key: string, policy: RatePolicy, cost = 1): Promise<RateDecision> {
    try {
      await this.ready();
      const [allowed, remaining, retryAfterMs, resetMs] = (await this.redis.eval(
        GCRA_LUA,
        1,
        `${this.prefix}${policy.name}:${key}`,
        String(policy.windowMs / policy.limit),
        String(policy.windowMs),
        String(cost),
      )) as [number, number, number, number];
      if (this.degradedSince !== null) {
        this.logger.info({ downForMs: Date.now() - this.degradedSince }, 'rate limiter: redis recovered');
        this.degradedSince = null;
      }
      return { allowed: allowed === 1, remaining, retryAfterMs, resetMs };
    } catch (error) {
      if (this.degradedSince === null) {
        this.degradedSince = Date.now();
        this.logger.warn({ error: String(error) }, 'rate limiter: redis unavailable, enforcing per-instance limits');
      }
      return this.fallback.consume(key, policy, cost);
    }
  }

  /** One shared connect for concurrent callers; with the offline queue off, commands sent mid-connect fail. */
  private async ready(): Promise<void> {
    if (this.redis.status === 'ready') return;
    if (this.redis.status === 'wait' || this.redis.status === 'end' || this.connecting) {
      this.connecting ??= this.redis.connect().finally(() => {
        this.connecting = null;
      });
      await this.connecting;
    }
  }

  async close(): Promise<void> {
    this.redis.disconnect();
  }
}

/** Decorator that counts refusals per policy for System health (hourly buckets, this instance). */
export class ObservedRateLimiter implements RateLimiter {
  private hour = 0;
  private limited: Record<string, number> = {};

  constructor(
    private readonly inner: RateLimiter,
    private readonly backend: RateLimitStats['backend'],
    private readonly now: () => number = Date.now,
    private readonly onLimited?: (policy: string) => void,
  ) {}

  async consume(key: string, policy: RatePolicy, cost = 1): Promise<RateDecision> {
    const decision = await this.inner.consume(key, policy, cost);
    if (!decision.allowed) {
      this.roll();
      this.limited[policy.name] = (this.limited[policy.name] ?? 0) + 1;
      this.onLimited?.(policy.name);
    }
    return decision;
  }

  stats(): RateLimitStats {
    this.roll();
    const degraded = this.inner instanceof RedisRateLimiter ? this.inner.degraded : false;
    return { backend: this.backend, degraded, limited: { ...this.limited } };
  }

  async close(): Promise<void> {
    if (this.inner instanceof RedisRateLimiter) await this.inner.close();
  }

  private roll() {
    const hour = Math.floor(this.now() / 3_600_000);
    if (hour !== this.hour) {
      this.hour = hour;
      this.limited = {};
    }
  }
}
