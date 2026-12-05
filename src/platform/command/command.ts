import type { SqlExecutor } from '../sql/sql-session.js';
import type { DomainEvent } from '../observer/event-hub.js';

export interface Command {
  readonly name: string;
}

export class CommandContext {
  sql: SqlExecutor | null = null;
  readonly events: DomainEvent[] = [];

  raise(event: DomainEvent): void {
    this.events.push(event);
  }
}

export interface CommandHandler<T extends Command = Command> {
  readonly name: string;
  execute(command: T, ctx: CommandContext): Promise<void>;
}
