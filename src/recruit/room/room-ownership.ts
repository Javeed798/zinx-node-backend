import { Redis } from 'ioredis';

import type { Logger } from '../../common/logger.js';

/**
 * Single-owner guarantee for live interview rooms.
 *
 * Room state (peers, waiting room, CRDT document) lives in the memory of one API instance.
 * Without sticky routing, two participants could land on different instances and silently
 * see two empty rooms. The owner holds a short Redis lease that it refreshes while the room
 * has peers; other instances refuse the connection with a retryable error, so a sticky load
 * balancer (keyed on the interview id) or a client retry converges on the owner. If the owner
 * dies its lease lapses within `ttlMs` and the next joiner takes over (the code pad is
 * restored from its last persisted snapshot).
 */
export interface RoomOwnership {
  claim(roomId: string): Promise<boolean>;
  refresh(roomIds: readonly string[]): Promise<void>;
  release(roomId: string): Promise<void>;
  close(): Promise<void>;
}

/** Single-process deployments: this instance owns every room. */
export class LocalRoomOwnership implements RoomOwnership {
  async claim(): Promise<boolean> {
    return true;
  }
  async refresh(): Promise<void> {}
  async release(): Promise<void> {}
  async close(): Promise<void> {}
}

const CLAIM = `
local current = redis.call('GET', KEYS[1])
if not current or current == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
end
return 0`;

const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

export class RedisRoomOwnership implements RoomOwnership {
  private readonly redis: Redis;
  private warned = false;

  constructor(
    redisUrl: string,
    private readonly owner: string,
    private readonly logger: Logger,
    private readonly ttlMs = 30_000,
  ) {
    this.redis = new Redis(redisUrl, { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
    this.redis.on('error', () => undefined);
  }

  private key(roomId: string) {
    return `zinx:interview-room:owner:${roomId}`;
  }

  /** Fails open: if Redis is unreachable the room still works on this instance. */
  async claim(roomId: string): Promise<boolean> {
    try {
      await this.ensure();
      const ok = (await this.redis.eval(CLAIM, 1, this.key(roomId), this.owner, String(this.ttlMs))) as number;
      this.warned = false;
      return ok === 1;
    } catch (error) {
      this.warnOnce(error);
      return true;
    }
  }

  async refresh(roomIds: readonly string[]): Promise<void> {
    if (!roomIds.length) return;
    try {
      await this.ensure();
      await Promise.all(roomIds.map((id) => this.redis.eval(CLAIM, 1, this.key(id), this.owner, String(this.ttlMs))));
    } catch (error) {
      this.warnOnce(error);
    }
  }

  async release(roomId: string): Promise<void> {
    try {
      await this.ensure();
      await this.redis.eval(RELEASE, 1, this.key(roomId), this.owner);
    } catch {
      /* lease expires on its own */
    }
  }

  async close(): Promise<void> {
    this.redis.disconnect();
  }

  private connecting: Promise<void> | null = null;

  /** One shared connect for concurrent callers; with the offline queue off, commands sent mid-connect fail. */
  private async ensure() {
    if (this.redis.status === 'ready') return;
    if (this.redis.status === 'wait' || this.redis.status === 'end' || this.connecting) {
      this.connecting ??= this.redis.connect().finally(() => {
        this.connecting = null;
      });
      await this.connecting;
    }
  }

  private warnOnce(error: unknown) {
    if (this.warned) return;
    this.warned = true;
    this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'interview room ownership unavailable — running rooms locally');
  }
}
