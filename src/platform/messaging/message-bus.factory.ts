import type { Logger } from '../../common/logger.js';
import { LocalMessageBus, type DomainEventPayload, type NotificationPayload } from './local-message-bus.js';
import { NoopMessageBus, type MessageBus } from './message-bus.js';

export abstract class MessageBusFactory {
  create(): MessageBus {
    return this.make();
  }

  protected abstract make(): MessageBus;
}

export class LocalBusFactory extends MessageBusFactory {
  constructor(
    private readonly logger: Logger,
    private readonly onCacheInvalidate: () => void,
    private readonly onNotification: (payload: NotificationPayload) => void,
    private readonly onDomainEvent: (payload: DomainEventPayload) => void,
  ) {
    super();
  }

  protected make(): MessageBus {
    return new LocalMessageBus(
      this.logger,
      this.onCacheInvalidate,
      this.onNotification,
      this.onDomainEvent,
    );
  }
}

export class NoopBusFactory extends MessageBusFactory {
  protected make(): MessageBus {
    return new NoopMessageBus();
  }
}
