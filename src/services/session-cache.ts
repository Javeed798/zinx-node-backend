import type { RedisClient } from '../cache/redis-client.js';
import type { AppConfig } from '../config/app-config.js';

export class SessionCache {
  constructor(
    private readonly redis: RedisClient,
    private readonly config: AppConfig,
  ) {}

  key(sessionId: string): string {
    return `znx:sess:${sessionId}`;
  }

  async getUserId(sessionId: string): Promise<string | null> {
    return this.redis.get(this.key(sessionId));
  }

  async put(sessionId: string, userId: string): Promise<void> {
    await this.redis.set(
      this.key(sessionId),
      userId,
      this.config.authRefreshTtlSeconds,
    );
  }

  async drop(sessionId: string): Promise<void> {
    await this.redis.del(this.key(sessionId));
  }
}
