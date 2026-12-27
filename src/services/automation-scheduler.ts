import type { Logger } from '../common/logger.js';
import type { AutomationService } from './automation.service.js';

/** Polls workspace workflows with interval schedules and runs them when due. */
export class AutomationScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private queueTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly automations: AutomationService,
    private readonly logger: Logger,
    private readonly tickMs = 60_000,
    private readonly queueMs = 2_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => this.logger.error({ err }, 'automation schedule tick failed'));
    }, this.tickMs);
    this.queueTimer = setInterval(() => {
      void this.drain().catch((err) => this.logger.error({ err }, 'automation queue drain failed'));
    }, this.queueMs);
    void this.tick();
    void this.drain();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.queueTimer) clearInterval(this.queueTimer);
    this.timer = null;
    this.queueTimer = null;
  }

  private async tick(): Promise<void> {
    const ran = await this.automations.runDueSchedules();
    if (ran > 0) this.logger.info({ ran }, 'automation scheduled runs completed');
  }

  private async drain(): Promise<void> {
    const ran = await this.automations.drainQueue();
    if (ran > 0) this.logger.info({ ran }, 'automation queued runs completed');
  }
}
