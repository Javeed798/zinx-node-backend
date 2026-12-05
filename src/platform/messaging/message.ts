/** Builder: an outbox / bus message is assembled field by field, then frozen. */
export class OutboxMessageBuilder {
  private topicName = '';
  private keyValue = '';
  private body: Record<string, unknown> = {};

  topic(topic: string): this {
    this.topicName = topic;
    return this;
  }

  key(key: string): this {
    this.keyValue = key;
    return this;
  }

  payload(payload: Record<string, unknown>): this {
    this.body = payload;
    return this;
  }

  build(): OutboxMessage {
    if (this.topicName.length === 0) {
      throw new Error('Outbox message is missing a topic');
    }

    return {
      topic: this.topicName,
      key: this.keyValue,
      payload: this.body,
    };
  }
}

export interface OutboxMessage {
  readonly topic: string;
  readonly key: string;
  readonly payload: Record<string, unknown>;
}

export const Topics = {
  domain: 'zinx.domain.events',
  cacheInvalidate: 'zinx.cache.invalidate',
  notifications: 'zinx.notifications',
} as const;
