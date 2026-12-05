import type { Logger } from '../common/logger.js';
import type { AutomationService } from './automation.service.js';

/** Polls workspace workflows with interval schedules and runs them when due. */
export class AutomationScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly automations: AutomationService,
    private readonly logger: Logger,
    private readonly tickMs = 60_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => this.logger.error({ err }, 'automation schedule tick failed'));
    }, this.tickMs);
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    const ran = await this.automations.runDueSchedules();
    if (ran > 0) this.logger.info({ ran }, 'automation scheduled runs completed');
  }
}
