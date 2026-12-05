import type { OutboxMessage } from './message.js';

export interface MessageBus {
  connect(): Promise<void>;
  publish(message: OutboxMessage): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export class NoopMessageBus implements MessageBus {
  async connect(): Promise<void> {}

  async publish(): Promise<void> {}

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}
