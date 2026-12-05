import type { EventHub } from '../observer/event-hub.js';
import type { UnitOfWork } from '../sql/unit-of-work.js';
import type { Command, CommandHandler } from './command.js';
import { CommandContext } from './command.js';
import { HandlerStep, PublishStep, TransactionStep } from './command-pipeline.js';

/** Command: one object in, one transaction, events only after commit. */
export class CommandBus {
  private readonly handlers = new Map<string, CommandHandler>();

  constructor(
    private readonly unitOfWork: UnitOfWork,
    private readonly events: EventHub,
  ) {}

  register(handler: CommandHandler): void {
    this.handlers.set(handler.name, handler);
  }

  async execute(command: Command): Promise<void> {
    const ctx = new CommandContext();
    const publish = new PublishStep(this.events);
    const transaction = new TransactionStep(this.unitOfWork);
    const handler = new HandlerStep(this.handlers);

    await publish.handle(ctx, command, () =>
      transaction.handle(ctx, command, () => handler.handle(ctx, command, async () => undefined)),
    );
  }
}
