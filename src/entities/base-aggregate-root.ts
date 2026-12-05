import type { DomainEvent } from '../common/domain-event.js';
import { BaseEntity, type BaseEntityProps } from './base-entity.js';

export abstract class BaseAggregateRoot<TId> extends BaseEntity<TId> {
  private readonly pendingEvents: DomainEvent[] = [];

  protected constructor(props: BaseEntityProps<TId>) {
    super(props);
  }

  protected raise(event: DomainEvent): void {
    this.pendingEvents.push(event);
  }

  pullEvents(): DomainEvent[] {
    const events = [...this.pendingEvents];
    this.pendingEvents.length = 0;
    return events;
  }
}
