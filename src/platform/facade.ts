import type { CacheMesh } from './cache/cache-mesh.js';
import type { CommandBus } from './command/command-bus.js';
import type { MessageBus } from './messaging/message-bus.js';
import type { OutboxRelay } from './messaging/outbox.js';
import type { EventHub } from './observer/event-hub.js';
import { PgPoolSingleton } from './sql/pg-pool.js';
import type { UnitOfWork } from './sql/unit-of-work.js';

/** Facade: services talk to one platform object (SQL, cache, in-process outbox bus). */
export interface Platform {
  readonly sql: UnitOfWork;
  readonly cache: CacheMesh;
  readonly bus: MessageBus;
  readonly events: EventHub;
  readonly commands: CommandBus;
  readonly outbox: OutboxRelay;
  connect(): Promise<void>;
  close(): Promise<void>;
}

export class PlatformFacade implements Platform {
  constructor(
    readonly sql: UnitOfWork,
    readonly cache: CacheMesh,
    readonly bus: MessageBus,
    readonly events: EventHub,
    readonly commands: CommandBus,
    readonly outbox: OutboxRelay,
  ) {}

  connect(): Promise<void> {
    return this.bus.connect();
  }

  async close(): Promise<void> {
    await this.bus.close();
    await PgPoolSingleton.close();
  }
}
