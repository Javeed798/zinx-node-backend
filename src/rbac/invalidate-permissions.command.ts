import type { RedisClient } from '../cache/redis-client.js';
import type { Command, CommandHandler } from '../platform/command/command.js';
import { OutboxMessageBuilder, Topics } from '../platform/messaging/message.js';
import type { OutboxRelay } from '../platform/messaging/outbox.js';

const VERSION_TTL_SECONDS = 86_400;
const VERSION_KEY = 'znx:perms:ver';

export class InvalidatePermissionsCommand implements Command {
  readonly name = 'permissions.invalidate';
}

export class InvalidatePermissionsHandler
  implements CommandHandler<InvalidatePermissionsCommand>
{
  readonly name = 'permissions.invalidate';

  constructor(
    private readonly redis: RedisClient,
    private readonly outbox: OutboxRelay,
  ) {}

  async execute(
    _command: InvalidatePermissionsCommand,
    ctx: Parameters<CommandHandler['execute']>[1],
  ): Promise<void> {
    await this.redis.set(VERSION_KEY, `${Date.now()}`, VERSION_TTL_SECONDS);

    if (ctx.sql === null) {
      throw new Error('Permission invalidation requires a database transaction');
    }

    const at = new Date().toISOString();
    await this.outbox.enqueue(
      ctx.sql,
      new OutboxMessageBuilder()
        .topic(Topics.cacheInvalidate)
        .key('permissions')
        .payload({ type: 'permissions.invalidated', at })
        .build(),
    );
    ctx.raise({
      type: 'permissions.invalidated',
      payload: { at },
      occurredAt: at,
    });
  }
}
