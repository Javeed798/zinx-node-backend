import type { RedisClient } from '../cache/redis-client.js';
import type { Logger } from '../common/logger.js';
import type { AppConfig } from '../config/app-config.js';
import { peopleNotificationBus } from '../services/people/people-notifier.js';
import { CacheMesh } from './cache/cache-mesh.js';
import { createCacheStore } from './cache/cache-store.factory.js';
import { MemoryCache } from './cache/memory-cache.js';
import { CommandBus } from './command/command-bus.js';
import { LocalBusFactory, NoopBusFactory } from './messaging/message-bus.factory.js';
import type { MessageBus } from './messaging/message-bus.js';
import { OutboxRelay } from './messaging/outbox.js';
import { EventHub } from './observer/event-hub.js';
import { PgUnitOfWork } from './sql/unit-of-work.js';
import { PlatformFacade } from './facade.js';

export abstract class InfrastructureFactory {
  abstract create(): PlatformFacade;
}

export class DevelopmentInfrastructureFactory extends InfrastructureFactory {
  private readonly memory = new MemoryCache();

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly redis: RedisClient,
  ) {
    super();
  }

  create(): PlatformFacade {
    const unitOfWork = new PgUnitOfWork(this.config.databaseUrl, this.logger);
    const cache = new CacheMesh(
      this.memory,
      createCacheStore('redis', this.redis),
    );
    const bus = new LocalBusFactory(
      this.logger,
      () => this.memory.clear(),
      (payload) => {
        peopleNotificationBus.emit(payload.userId, payload.workspaceId);
      },
      (event) => {
        this.logger.info({ domainEvent: event }, 'domain event received');
      },
    ).create();
    return this.assemble(unitOfWork, cache, bus);
  }

  private assemble(
    unitOfWork: PgUnitOfWork,
    cache: CacheMesh,
    bus: MessageBus,
  ): PlatformFacade {
    const events = new EventHub();
    return new PlatformFacade(
      unitOfWork,
      cache,
      bus,
      events,
      new CommandBus(unitOfWork, events),
      new OutboxRelay(unitOfWork, bus, this.logger),
    );
  }
}

export class TestInfrastructureFactory extends InfrastructureFactory {
  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    super();
  }

  create(): PlatformFacade {
    const unitOfWork = new PgUnitOfWork(this.config.databaseUrl, this.logger);
    const events = new EventHub();
    const bus = new NoopBusFactory().create();
    return new PlatformFacade(
      unitOfWork,
      new CacheMesh(new MemoryCache(), new MemoryCache()),
      bus,
      events,
      new CommandBus(unitOfWork, events),
      new OutboxRelay(unitOfWork, bus, this.logger),
    );
  }
}
