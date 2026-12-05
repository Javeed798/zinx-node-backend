/** Observer: in-process listeners run after a command commits. */
export interface DomainEvent {
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly occurredAt: string;
}

export type DomainListener = (event: DomainEvent) => Promise<void> | void;

export class EventHub {
  private readonly listeners: DomainListener[] = [];

  subscribe(listener: DomainListener): void {
    this.listeners.push(listener);
  }

  async publish(event: DomainEvent): Promise<void> {
    for (const listener of this.listeners) {
      await listener(event);
    }
  }
}
