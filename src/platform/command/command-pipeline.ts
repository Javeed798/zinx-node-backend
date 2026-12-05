import type { EventHub } from '../observer/event-hub.js';
import type { UnitOfWork } from '../sql/unit-of-work.js';
import type { Command, CommandContext, CommandHandler } from './command.js';

/**
 * Chain of responsibility: each step may handle the command and must call
 * the next step. The transaction step is the one that opens the database
 * transaction around everything after it.
 */
export type CommandNext = () => Promise<void>;

export interface CommandStep {
  handle(ctx: CommandContext, command: Command, next: CommandNext): Promise<void>;
}

export class TransactionStep implements CommandStep {
  constructor(private readonly unitOfWork: UnitOfWork) {}

  async handle(
    ctx: CommandContext,
    _command: Command,
    next: CommandNext,
  ): Promise<void> {
    await this.unitOfWork.run(async (sql) => {
      ctx.sql = sql;
      await next();
    });
  }
}

export class HandlerStep implements CommandStep {
  constructor(private readonly handlers: ReadonlyMap<string, CommandHandler>) {}

  async handle(ctx: CommandContext, command: Command, _next: CommandNext): Promise<void> {
    const handler = this.handlers.get(command.name);
    if (handler === undefined) {
      throw new Error(`No handler for command ${command.name}`);
    }

    await handler.execute(command, ctx);
  }
}

export class PublishStep implements CommandStep {
  constructor(private readonly events: EventHub) {}

  async handle(
    ctx: CommandContext,
    _command: Command,
    next: CommandNext,
  ): Promise<void> {
    await next();
    for (const event of ctx.events) {
      await this.events.publish(event);
    }
  }
}
