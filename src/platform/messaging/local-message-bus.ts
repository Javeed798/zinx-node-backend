import type { Logger } from '../../common/logger.js';
import { Topics, type OutboxMessage } from './message.js';
import type { MessageBus } from './message-bus.js';

export type NotificationPayload = {
  readonly userId: string;
  readonly workspaceId: string;
};

export type DomainEventPayload = {
  readonly type: string;
  readonly at: string;
  readonly [key: string]: unknown;
};

/** In-process message bus: outbox publishes dispatch handlers immediately (no external broker). */
export class LocalMessageBus implements MessageBus {
  constructor(
    private readonly logger: Logger,
    private readonly onCacheInvalidate: () => void,
    private readonly onNotification: (payload: NotificationPayload) => void,
    private readonly onDomainEvent: (payload: DomainEventPayload) => void,
  ) {}

  async connect(): Promise<void> {
    this.logger.info({}, 'message bus ready (in-process)');
  }

  async publish(message: OutboxMessage): Promise<void> {
    const { topic, payload } = message;

    if (topic === Topics.cacheInvalidate) {
      this.onCacheInvalidate();
      return;
    }

    if (topic === Topics.notifications) {
      const userId = payload.userId;
      const workspaceId = payload.workspaceId;
      if (typeof userId === 'string' && typeof workspaceId === 'string') {
        this.onNotification({ userId, workspaceId });
      }
      return;
    }

    if (topic === Topics.domain) {
      const type = payload.type;
      const at = payload.at;
      if (typeof type === 'string' && typeof at === 'string') {
        this.onDomainEvent(payload as DomainEventPayload);
      }
    }
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}
