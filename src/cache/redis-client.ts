import { Redis } from 'ioredis';

import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import type { HealthProbe } from '../ports/health-probe.port.js';

export class RedisClient implements HealthProbe {
  readonly name = 'redis' as const;
  private readonly client: Redis;

  constructor(
    config: AppConfig,
    private readonly logger: Logger,
  ) {
    this.client = new Redis(config.redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });

    this.client.on('error', (error: Error) => {
      this.logger.error({ err: error.message }, 'redis error');
    });
  }

  async tryConnect(): Promise<void> {
    try {
      await this.client.connect();
      this.logger.info({}, 'redis connected');
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'redis unavailable — cache will be down until it is',
      );
    }
  }

  async ping(): Promise<boolean> {
    try {
      const result = await this.client.ping();
      return result === 'PONG';
    } catch {
      return false;
    }
  }

  async get(key: string): Promise<string | null> {
    try {
      return await this.client.get(key);
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), key },
        'redis get failed',
      );
      return null;
    }
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    try {
      await this.client.set(key, value, 'EX', ttlSeconds);
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), key },
        'redis set failed',
      );
    }
  }

  async del(key: string): Promise<void> {
    try {
      await this.client.del(key);
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), key },
        'redis del failed',
      );
    }
  }

  /** Atomically reads and deletes a key, so single-use values cannot be redeemed twice. Null when absent or Redis is down. */
  async take(key: string): Promise<string | null> {
    try {
      return await this.client.getdel(key);
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), key },
        'redis getdel failed',
      );
      return null;
    }
  }

  /** Increment a counter and set TTL on first increment. Returns the new value, or 0 if Redis is down. */
  async incr(key: string, ttlSeconds: number): Promise<number> {
    try {
      const value = await this.client.incr(key);
      if (value === 1) {
        await this.client.expire(key, ttlSeconds);
      }
      return value;
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), key },
        'redis incr failed',
      );
      return 0;
    }
  }

  async close(): Promise<void> {
    if (this.client.status === 'end' || this.client.status === 'wait') {
      return;
    }

    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }
}
